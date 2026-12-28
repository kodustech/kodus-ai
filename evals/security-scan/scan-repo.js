// One security scan of one repository at a commit, the way the job runs it:
// production's SecurityScanEngine.run on production's sandbox, the model routed
// like the org's BYOK model, the job's spend meter. Shared by the evals that
// score a scan (run.js on VulnGym, realvuln.js on RealVuln) so they measure
// the same code. The caller registers TypeScript (eval-kit registerTs) first.
const fs = require('fs');
const path = require('path');
const { AsyncLocalStorage } = require('async_hooks');

const { evalPermissionService, EVAL_ORG } = require('../shared/model-route');
const { mirrorFor, inlineMirror } = require('../shared/repo-mirror');

const LIBS = path.join(__dirname, '../../libs');
const lib = (p) => require(path.join(LIBS, p));

// Observe the production entry point; forward every request unchanged.
const { LLM } = lib('llm/llm.ts');
const call = LLM.run;
LLM.run = function(request) {
    const use = global.__EVAL_CASE_ALS?.getStore();
    if (use?.scanCalls) {
        const task = request.runName ?? 'unnamed';
        use.scanCalls[task] = (use.scanCalls[task] ?? 0) + 1;
    }
    const result = call.call(this, request);
    if (!use?.requestFailures) return result;
    return result.catch(error => {
        // Observe exhausted provider failures; forward the exact error.
        // Never treat invalid model output as infrastructure to hide it.
        let last = error;
        for (let i = 0; i < 5; i++) {
            const next = last?.lastError ?? (Array.isArray(last?.errors) ? last.errors.at(-1) : undefined) ?? last?.cause;
            if (!next || next === last) break;
            last = next;
        }
        use.requestFailures.total++;
        if (last?.statusCode === 429) use.requestFailures.rateLimited++;
        throw error;
    });
};


// The pricing the job reads (catalog, no org override), with no shared cache.
function pricingResolver() {
    const { PricingResolver } = lib('analytics/application/use-cases/usage/pricing-resolver.ts');
    const { TokenPricingUseCase } = lib('analytics/application/use-cases/usage/token-pricing.use-case.ts');
    const memory = new Map();
    const cache = {
        getFromCache: async (k) => memory.get(k),
        addToCache: async (k, v) => void memory.set(k, v),
        removeFromCache: async (k) => void memory.delete(k),
    };
    return new PricingResolver(new TokenPricingUseCase(cache));
}

/** `c`: { repo: 'owner/name', commit } or { files } for a repository written for the case. */
async function openSandbox(c, sandboxKind) {
    const { LocalSandboxService } = lib('sandbox/infrastructure/providers/local-sandbox.service.ts');
    if (c.files) {
        // A repository written for the case, cloned like any other.
        const mirror = await inlineMirror(c.files);
        const sandbox = await new LocalSandboxService(undefined).createSandboxWithRepo({ cloneUrl: mirror.cloneUrl, authToken: '', branch: mirror.branch, platform: 'github' });
        const cleanup = sandbox.cleanup;
        sandbox.cleanup = async () => {
            await cleanup();
            await mirror.cleanup();
        };
        return sandbox;
    }
    const params = { authToken: '', branch: '', platform: 'github', checkoutSha: c.commit, sandboxMetadata: { stage: 'eval-security-scan' } };
    if (sandboxKind === 'e2b') {
        const { E2BSandboxService } = lib('sandbox/infrastructure/providers/e2b-sandbox.service.ts');
        const env = { ...require('dotenv').parse(fs.existsSync(path.join(__dirname, '../../.env')) ? fs.readFileSync(path.join(__dirname, '../../.env')) : ''), ...process.env };
        // E2B clones from GitHub itself: a file:// mirror is on this machine.
        return new E2BSandboxService({ get: (k) => env[k] }).createSandboxWithRepo({ ...params, cloneUrl: `https://github.com/${c.repo}.git` });
    }
    const cloneUrl = await mirrorFor({ repo: c.repo, headSha: c.commit });
    return new LocalSandboxService(undefined).createSandboxWithRepo({ ...params, cloneUrl });
}

/**
 * Production's lazy linked-repository access over the scan's sandbox:
 * `linked` is [{ repo: 'owner/name', ref, instructions?, token?, url? }], cloned from
 * GitHub (or `url`, a local repository) on first use exactly as the job's access clones it.
 */
function linkedAccess(sandbox, linked) {
    const { LazyLinkedRepoAccess } = lib('ee/linked-repositories/infrastructure/linked-repo-access.ts');
    const { linkedRepoRootPath, slugifyRepo } = lib('ee/linked-repositories/domain/resolve-linked-repositories.ts');
    const byName = new Map(linked.map((l) => [l.repo, l]));
    return new LazyLinkedRepoAccess({
        sandbox,
        warnings: [],
        resolved: linked.map((l) => ({
            repository: l.repo,
            fullName: l.repo,
            id: l.repo,
            name: l.repo.split('/').pop(),
            instructions: l.instructions,
            preferredRef: l.ref ?? 'main',
            refCandidates: [{ fetchRef: l.ref ?? 'main', displayRef: l.ref ?? 'main', source: 'config-pin' }],
            defaultBranch: l.ref ?? 'main',
            rootPath: linkedRepoRootPath(sandbox.repoDir, slugifyRepo(l.repo)),
            status: 'pending',
        })),
        getCloneParams: async (repo) => {
            const l = byName.get(repo.fullName);
            return l ? { url: l.url ?? `https://github.com/${l.repo}.git`, authToken: l.token ?? '', platform: 'GITHUB' } : null;
        },
    });
}

/**
 * Scans `c` within `budgetUsd` and returns the engine's result, the meter's
 * spend and `shipped`: one finding per issue identity, as the job stores them.
 * `onlyClass` keeps the planner's real plan and runs only that class's agents:
 * the limit then pays for the class being measured, not for the ones before it.
 */
async function scanRepository({ c, route, pricing, budgetUsd, sandbox: sandboxKind = 'local', signal, linked, onlyClass }) {
    const { SecurityScanEngine } = lib('security-scan/application/security-scan-engine.ts');
    const { resolveScanModel } = lib('security-scan/application/scan-model.ts');
    const { ScanBudgetMeter } = lib('security-scan/domain/budget-meter.ts');
    const { asServedSlot } = lib('llm/served-slot.ts');
    const { fingerprintOf, ownFingerprintOf } = lib('security-scan/domain/finding-fingerprint.ts');
    const { SCAN_MAX_UNITS } = lib('security-scan/application/security-scan-job.processor.ts');

    const sandbox = await openSandbox(c, sandboxKind);
    try {
        const { model, rates } = await resolveScanModel({
            organizationAndTeamData: EVAL_ORG,
            permissionValidationService: evalPermissionService(route.storedConfig),
            pricingResolver: pricing,
        });
        const meter = new ScanBudgetMeter(rates ? { maxUsd: budgetUsd } : { maxTokens: budgetUsd * 2_000_000 }, rates);
        const repositoryId = c.repo ?? c.id;
        const scanRepo = { repository: { platform: 'github', host: 'github.com', id: repositoryId } };
        const usage = { in: 0, out: 0, cacheRead: 0, cacheWrite: 0, calls: 0, byTask: {}, scanCalls: {}, requestFailures: { total: 0, rateLimited: 0 } };
        global.__EVAL_CASE_ALS ??= new AsyncLocalStorage();
        let planned;
        const result = await global.__EVAL_CASE_ALS.run(usage, () => new SecurityScanEngine().run({
            organizationId: EVAL_ORG.organizationId,
            teamId: EVAL_ORG.teamId,
            repositoryId,
            repositoryFullName: repositoryId,
            sandbox,
            // The access the job builds for a scan that includes linked
            // repositories (LinkedRepositories.access), over this sandbox.
            linkedRepoAccess: linked?.length ? linkedAccess(sandbox, linked) : undefined,
            model,
            meter,
            signal,
            maxUnits: SCAN_MAX_UNITS,
            // As the job passes it: API_SECURITY_SCAN_INVESTIGATOR=true.
            investigator: lib('security-scan/domain/env-limits.ts').investigatesByArea(),
            ruleAbuse: lib('security-scan/domain/env-limits.ts').huntsRuleAbuse(),
            reproduce: sandboxKind === 'e2b',
            // The engine audits the array it hands over, once this returns.
            onPlanned: async (units) => {
                planned ??= units.map((u) => ({ file: u.file, classes: [...u.classes] }));
                if (!onlyClass) return;
                const kept = units.filter((u) => u.classes.includes(onlyClass)).map((u) => ({ ...u, classes: [onlyClass] }));
                units.splice(0, units.length, ...kept);
            },
            // As the job passes it: without it the scan folds no finding
            // into another that shares its root cause.
            identify: (finding) => ownFingerprintOf(scanRepo, finding),
        }));
        result.planned = planned ?? [];
        result.modelCalls = usage.scanCalls;
        result.requestFailures = usage.requestFailures;
        result.runtime = { provider: model.slot?.provider, servedModel: model.slot ? asServedSlot(model.slot).model : null };

        // What ships: the job stores one issue per fingerprint, so findings
        // that share one are one issue (the first is the one stored).
        const shipped = [];
        const seen = new Set();
        for (const f of result.findings) {
            const fp = fingerprintOf(scanRepo, f);
            if (seen.has(fp)) continue;
            seen.add(fp);
            shipped.push(f);
        }
        return { result, shipped, spend: meter.committedSpend() };
    } finally {
        await sandbox.cleanup().catch(() => undefined);
    }
}

module.exports = { pricingResolver, scanRepository, openSandbox };
