import { type AcquireRequest, type Blocked, FakeEnvironmentRuntime } from '@libs/runtime/environment';
import { RuntimeRunReportSchema } from '@libs/runtime/run';
import { provedPair } from '@libs/runtime/run/testing/proved-pair';
import { renderCheckOutput } from '@libs/runtime-publish/domain/render-runtime-comment';

import { shopRunRequest } from '../../e2e/fixtures';
import { SCENARIOS } from '../../fake-cell/scenarios';
import { bootProofOf, probeProofOf } from './probe-proof';
import { buildReport } from './report';
import { runRuntimeRun } from './run-orchestrator';
import { inMemoryRunDeps } from './testing';

// A Run publishes "regression" or "no regressions" only when records show both sides were observed (libs/runtime/run/
// side-outcome.ts). The golden cases are the classes of boot outcome measured on a customer mirror on 2026-11-28, written
// as synthetic records (no customer data): each is labelled with what the Run must say, and none may be a regression.

const seed = async (projection: any, req: ReturnType<typeof shopRunRequest>) =>
    projection.upsert(req.runId, { attempt: req.attempt, correlationId: req.correlationId, organizationId: req.organizationId, teamId: req.teamId, repositoryId: req.repository.id, repositoryName: req.repository.name, prNumber: req.pullRequest.number, headSha: req.pullRequest.headSha, baseSha: req.pullRequest.baseSha, environmentId: req.environment.environmentId, imageId: req.environment.imageId, state: 'queued', requestedAt: req.requestedAt });

const blockedWith = (kind: string, signature: string, extra: Partial<Blocked> = {}, message = 'x'): Blocked => ({ status: 'blocked', blockers: [{ kind, signature, message } as never], ...extra });

interface Sides {
    pr?: Blocked;
    base?: Blocked;
    /** What the cold base's acquire says (a throw when a function). Absent: it boots. */
    cold?: Blocked | (() => never);
    baseImageId?: string;
    egressDenied?: boolean;
}

function fixture(sides: Sides) {
    const env = new FakeEnvironmentRuntime(SCENARIOS, () => new Date());
    const acquire = env.acquire.bind(env);
    const asked: AcquireRequest[] = [];
    env.acquire = async (r) => {
        asked.push(r);
        if (r.skipBake) {
            if (typeof sides.cold === 'function') return sides.cold();
            return sides.cold ?? (await acquire(r));
        }
        if (r.ref.side === 'pr' && sides.pr) return sides.pr;
        if (r.ref.side === 'base' && sides.base) return sides.base;
        const claim = await acquire(r);
        return sides.baseImageId && 'manifest' in claim && r.ref.side === 'base' ? { ...claim, manifest: { ...claim.manifest, imageId: sides.baseImageId } } : claim;
    };
    const h = inMemoryRunDeps({ env });
    const req = shopRunRequest({ organizationId: 'org-1' });
    if (sides.egressDenied) h.claims.egress.push({ claimId: 'pr-claim', organizationId: 'org-1', runId: req.runId, side: 'pr', host: 'api.vendor.test', port: 443, phase: 'build' });
    return { ...h, req, asked };
}

const TIMEOUT = blockedWith('resources', 'boot_timeout', {}, 'the boot did not finish in 36 min');

describe('golden replay: the boot outcomes measured on the 2026-11-28 mirror, labelled', () => {
    const cases: Array<{ id: string; label: string; sides: Sides; state: 'partly_tested' | 'could_not_boot'; conclusion?: string; reason?: string }> = [
        { id: 'g01', label: 'PR side only ran out of time, cold base could not be asked (throws)', sides: { pr: TIMEOUT, cold: () => { throw new Error('hub unreachable'); } }, state: 'partly_tested', reason: "the PR's boot ran out of time and no base built the same way could be tried; not attributed to the PR" },
        { id: 'g02', label: 'PR side only ran out of time, cold base cell lost', sides: { pr: TIMEOUT, cold: blockedWith('platform', 'cell_lost') }, state: 'partly_tested' },
        { id: 'g03', label: 'PR images still building when the wait ran out, base from prepared images', sides: { pr: { ...TIMEOUT, buildingAtTimeout: true } }, state: 'partly_tested', reason: "the PR's images were still building from scratch when the wait ran out; the base started from prepared images; not attributed to the PR" },
        { id: 'g04', label: 'PR side: a Kodus step failed (claim network)', sides: { pr: blockedWith('platform', 'claim_network') }, state: 'partly_tested' },
        { id: 'g05', label: 'PR side: no cell available', sides: { pr: blockedWith('platform', 'cell_unavailable') }, state: 'partly_tested' },
        { id: 'g06', label: 'PR side: the builder died outside the build steps', sides: { pr: blockedWith('platform', 'builder_failed') }, state: 'partly_tested' },
        { id: 'g07', label: 'PR side: the cell disk was under its floor', sides: { pr: blockedWith('resources', 'cell_disk_full') }, state: 'partly_tested' },
        { id: 'g08', label: 'PR side: the machine size the cell cannot grant', sides: { pr: blockedWith('resources', 'size_unavailable') }, state: 'partly_tested' },
        { id: 'g09', label: 'PR side stopped by the egress proxy', sides: { pr: blockedWith('toolchain', 'compose_up'), egressDenied: true }, state: 'partly_tested', conclusion: 'action_required' },
        { id: 'g10', label: 'PR side failed and a base built cold fails too', sides: { pr: blockedWith('toolchain', 'compose_up'), cold: blockedWith('toolchain', 'compose_up') }, state: 'partly_tested', reason: 'the base fails to build here too; not attributed to the PR' },
        { id: 'g11', label: 'the base does not boot', sides: { base: blockedWith('toolchain', 'compose_up') }, state: 'could_not_boot' },
        { id: 'g12', label: 'PR boot timed out building with no cache because the cell had evicted its state', sides: { pr: { ...TIMEOUT, buildStateEvictedAt: '2026-11-13T07:31:31.000Z' } }, state: 'partly_tested' },
    ];

    it.each(cases)('$id $label: $state, never a regression', async ({ sides, state, conclusion, reason }) => {
        const h = fixture(sides);
        await seed(h.projection, h.req);
        const result = await runRuntimeRun(h.req, h.deps);
        expect(result.state).toBe(state);
        expect(result.state).not.toBe('regression');
        expect(result.conclusion).not.toBe('failure');
        if (conclusion) expect(result.conclusion).toBe(conclusion);
        const run = (await h.projection.get(h.req.runId))!;
        expect(run.findings ?? []).toEqual([]);
        expect((run.probes ?? []).filter((p) => p.verdict === 'finding')).toEqual([]);
        if (reason) expect(run.reason).toBe(reason);
        const report = h.published.filter((p) => p.kind === 'comment' && p.report).at(-1)?.report;
        if (report) expect(report.paths.filter((p) => p.verdict === 'finding')).toEqual([]);
    });

    it('the control: a failure that is neither time, infra nor egress, with a cold base that boots, is still a regression and its proof says so', async () => {
        const h = fixture({ pr: blockedWith('toolchain', 'compose_up') });
        await seed(h.projection, h.req);
        expect(await runRuntimeRun(h.req, h.deps)).toMatchObject({ state: 'regression', conclusion: 'failure' });
        const finding = (await h.projection.get(h.req.runId))!.findings![0];
        expect(finding.proof).toMatchObject({ base: { proved: true, proof: { kind: 'booted_cold_in_time' } }, pr: { proved: true, proof: { kind: 'boot_failed' } } });
        const report = h.published.filter((p) => p.kind === 'comment' && p.report).at(-1)!.report!;
        expect(report.paths[0].proof).toMatchObject({ base: { kind: 'booted_cold_in_time' }, pr: { kind: 'boot_failed' } });
    });

    it('a time-only PR boot against a cold base that booted in time is a fair comparison: it stays a regression', async () => {
        const h = fixture({ pr: TIMEOUT });
        await seed(h.projection, h.req);
        expect((await runRuntimeRun(h.req, h.deps)).state).toBe('regression');
    });

    // Dev 2026-11-30: the PR's app built, then one emulator function missed its 10 s load on a cold disk; the base came from
    // prepared images and no cold base could be tried. Published as "1 regression" until a fair comparison was required.
    it('a cold base that could not be tried leaves nothing to compare the PR boot with: not attributed, and no finding', async () => {
        const h = fixture({ pr: blockedWith('toolchain', 'compose_up'), cold: blockedWith('platform', 'cell_lost') });
        await seed(h.projection, h.req);
        expect((await runRuntimeRun(h.req, h.deps)).state).toBe('partly_tested');
        expect((await h.projection.get(h.req.runId))!.findings ?? []).toEqual([]);
    });
});

describe('the proof of a Run through the observer path', () => {
    it('the planned probes carry the proof built from their steps, and the report copies the proved sides', async () => {
        const h = inMemoryRunDeps();
        const req = shopRunRequest();
        await seed(h.projection, req);
        expect(await runRuntimeRun(req, h.deps)).toMatchObject({ state: 'regression', conclusion: 'failure' });
        const run = (await h.projection.get(req.runId))!;
        for (const p of run.probes!) expect(p.proof).toMatchObject({ base: { proved: true, proof: { kind: 'answered', side: 'base' } }, pr: { proved: true, proof: { kind: 'answered', side: 'pr' } } });
        const report = h.published.filter((p) => p.kind === 'comment' && p.report).at(-1)!.report!;
        expect(RuntimeRunReportSchema.safeParse(report).success).toBe(true);
        for (const path of report.paths) expect(path.proof).toMatchObject({ base: { kind: 'answered' }, pr: { kind: 'answered' } });
    });
});

describe('buildReport seals what it builds', () => {
    const req = { requestedAt: '2026-11-28T12:00:00.000Z', headSha: 'a'.repeat(40), trigger: 'pull_request' as const };
    const finding = { probeId: 'p1', entryPoint: 'GET /a', verdict: 'finding' as const, findingKind: 'behavior_change' as const, intent: 'unintended' as const, reason: 'differs' };

    it('a finding with no proof is built as inconclusive, with a proof object that is empty: a newly built report without proof is demoted', () => {
        const report = buildReport({ req, state: 'regression', verdictState: 'regression', probes: [finding], steps: [], uncovered: ['GET /a'] });
        expect(report.paths[0]).toMatchObject({ verdict: 'inconclusive', proof: {} });
        expect(report.paths[0].findingKind).toBeUndefined();
        expect(report.uncovered).toEqual([{ entryPoint: 'GET /a', reason: 'inconclusive' }]);
        expect(RuntimeRunReportSchema.safeParse(report).success).toBe(true);
    });

    it('a finding with a proof keeps its verdict, and the report names the proved sides', () => {
        const report = buildReport({ req, state: 'regression', verdictState: 'regression', probes: [{ ...finding, proof: provedPair() }], steps: [], uncovered: [] });
        expect(report.paths[0]).toMatchObject({ verdict: 'finding', proof: { base: { kind: 'answered' }, pr: { kind: 'answered' } } });
        expect(renderCheckOutput(report, {})).toMatchObject({ conclusion: 'failure', title: '1 regression' });
    });

    it('a suite finding is the suite\'s: no proof field, still a finding', () => {
        const suite = { probeId: 'suite:a:x', entryPoint: 'a.cy.ts', verdict: 'finding' as const, findingKind: 'e2e_regression' as const, reason: 'failed twice' };
        const report = buildReport({ req, state: 'regression', verdictState: 'regression', probes: [suite], steps: [], uncovered: [] });
        expect(report.paths[0]).toMatchObject({ verdict: 'finding', findingKind: 'e2e_regression' });
        expect(report.paths[0]).not.toHaveProperty('proof');
    });

    it('the published check of a demoted Run is not a failure and says not proven', () => {
        const report = buildReport({ req, state: 'partly_tested', verdictState: 'partly_tested', probes: [finding], steps: [], uncovered: ['GET /a'] });
        const check = renderCheckOutput(report, {});
        expect(check.conclusion).toBe('action_required');
        expect(check.title).not.toContain('regression');
    });
});

describe('probe-proof', () => {
    it('proves both sides of a probe from its steps and the Run\'s claims', () => {
        const mk = (side: 'base' | 'pr', round: number) => ({ stepId: `${side}${round}`, probeId: 'p1', side, round, executor: 'observer' as const, imageId: 'img', transport: 'ok' as const, vmHealth: 'ok' as const, timedOut: false, fields: {} });
        const proof = probeProofOf([mk('base', 1), mk('pr', 1)], 'p1', { pinnedImageId: 'img', base: { claimId: 'cb' }, pr: { claimId: 'cp' } });
        expect(proof).toMatchObject({ base: { proof: { claimId: 'cb', kind: 'answered' } }, pr: { proof: { claimId: 'cp', kind: 'answered' } } });
    });

    it('the boot pair of a PR that failed on a non-time blocker where the base booted', () => {
        const f = { claimId: 'c', imageId: 'i', infra: false, timedOutOnly: false, deniedEgress: false, coldBase: 'boots' as const };
        expect(bootProofOf(f, f)).toMatchObject({ base: { proof: { kind: 'booted_cold_in_time' } }, pr: { proof: { kind: 'boot_failed' } } });
        expect(bootProofOf(f, { ...f, timedOutOnly: true, coldBase: 'unknown' })).toMatchObject({ pr: { proved: false, kind: 'boot_timeout_only' } });
    });
});
