#!/usr/bin/env node
// Live mode of runtime-test-planner: the live planner (one conversation with
// commands, rehearsals and browser on the running base) on kodus-ai cases
// whose two sides really boot on this machine, then the Run's replay and gate
// on both sides. It answers what run.js cannot (run.js drives the rounds
// planner on recorded machine answers): does a planner change sign in, send
// probes, catch the known bug and keep quiet on the clean change, at what
// tokens and steps.
//
// Production code runs unchanged: RuntimeAgent.plan (its liveBase), the
// worker's WorkerRunPlanClient and the product's model-turn gateway (as
// run.js, planner-host.ts), plan-recon's rehearsals, replay.ts replayProbe and
// the gate. The eval supplies the repository (git, live/cases.json), the two
// machines (live/local-env.js: docker compose here, not the cell) and the
// org's model route.
//
//   node evals/runtime-test-planner/live.js --model=<id> --load-env [--cases=a,b] [--repo=<kodus-ai clone>]
//        [--work=/tmp/kodus-live] [--output=<result.json>] [--keep]
//   node evals/runtime-test-planner/live.js --plan-from=live/plans.json   (no model: a fixed plan per case)
//
// Exit: 0 measured, 2 did not measure (evals/README.md).
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { AsyncLocalStorage } = require('async_hooks');

const ROOT = path.join(__dirname, '..', '..');
const args = Object.fromEntries(process.argv.slice(2).map((a) => {
    const m = a.match(/^--([^=]+)(?:=(.*))?$/);
    return m ? [m[1], m[2] ?? true] : [a, true];
}));
const LIVE = require('./live/cases.json');
const MODEL = args.model || 'deepseek-v4-flash@fireworks';
const SCRIPTED = args['plan-from'] ? JSON.parse(fs.readFileSync(path.resolve(__dirname, args['plan-from']), 'utf8')) : undefined;
const wanted = args.cases ? String(args.cases).split(',') : undefined;
const CASES = LIVE.cases.filter((c) => !wanted || wanted.includes(c.id));
const REPO = path.resolve(args.repo || ROOT);
const WORK = path.resolve(args.work || '/tmp/kodus-live');

require('./environment').prepareEnvironment({ root: ROOT, loadEnv: args['load-env'] === true });
if (!process.env.API_CRYPTO_KEY) process.env.API_CRYPTO_KEY = crypto.randomBytes(32).toString('hex');
process.env.API_LOG_LEVEL = process.env.EVAL_LOG_LEVEL || 'warn';

const { orgRouteOrExit, evalPermissionService, EVAL_ORG } = require('../shared/model-route');
const { countTokens, tokensUsed } = require('../shared/eval-kit');
const { gitSource, codeManagementOver } = require('./sources');
const { LocalComposeEnv, PINNED_IMAGE_ID, useRouteShape } = require('./live/local-env');
const { headOf, checkout, bootSide, downSide } = require('./live/stacks');

const engine = (p) => require(path.join(ROOT, p));
const { createPlannerClient, MemoryReceipts } = require('./planner-host.ts');
const { SealedSecretOpener } = engine('apps/runtime/src/worker/secrets/sealed-tokens.ts');
const { HmacCanaryVault, canaryKeyFrom } = engine('libs/runtime/canary/index.ts');
const { AiSdkAgentRunner } = engine('libs/agent-harness/infrastructure/ai-sdk/ai-sdk-agent-runner.ts');
const { ByokRuntimeModelTurnProvider } = engine('libs/runtime/api/infrastructure/byok-model-turn.provider.ts');
const { RuntimeLlmGatewayUseCase } = engine('libs/runtime/api/application/use-cases/llm-gateway.use-case.ts');
const { ByokRuntimeAgentRunnerFactory, ByokRuntimeLlmProvider, permissionSlotResolver } = engine('libs/runtime/api/infrastructure/byok-runtime-llm.provider.ts');
const { CodeManagementRuntimeGitAdapter } = engine('libs/runtime/api/infrastructure/code-management-git.adapter.ts');
const { loadRuntimeApiConfig } = engine('libs/runtime/api/infrastructure/runtime-api.config.ts');
const { signRunToken } = engine('libs/runtime/api/domain/run-token.ts');
const { diffForRun } = engine('libs/runtime/api/application/run-request-builder.service.ts');
const { InMemoryRunProjectionStore } = engine('libs/runtime/run/testing/in-memory-run-projection.store.ts');
const { extractEntryPoints } = engine('libs/runtime/entry-points/extract.ts');
const { routeShapeOf } = engine('libs/runtime/entry-points/coverage.ts');
const { parseRecipe } = engine('libs/runtime/protocol/recipe.ts');
const { RuntimeAgent } = engine('apps/runtime/src/worker/agent/runtime-agent.ts');
const { replayProbe } = engine('apps/runtime/src/worker/run/replay.ts');
useRouteShape(routeShapeOf);

const SEAL_KEY = crypto.randomBytes(32);
const CONFIG = loadRuntimeApiConfig({ API_RUNTIME_RUN_TOKEN_SECRET: crypto.randomBytes(32).toString('hex'), API_RUNTIME_SECRET_SEAL_KEY: SEAL_KEY.toString('hex') });
const clock = () => new Date();
const log = (line) => console.log(`  ${line}`);

/** The Run's LLM budget, in memory (run.js MemoryBudget: the Mongo store's reserve/settle contract). */
class MemoryBudget {
    rows = [];
    seq = 0;
    sum = (rows) => rows.reduce((n, r) => n + r.inputTokens + r.outputTokens, 0);
    async reserve({ usage, orgDayStart, decide }) {
        const tokens = decide({
            run: this.sum(this.rows.filter((r) => r.runId === usage.runId)),
            pullRequest: this.sum(this.rows.filter((r) => r.organizationId === usage.organizationId && r.repositoryId === usage.repositoryId && r.prNumber === usage.prNumber)),
            orgToday: this.sum(this.rows.filter((r) => r.organizationId === usage.organizationId && r.at >= orgDayStart)),
        });
        if (tokens === null) return null;
        const id = `res-${++this.seq}`;
        this.rows.push({ ...usage, inputTokens: tokens, outputTokens: 0, id, pending: true });
        return { reservationId: id, tokens };
    }
    async settle(id, actual) {
        const row = this.rows.find((r) => r.id === id);
        if (row) Object.assign(row, actual, { pending: false });
    }
    async cancel(id) {
        this.rows = this.rows.filter((r) => r.id !== id);
    }
}

// The planner's tool calls, noted by wrapping each tool's execute (run.js traced): never replaced.
const traceScope = new AsyncLocalStorage();
global.__EVAL_CASE_ALS = global.__EVAL_CASE_ALS || new AsyncLocalStorage();
const runAgent = AiSdkAgentRunner.prototype.run;
AiSdkAgentRunner.prototype.run = function (spec, input, ctx) {
    const trace = traceScope.getStore();
    for (const tool of spec.tools.list()) {
        const execute = tool.execute;
        tool.execute = async (...a) => {
            const out = await execute.apply(tool, a);
            trace?.tools.push({ name: tool.name, error: !!out?.isError });
            return out;
        };
    }
    return runAgent.call(this, spec, input, ctx);
};

/** The plan: production's live planner on the base side, or the case's fixed plan (--plan-from). */
async function planOn(env, c, sides, deps) {
    const runId = crypto.randomUUID();
    const orgTeam = { organizationId: EVAL_ORG.organizationId, teamId: EVAL_ORG.teamId };
    const repositoryId = `eval-live-${c.id}`;
    const repositoryName = 'eval/kodus-ai';
    const prNumber = 1;
    const shas = { base: LIVE.baseSha, head: sides.headSha, baseRef: LIVE.baseSha, headRef: sides.headSha };
    const source = gitSource(REPO, LIVE.baseSha, sides.headSha);
    const git = new CodeManagementRuntimeGitAdapter(codeManagementOver(source, shas));
    const diff = diffForRun(await git.getPullRequestDiff({ ...orgTeam, repositoryId, repositoryName, prNumber, headSha: shas.head })).diff;
    const entryPoints = extractEntryPoints(diff.map((d) => ({ path: d.path, patch: d.patch, content: d.content }))).filter((e) => e.kind !== 'dependency_surface');
    const trace = { tools: [], answers: [] };
    if (SCRIPTED) {
        const plan = SCRIPTED[c.id];
        if (!plan) throw new Error(`no fixed plan for ${c.id} in ${args['plan-from']}`);
        return { runId, plan: { probes: plan.probes, cannotProve: plan.cannotProve ?? [] }, entryPoints, trace, use: { in: 0, out: 0 }, budgetSpent: 0, ms: 0 };
    }
    const now = clock();
    await deps.projections.upsert(runId, {
        runId, attempt: 1, correlationId: `eval-${runId}`, ...orgTeam, repositoryId, repositoryName, prNumber,
        headSha: shas.head, baseSha: shas.base, environmentId: 'eval-live-env', imageId: PINNED_IMAGE_ID, state: 'testing',
        requestedAt: now.toISOString(), updatedAt: now.toISOString(),
    });
    const token = signRunToken({ runId, attempt: 1, ...orgTeam, repositoryId, prNumber, maxTokens: CONFIG.llmBudget.perRun, exp: Math.floor(now.getTime() / 1000) + 7_200 }, CONFIG.runTokenSecret);
    const runToken = deps.secrets.seal(token, runId);
    const client = createPlannerClient('worker', {
        config: CONFIG, now: clock, runs: deps.projections, usage: deps.budget, git,
        runners: deps.runners, provider: deps.modelTurnProvider, receipts: new MemoryReceipts(),
        secrets: deps.secrets, canaries: deps.canaries,
        // The worker hands its client the Run's limit (runtime-worker.module.ts); the API's is the same here.
        maxTokensPerRun: CONFIG.llmBudget.perRun,
    });
    // `live`: the worker's planner works on the base machine in one conversation (runtime-agent.ts liveBase).
    const planner = {
        live: true,
        plan: async (call) => {
            const out = await client.plan(call);
            trace.answers.push({ status: out.status, steps: out.steps ?? null });
            return out;
        },
    };
    const gateway = new RuntimeLlmGatewayUseCase(deps.projections, deps.budget, deps.provider, CONFIG, clock);
    const llm = {
        complete: async (r) => {
            const out = await gateway.execute({ authorization: `Bearer ${deps.secrets.open(r.runToken, r.runId)}`, body: { runId: r.runId, task: r.task, messages: r.messages } });
            return { text: out.text, usage: out.usage };
        },
    };
    const agent = new RuntimeAgent(llm, env, planner);
    const use = { in: 0, out: 0, cacheRead: 0, cacheWrite: 0, calls: 0, byTask: {} };
    const started = Date.now();
    const plan = await global.__EVAL_CASE_ALS.run(use, () =>
        traceScope.run(trace, () =>
            agent.plan({
                runId, attempt: 1, organizationId: orgTeam.organizationId, runToken,
                entryPoints,
                diffSummary: diff.map((d) => `--- ${d.path}\n${d.patch}`).join('\n'),
                files: diff.flatMap((d) => (d.content ? [{ path: d.path, content: d.content }] : [])),
                howItRuns: { recipePath: '.kodus/workspace.runtime.yaml', recipe: sides.recipeText },
                baseClaimId: 'base',
                targets: sides.targets,
            }),
        ),
    );
    return { runId, plan, entryPoints, trace, use, ms: Date.now() - started, budgetSpent: deps.budget.sum(deps.budget.rows.filter((r) => r.runId === runId)) };
}

/** Each planned probe on both sides, as the Run replays it: its gate decision. */
async function replayAll(env, runId, plan) {
    env.phase = 'replay';
    const out = [];
    for (const [index, p] of plan.probes.entries()) {
        if (p.probe.spec.kind !== 'http') {
            out.push({ entryPoint: p.entryPoint, path: '', verdict: 'not_played', reason: `${p.probe.spec.kind} probes need the cell` });
            continue;
        }
        const r = await replayProbe({
            run: { runId, attempt: 1 }, index, probe: p.probe,
            ...(p.assertions ? { assertions: p.assertions } : {}),
            ...(p.given ? { given: p.given } : {}),
            claims: { base: 'base', pr: 'pr' }, pinnedImageId: PINNED_IMAGE_ID, env,
            step: (_name, fn) => fn(),
            canaries: [],
        });
        out.push({
            entryPoint: p.entryPoint, method: p.probe.spec.method, path: p.probe.spec.path,
            verdict: r.decision.verdict, reason: r.decision.reason,
            ...(r.statusChange ? { statusChange: r.statusChange } : {}),
            ...(r.responseDiff ? { differs: Object.keys(r.responseDiff).slice(0, 8) } : {}),
            ...(r.unreachable ? { unreachable: r.unreachable } : {}),
        });
    }
    return out;
}

/** What the case measures: signed in, probes sent, bug caught, false finding, tokens, steps. */
function score(c, planned, played, sent) {
    const signIn = sent.filter((s) => s.method === 'POST' && /\/auth\/login\b/.test(s.path));
    const findings = played.filter((p) => p.verdict === 'finding');
    return {
        signedIn: signIn.some((s) => s.side === 'base' && s.status >= 200 && s.status < 300),
        probesPlanned: planned.plan.probes.length,
        requestsSent: { rehearsal: sent.filter((s) => s.phase === 'plan').length, replay: sent.filter((s) => s.phase === 'replay').length },
        bugCaught: c.acts ? findings.length > 0 : null,
        falseFinding: c.acts ? null : findings.length > 0,
        findings: findings.length,
        tokens: { budget: planned.budgetSpent, in: planned.use.in, out: planned.use.out },
        steps: planned.trace.answers.map((a) => a.steps),
        toolCalls: planned.trace.tools.length,
    };
}

async function runCase(c, deps) {
    const started = Date.now();
    const baseDir = path.join(WORK, 'base');
    const prDir = path.join(WORK, 'pr');
    await checkout(REPO, baseDir, LIVE.baseSha);
    const headSha = await headOf(REPO, prDir, LIVE.baseSha, path.join(__dirname, 'live', 'patches', c.patch));
    const base = await bootSide({ project: 'kodus-live-base', dir: baseDir, parseRecipe, log });
    const pr = await bootSide({ project: 'kodus-live-pr', dir: prDir, parseRecipe, log });
    const env = new LocalComposeEnv({ base: base.stack, pr: pr.stack }, { log });
    try {
        // As the cell keeps it at the first ready (data.reset: snapshot): every reset of a round comes back here.
        await Promise.all([env.snapshot('base'), env.snapshot('pr')]);
        const planned = await planOn(env, c, { headSha, recipeText: base.recipeText, targets: base.targets }, deps);
        const played = await replayAll(env, planned.runId, planned.plan);
        const s = score(c, planned, played, env.sent);
        log(`${c.id}: signedIn=${s.signedIn} planned=${s.probesPlanned} sent=${s.requestsSent.rehearsal}+${s.requestsSent.replay} ${c.acts ? `bugCaught=${s.bugCaught}` : `falseFinding=${s.falseFinding}`} budget=${s.tokens.budget} steps=${s.steps.join('/')} ${Math.round((Date.now() - started) / 1000)} s`);
        return {
            id: c.id, acts: c.acts, ...s,
            plan: planned.plan.probes.map((p) => ({ entryPoint: p.entryPoint, method: p.probe.spec.method, path: p.probe.spec.path, given: (p.given ?? []).map((g) => `${g.method} ${g.path}`) })),
            cannotProve: planned.plan.cannotProve,
            played, sent: env.sent.map(({ body: _b, ...s2 }) => s2), ms: Date.now() - started,
        };
    } finally {
        if (!args.keep) await Promise.all([downSide(base.stack), downSide(pr.stack)]);
    }
}

async function main() {
    if (!CASES.length) {
        console.error('not measured: no case selected');
        return 2;
    }
    let deps = {};
    if (!SCRIPTED) {
        const route = orgRouteOrExit(MODEL);
        countTokens();
        const slots = permissionSlotResolver(evalPermissionService(route.storedConfig));
        const factory = new ByokRuntimeAgentRunnerFactory(slots);
        deps = {
            projections: new InMemoryRunProjectionStore(),
            budget: new MemoryBudget(),
            provider: new ByokRuntimeLlmProvider(slots),
            modelTurnProvider: new ByokRuntimeModelTurnProvider(slots),
            secrets: new SealedSecretOpener(SEAL_KEY),
            canaries: new HmacCanaryVault(canaryKeyFrom(SEAL_KEY)),
            runners: { forOrganization: (orgTeam) => factory.forOrganization(orgTeam) },
        };
    }
    fs.mkdirSync(WORK, { recursive: true });
    const results = [];
    for (const c of CASES) {
        try {
            results.push(await runCase(c, deps));
        } catch (error) {
            const message = String(error?.message ?? error).slice(0, 600);
            console.error(`  ${c.id}: not measured: ${message}`);
            results.push({ id: c.id, unmeasured: true, error: message });
        }
    }
    const measured = results.filter((r) => !r.unmeasured);
    const acts = measured.filter((r) => r.acts);
    const clean = measured.filter((r) => !r.acts);
    const summary = {
        signedIn: `${measured.filter((r) => r.signedIn).length}/${measured.length}`,
        bugsCaught: `${acts.filter((r) => r.bugCaught).length}/${acts.length}`,
        falseFindings: `${clean.filter((r) => r.falseFinding).length}/${clean.length}`,
        probesPlanned: measured.reduce((n, r) => n + r.probesPlanned, 0),
        budgetTokens: measured.reduce((n, r) => n + r.tokens.budget, 0),
        unmeasured: results.length - measured.length,
    };
    console.log('\n| case | acts | signed in | planned | sent (rehearse+replay) | bug caught / false finding | budget tokens | steps |');
    console.log('|---|---|---|---|---|---|---|---|');
    for (const r of results) {
        if (r.unmeasured) console.log(`| ${r.id} | | not measured | | | | | |`);
        else console.log(`| ${r.id} | ${r.acts} | ${r.signedIn} | ${r.probesPlanned} | ${r.requestsSent.rehearsal}+${r.requestsSent.replay} | ${r.acts ? r.bugCaught : r.falseFinding} | ${r.tokens.budget} | ${r.steps.join('/')} |`);
    }
    console.log(`\nsigned in ${summary.signedIn} · bugs caught ${summary.bugsCaught} · false findings ${summary.falseFindings} · budget ${summary.budgetTokens} tokens${summary.unmeasured ? ` · ${summary.unmeasured} not measured` : ''}`);
    const result = {
        eval: 'runtime-test-planner/live',
        model: SCRIPTED ? null : MODEL,
        planner: SCRIPTED ? `fixed plans (${args['plan-from']})` : 'live (worker)',
        baseSha: LIVE.baseSha,
        summary,
        cases: results,
        tokens: SCRIPTED ? null : tokensUsed(),
    };
    if (args.output) fs.writeFileSync(path.resolve(args.output), `${JSON.stringify(result, null, 2)}\n`);
    return measured.length ? 0 : 2;
}

main()
    .then((code) => process.exit(code))
    .catch((error) => {
        console.error(`not measured: ${String(error?.message ?? error).slice(0, 600)}`);
        process.exit(2);
    });
