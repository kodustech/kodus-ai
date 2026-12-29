import { cleanMainExecution } from './pg-suite-main-results';
import type { RuntimeSuiteRequested } from '@libs/runtime/contracts/runtime-commands';

import { FakeSuiteCell, FakeSuiteDemand, InMemorySuiteBaselines, InMemorySuiteRuns, InMemorySuiteSpecStats, seedMainBaseline, SuiteClock, type FakeSuiteWorld } from './testing';
import { acquireSuiteClaim, indexRerun, missingTestRerun as missingFromIndex, testRerun as fromIndex, type SuiteConfig, SuiteEngine } from './suite-engine';
import { SHARD_CLAIM_KEY, SHARD_START_KEY } from '@libs/runtime/suite';
import { CellUnavailableError } from '../../shared/errors';

type RerunTests = Parameters<typeof indexRerun>[0];
const missingTestRerun = (title: string, tests: RerunTests) => missingFromIndex(title, indexRerun(tests).hook);
const testRerun = (title: string, tests: RerunTests, signature?: string) => fromIndex(title, indexRerun(tests), signature);

// docs/runtime/e2e-suites.md sections 2.2, 6, 9.2 and 14: the first pass of a suite run. The shards, the results as
// they stream in, a shard that passes its timeout, a runner that crashes.

const MIN = 60_000;
const ORG = 'org-a';
const ENV = 'env-shop';
const config: SuiteConfig = { runner: 'cypress', command: 'fake-runner --specs "{specs}"', cwd: 'apps/dashboard', env: {}, resultsGlob: 'results/*.xml', shardTimeoutMs: 25 * MIN, maxShards: 3 };
const request = (over: Partial<RuntimeSuiteRequested> = {}): RuntimeSuiteRequested => ({
    suiteRunId: 'sr-1',
    organizationId: ORG,
    environmentId: ENV,
    repositoryId: 'repo-1',
    mode: 'ci',
    prNumber: 7,
    prSha: 'b'.repeat(40),
    mergeBase: 'a'.repeat(40),
    mainSha: 'a'.repeat(40),
    requestedAt: '2026-11-23T12:00:00.000Z',
    key: 'sr-1',
    ...over,
});
const files = (...paths: string[]) => paths.map((path) => ({ path, sizeBytes: 100 }));

function world(spec: FakeSuiteWorld, cfg: Partial<SuiteConfig> = {}) {
    const clock = new SuiteClock();
    const cell = new FakeSuiteCell(clock, spec);
    const runs = new InMemorySuiteRuns(clock);
    const stats = new InMemorySuiteSpecStats();
    const demand = new FakeSuiteDemand(clock);
    const baselines = new InMemorySuiteBaselines();
    const engine = new SuiteEngine({ env: cell, runs, stats, demand, clock, baselines });
    const MAIN = 'a'.repeat(40);
    // `main` is the merge base's baseline for these specs: passed on main, but the ones in `failing`. Without it the run has no baseline.
    const inputs = (paths: string[], main?: { failing?: string[] }) => {
        if (main) void seedMainBaseline(baselines, { organizationId: ORG, environmentId: ENV, mainSha: MAIN, config: { ...config, ...cfg }, specs: paths, ...main });
        return { config: { ...config, ...cfg }, specs: files(...paths), ...(main ? { mainHistory: [MAIN] } : {}) };
    };
    return { clock, cell, runs, stats, demand, engine, inputs, baselines };
}
const statusOf = (o: { firstPass: Array<{ spec: string; status: string }> }) => Object.fromEntries(o.firstPass.map((s) => [s.spec, s.status]));

describe('the first pass of a suite run', () => {
    it('checks out the merge on every PR shard and keeps the head for publishing and cancellation', async () => {
        const w = world({ specs: { 'a.cy.ts': { ms: MIN }, 'b.cy.ts': { ms: MIN } } });
        const mergeSha = 'c'.repeat(40);
        await w.engine.run(request({ mergeSha }), w.inputs(['a.cy.ts', 'b.cy.ts']));
        expect(w.cell.acquires.length).toBeGreaterThan(0);
        expect(w.cell.acquires.every((a) => a.ref.sha === mergeSha)).toBe(true);
        expect(await w.runs.get(ORG, 'sr-1')).toMatchObject({ prSha: 'b'.repeat(40), mergeSha });
    });

    it('moves the run from requested to running when its first shard has a host, before any result is recorded', async () => {
        const w = world({ specs: { 'a.cy.ts': { ms: MIN } } });
        const seen: string[] = [];
        const record = w.runs.recordResults.bind(w.runs);
        w.runs.recordResults = async (...a: Parameters<typeof record>) => {
            seen.push((await w.runs.get(ORG, 'sr-1'))?.state ?? 'missing');
            return record(...a);
        };
        await w.engine.run(request(), w.inputs(['a.cy.ts']));
        expect(seen.length).toBeGreaterThan(0);
        expect(new Set(seen)).toEqual(new Set(['running']));
    });

    it('spreads the specs over the hosts it asks for, balanced by the stored durations, one host per shard', async () => {
        const w = world({ specs: { 'a.cy.ts': { ms: 9 * MIN }, 'b.cy.ts': { ms: 8 * MIN }, 'c.cy.ts': { ms: 4 * MIN }, 'd.cy.ts': { ms: 3 * MIN }, 'e.cy.ts': { ms: 2 * MIN } } });
        for (const [spec, ms] of [['a.cy.ts', 9], ['b.cy.ts', 8], ['c.cy.ts', 4], ['d.cy.ts', 3], ['e.cy.ts', 2]] as const) await w.stats.record({ organizationId: ORG, environmentId: ENV }, 'x', [{ spec, status: 'passed', durationMs: ms * MIN }]);
        await w.engine.run(request(), w.inputs(['a.cy.ts', 'b.cy.ts', 'c.cy.ts', 'd.cy.ts', 'e.cy.ts']));
        expect(w.demand.requested[0]).toEqual([0, 1, 2]);
        const plan = (await w.runs.shards(ORG, 'sr-1')).map((s) => ({ shard: s.shard, specs: [...s.specs].sort() }));
        expect(plan).toEqual([
            { shard: 0, specs: ['a.cy.ts'] },
            { shard: 1, specs: ['b.cy.ts'] },
            { shard: 2, specs: ['c.cy.ts', 'd.cy.ts', 'e.cy.ts'] },
        ]);
        // Each shard's claim is the PR side at the PR's head, of consumer suite, bound to its shard.
        expect(w.cell.acquires.map((a) => ({ consumer: a.consumer, side: a.ref.side, sha: a.ref.sha, suiteRunId: a.suiteRunId, shard: a.shard })).sort((x, y) => x.shard! - y.shard!)).toEqual([0, 1, 2].map((shard) => ({ consumer: 'suite', side: 'pr', sha: 'b'.repeat(40), suiteRunId: 'sr-1', shard })));
    });

    it('plans no more shards than the account holds awake at once, so it never holds one host and waits on others that cannot come', async () => {
        // dev, 2026-12-04: a 32 GB agent37 account holds one host; a suite of three shards got one, waited for two, and its
        // specs and the next suite ended infra while the Run waited behind it.
        const w = world({ specs: { 'a.cy.ts': { ms: 9 * MIN }, 'b.cy.ts': { ms: 8 * MIN }, 'c.cy.ts': { ms: 4 * MIN } } });
        w.demand.maxHosts = async () => 1;
        const out = await w.engine.run(request(), w.inputs(['a.cy.ts', 'b.cy.ts', 'c.cy.ts']));
        expect(w.demand.requested[0]).toEqual([0]);
        expect(Object.values(statusOf(out))).toEqual(['passed', 'passed', 'passed']);
    });

    it("plans no more shards than its organization's fair share of the pool, so one org's suites cannot take every host", async () => {
        // A fleet audit (2026-12): two suites of one org planned ~32 hosts for 45-90 min; other orgs' Runs ended in `capacity`.
        const w = world({ specs: { 'a.cy.ts': { ms: 9 * MIN }, 'b.cy.ts': { ms: 8 * MIN }, 'c.cy.ts': { ms: 4 * MIN }, 'd.cy.ts': { ms: 4 * MIN } } });
        w.demand.maxHosts = async () => 8;
        w.demand.fairShare = async () => 2;
        const out = await w.engine.run(request(), w.inputs(['a.cy.ts', 'b.cy.ts', 'c.cy.ts', 'd.cy.ts']));
        expect(w.demand.requested[0]).toEqual([0, 1]);
        expect(Object.values(statusOf(out))).toEqual(['passed', 'passed', 'passed', 'passed']);
    });

    it('a fair share it cannot read does not stop the suite: it plans under the account ceiling as before', async () => {
        const w = world({ specs: { 'a.cy.ts': { ms: 9 * MIN }, 'b.cy.ts': { ms: 8 * MIN } } });
        w.demand.fairShare = async () => {
            throw new Error('db down');
        };
        const out = await w.engine.run(request(), w.inputs(['a.cy.ts', 'b.cy.ts']));
        expect(w.demand.requested[0]).toEqual([0, 1]);
        expect(Object.values(statusOf(out))).toEqual(['passed', 'passed']);
    });

    it('keeps asking for the hosts while it waits for them, so a host that registers after the demand row would lapse still serves its shard', async () => {
        // dev, 2026-11-25: the suite asked once, the rows lapsed after 120 s, and the three hosts that registered at 3 min
        // were ended as served the second they came; every spec was infra.
        const w = world({ specs: { 'a.cy.ts': { ms: MIN }, 'b.cy.ts': { ms: MIN }, 'c.cy.ts': { ms: MIN } } });
        const start = w.clock.now();
        w.demand.readyAt = start + 3 * MIN;
        const out = await w.engine.run(request(), w.inputs(['a.cy.ts', 'b.cy.ts', 'c.cy.ts']));
        const beforeHosts = w.demand.requested.filter((_, i) => w.demand.requestedAt[i] > start && w.demand.requestedAt[i] < start + 3 * MIN);
        expect(beforeHosts.length).toBeGreaterThanOrEqual(3);
        for (const shards of beforeHosts) expect([...shards].sort()).toEqual([0, 1, 2]);
        expect(Object.values(statusOf(out))).toEqual(['passed', 'passed', 'passed']);
    });

    it('waits while its shards are queued behind other work in a full account, and runs once the fleet makes the hosts', async () => {
        // dev, 2026-12-04: a template build held the account's one host for 22 min; the baseline asked at its start, gave up
        // after the 10 min host wait and every spec was infra, though the fleet had only queued the demand.
        const w = world({ specs: { 'a.cy.ts': { ms: MIN }, 'b.cy.ts': { ms: MIN } } }, { maxShards: 1 });
        w.demand.queuedUntil = w.clock.now() + 22 * MIN;
        const out = await w.engine.run(request(), w.inputs(['a.cy.ts', 'b.cy.ts']));
        expect(statusOf(out)).toEqual({ 'a.cy.ts': 'passed', 'b.cy.ts': 'passed' });
    });

    it('still gives up on a queue that never moves, at the queue bound', async () => {
        const w = world({ specs: { 'a.cy.ts': { ms: MIN } } }, { maxShards: 1 });
        const start = w.clock.now();
        w.demand.queuedUntil = start + 10 * 60 * MIN;
        const out = await w.engine.run(request(), w.inputs(['a.cy.ts']));
        expect(statusOf(out)).toEqual({ 'a.cy.ts': 'infra' });
        expect(w.clock.now() - start).toBeLessThanOrEqual(75 * MIN);
    });

    it('records when each shard got its host ready and when its specs ended, so the page can say where the time went', async () => {
        const w = world({ specs: { 'a.cy.ts': { ms: 2 * MIN }, 'b.cy.ts': { ms: MIN } } }, { maxShards: 2 });
        await w.engine.run(request(), w.inputs(['a.cy.ts', 'b.cy.ts']));
        for (const shard of [0, 1]) {
            const m = w.runs.moments.get(`sr-1|${shard}`)!;
            expect(m.running).toBeDefined();
            expect(m.finished! - m.running!).toBeGreaterThanOrEqual(MIN);
        }
        expect((await w.runs.shards(ORG, 'sr-1')).map((s) => s.state)).toEqual(['finished', 'finished']);
    });

    it('records each spec result when its shard has it, not at the end of the shard', async () => {
        const w = world({ specs: { 'a.cy.ts': { ms: MIN }, 'b.cy.ts': { ms: MIN }, 'c.cy.ts': { ms: MIN } } }, { maxShards: 1 });
        await w.engine.run(request(), w.inputs(['a.cy.ts', 'b.cy.ts', 'c.cy.ts']));
        const at = (s: string) => w.runs.recordedAt('sr-1', 'shard', s)!;
        expect(at('a.cy.ts')).toBeLessThan(at('b.cy.ts'));
        expect(at('b.cy.ts')).toBeLessThan(at('c.cy.ts'));
        expect(await w.runs.results(ORG, 'sr-1')).toHaveLength(3);
    });

    it('keeps a red spec as a result with its error signature, and a green run ends passed', async () => {
        const red = world({ specs: { 'a.cy.ts': {}, 'b.cy.ts': { pr: [{ fail: 'Timed out after 4000ms: no .cart' }] } } }, { maxShards: 1 });
        const out = await red.engine.run(request(), red.inputs(['a.cy.ts', 'b.cy.ts']));
        expect(statusOf(out)).toEqual({ 'a.cy.ts': 'passed', 'b.cy.ts': 'failed' });
        expect(out.firstPass.find((s) => s.spec === 'b.cy.ts')?.result?.errorSignature).toBe('Timed out after <n>ms: no .cart');
        const green = world({ specs: { 'a.cy.ts': {} } }, { maxShards: 1 });
        expect((await green.engine.run(request(), green.inputs(['a.cy.ts']))).state).toBe('passed');
    });

    it('a shard past its timeout is stopped; the specs it finished stay results and the rest are not_run', async () => {
        const w = world({ specs: { 'a.cy.ts': { ms: MIN }, 'b.cy.ts': { ms: 90 * MIN } } }, { maxShards: 1 });
        const out = await w.engine.run(request(), w.inputs(['a.cy.ts', 'b.cy.ts']));
        expect(statusOf(out)).toEqual({ 'a.cy.ts': 'passed', 'b.cy.ts': 'not_run' });
        expect((await w.runs.results(ORG, 'sr-1')).find((r) => r.spec === 'b.cy.ts')?.status).toBe('not_run');
        // Never red: a spec nobody ran proves nothing, and the run is not a pass.
        expect(out.state).toBe('neutral');
    });

    it("a run with a deadline (the Run's 45 minutes) never goes past it: the shard is stopped there, the rest is not_run and nothing re-runs after it", async () => {
        const w = world(
            { specs: { 'a.cy.ts': { ms: MIN }, 'b.cy.ts': { ms: 90 * MIN } } },
            { maxShards: 1 },
        );
        const started = w.clock.now();
        const out = await w.engine.run(request(), { ...w.inputs(['a.cy.ts', 'b.cy.ts']), deadlineAt: started + 10 * MIN });
        expect(statusOf(out)).toEqual({ 'a.cy.ts': 'passed', 'b.cy.ts': 'not_run' });
        expect(out.state).toBe('neutral');
        // Polling granularity aside, the run ends at the deadline, not at the recipe's 25 minute shard cap or the 12 minute re-run phase.
        expect(w.clock.now() - started).toBeLessThanOrEqual(10 * MIN + 2 * MIN);
    });

    it('a runner that crashed after some results re-runs the specs it had not reported, once, on the same host', async () => {
        const w = world({ specs: { 'a.cy.ts': {}, 'b.cy.ts': { pr: ['crash', 'pass'] }, 'c.cy.ts': {} } }, { maxShards: 1 });
        const out = await w.engine.run(request(), w.inputs(['a.cy.ts', 'b.cy.ts', 'c.cy.ts']));
        expect(statusOf(out)).toEqual({ 'a.cy.ts': 'passed', 'b.cy.ts': 'passed', 'c.cy.ts': 'passed' });
        expect(w.cell.starts.map((s) => s.specs)).toEqual([['a.cy.ts', 'b.cy.ts', 'c.cy.ts'], ['b.cy.ts', 'c.cy.ts']]);
        expect(new Set(w.cell.starts.map((s) => s.claimId)).size).toBe(1);
    });

    it('a second crash is infra for what is left, never a failure of the PR', async () => {
        const w = world({ specs: { 'a.cy.ts': {}, 'b.cy.ts': { pr: ['crash'] }, 'c.cy.ts': {} } }, { maxShards: 1 });
        const out = await w.engine.run(request(), w.inputs(['a.cy.ts', 'b.cy.ts', 'c.cy.ts']));
        expect(statusOf(out)).toEqual({ 'a.cy.ts': 'passed', 'b.cy.ts': 'infra', 'c.cy.ts': 'infra' });
        // Two starts in the shard's claim, then one on a fresh host that crashes the same way.
        expect(w.cell.starts.map((x) => x.claimId)).toEqual(['claim:suite:sr-1:0', 'claim:suite:sr-1:0', 'claim:suite:sr-1:62:0']);
        // An infra red the fresh host did not recover fails the run: neutral would read as passing on GitHub.
        expect(out.state).toBe('failed');
    });

    it('a runner that left no result at all is infra for the whole shard', async () => {
        const w = world({ specs: { 'a.cy.ts': { pr: ['crash'] }, 'b.cy.ts': {} } }, { maxShards: 1 });
        expect(statusOf(await w.engine.run(request(), w.inputs(['a.cy.ts', 'b.cy.ts'])))).toEqual({ 'a.cy.ts': 'infra', 'b.cy.ts': 'infra' });
    });

    // kr-mono on dev: 75 Cypress specs stored as infra with nothing more, because the image had no Cypress binary.
    it("stores why the runner reported nothing with each infra spec: the reason and the runner's last error line", async () => {
        const w = world({ specs: { 'a.cy.ts': { pr: ['crash'] }, 'b.cy.ts': {} }, log: 'Error: The cypress npm package is installed, but the Cypress binary is missing.' }, { maxShards: 1 });
        await w.engine.run(request(), w.inputs(['a.cy.ts', 'b.cy.ts']));
        const infra = (await w.runs.results(ORG, 'sr-1')).filter((r) => r.status === 'infra');
        expect(infra.length).toBeGreaterThan(0);
        for (const r of infra) expect(r.errorSignature).toMatch(/^(?:no_result_file|crashed).*: Error: The cypress npm package is installed, but the Cypress binary is missing\.$/);
    });

    it('a host the fleet could not make is not waited for: its specs go to the shards that came', async () => {
        const w = world({ specs: Object.fromEntries(['a', 'b', 'c', 'd', 'e', 'f'].map((n) => [`${n}.cy.ts`, { ms: 4 * MIN }])) });
        w.demand.failed.add(2);
        const out = await w.engine.run(request(), w.inputs(['a', 'b', 'c', 'd', 'e', 'f'].map((n) => `${n}.cy.ts`)));
        expect(out.firstPass.every((s) => s.status === 'passed')).toBe(true);
        const plan = await w.runs.shards(ORG, 'sr-1');
        expect(plan.filter((s) => s.specs.length > 0).map((s) => s.shard)).toEqual([0, 1]);
        expect(plan.flatMap((s) => s.specs).sort()).toEqual(['a', 'b', 'c', 'd', 'e', 'f'].map((n) => `${n}.cy.ts`));
    });

    it("says why no host came: the blocker on shard 0 and the diagnosis, with the fleet's own failure reason", async () => {
        const w = world(
            { specs: { 'a.cy.ts': { ms: MIN }, 'b.cy.ts': { ms: MIN } } },
            { maxShards: 1 },
        );
        w.demand.failed.add(0);
        w.demand.failed.add(62);
        const lines: Array<Record<string, unknown>> = [];
        const engine = new SuiteEngine({ env: w.cell, runs: w.runs, stats: w.stats, demand: w.demand, clock: w.clock, log: (l) => lines.push(l) });
        const out = await engine.run(request(), w.inputs(['a.cy.ts', 'b.cy.ts']));
        expect(Object.values(statusOf(out))).toEqual(['infra', 'infra']);
        const stored = (await w.runs.shards(ORG, 'sr-1')).find((s) => s.shard === 0)?.blocker;
        expect(stored).toEqual({ kind: 'host', signature: 'host_failed:host_unavailable', message: expect.stringContaining('host_unavailable') });
        expect(out.classification?.diagnosis).toMatchObject({ specsTotal: 2, specsRan: 0, noHost: { code: 'host_failed:host_unavailable' } });
        expect(lines.filter((l) => l.msg === 'suite.diagnosis')).toEqual([expect.objectContaining({ specsTotal: 2, specsRan: 0, noHostCode: 'host_failed:host_unavailable' })]);
    });

    it('names the shard cap in the classification and in one suite.diagnosis line when the shard stopped with specs left', async () => {
        const w = world({ specs: { 'a.cy.ts': { ms: MIN }, 'b.cy.ts': { ms: 90 * MIN } } }, { maxShards: 1 });
        const lines: Array<Record<string, unknown>> = [];
        const engine = new SuiteEngine({ env: w.cell, runs: w.runs, stats: w.stats, demand: w.demand, clock: w.clock, log: (l) => lines.push(l) });
        const out = await engine.run(request(), w.inputs(['a.cy.ts', 'b.cy.ts']));
        expect(out.classification?.diagnosis).toMatchObject({ specsTotal: 2, specsRan: 1, shardCapMs: expect.any(Number) });
        expect(out.classification?.tests.find((t) => t.spec === 'b.cy.ts')).toMatchObject({ reason: 'not_run', causeCode: 'shard_timeout' });
        expect(lines.filter((l) => l.msg === 'suite.diagnosis')).toEqual([expect.objectContaining({ specsTotal: 2, specsRan: 1, notRun: 1, shardCapMs: expect.any(Number) })]);
    });

    it('a shard whose claim is blocked has its specs as infra when no sibling can take them (and no fresh host to retry them on)', async () => {
        const w = world({ specs: Object.fromEntries(['a', 'b', 'c'].map((n) => [`${n}.cy.ts`, { ms: 4 * MIN }])), blocked: () => true }, { maxShards: 1 });
        const out = await w.engine.run(request(), w.inputs(['a', 'b', 'c'].map((n) => `${n}.cy.ts`)));
        expect(Object.values(statusOf(out))).toEqual(['infra', 'infra', 'infra']);
    });

    it('names why a shard was refused: one suite.shard_blocked line and the blocker on the shard, in the safe projection (no raw message)', async () => {
        const w = world({ specs: { 'a.cy.ts': { ms: MIN } }, blocked: () => true }, { maxShards: 1 });
        const secret = `ghp_${'a1B2c3D4e5'.repeat(4)}`;
        w.cell.acquire = async () => ({ status: 'blocked', blockers: [{ kind: 'resources', signature: 'no_capacity', message: `no host left for ${secret}` }] });
        const lines: Array<Record<string, unknown>> = [];
        const engine = new SuiteEngine({ env: w.cell, runs: w.runs, stats: w.stats, demand: w.demand, clock: w.clock, log: (l) => lines.push(l) });
        await engine.run(request(), w.inputs(['a.cy.ts']));
        const logged = lines.filter((l) => l.msg === 'suite.shard_blocked');
        expect(logged).toEqual([expect.objectContaining({ suiteRunId: 'sr-1', 'kodus.organization.id': ORG, shard: 0, claimId: expect.any(String), kind: 'resources', signature: 'no_capacity', message: expect.any(String) })]);
        const stored = (await w.runs.shards(ORG, 'sr-1')).find((s) => s.shard === 0)?.blocker;
        expect(stored).toEqual({ kind: 'resources', signature: 'no_capacity', message: expect.any(String) });
        expect(stored!.message.length).toBeGreaterThan(0);
        expect(JSON.stringify([logged, stored])).not.toContain(secret);
    });

    it('a shard whose claim is blocked has its specs run by the siblings that finish, on the PR build they hold', async () => {
        const w = world({ specs: Object.fromEntries(['a', 'b', 'c'].map((n) => [`${n}.cy.ts`, { ms: 4 * MIN }])), blocked: (r) => r.shard === 1 || r.shard === 62 });
        const out = await w.engine.run(request(), w.inputs(['a', 'b', 'c'].map((n) => `${n}.cy.ts`)));
        expect(Object.values(statusOf(out))).toEqual(['passed', 'passed', 'passed']);
        expect(out.firstPass.every((s) => s.shard !== 1)).toBe(true);
    });

    it('a shard whose boot failed on a platform step asks again once under a new key, releases the failed claim, and then runs its specs', async () => {
        const specs = Object.fromEntries(['a', 'b', 'c'].map((n) => [`${n}.cy.ts`, { ms: 4 * MIN }]));
        // Shard 0's first claim dies on the tarball stream (dev 2026-12-03); the retry boots.
        const w = world({ specs, bootFailed: (r) => (r.shard === 0 && r.idempotencyKey === 'suite:sr-1:0' ? 'repo_fetch' : undefined) }, { maxShards: 3 });
        const out = await w.engine.run(request(), w.inputs(Object.keys(specs)));
        expect(Object.values(statusOf(out))).toEqual(['passed', 'passed', 'passed']);
        const keys = w.cell.acquires.filter((a) => a.shard === 0).map((a) => a.idempotencyKey);
        expect(keys).toEqual(['suite:sr-1:0', 'suite:sr-1:0:1']);
        // The retry is the same shard, so the same host (bound to the shard, not to the key).
        expect(w.cell.acquires.filter((a) => a.shard === 0).every((a) => a.suiteRunId === 'sr-1')).toBe(true);
        expect(w.cell.released.length).toBeGreaterThan(0);
        expect(out.firstPass.some((s) => s.shard === 0)).toBe(true);
    });

    it('a shard whose source could not be staged (source_unavailable) asks again once under a new key', async () => {
        const specs = Object.fromEntries(['a', 'b', 'c'].map((n) => [`${n}.cy.ts`, { ms: 4 * MIN }]));
        const w = world({ specs, bootFailed: (r) => (r.shard === 0 && r.idempotencyKey === 'suite:sr-1:0' ? 'source_unavailable' : undefined) }, { maxShards: 3 });
        const out = await w.engine.run(request(), w.inputs(Object.keys(specs)));
        expect(Object.values(statusOf(out))).toEqual(['passed', 'passed', 'passed']);
        expect(w.cell.acquires.filter((a) => a.shard === 0).map((a) => a.idempotencyKey)).toEqual(['suite:sr-1:0', 'suite:sr-1:0:1']);
    });

    it('a shard that fails its boot twice gives up: its specs go to the siblings and its demand stops being refreshed', async () => {
        const specs = Object.fromEntries(['a', 'b', 'c'].map((n) => [`${n}.cy.ts`, { ms: 20 * MIN }]));
        const w = world({ specs, bootFailed: (r) => (r.shard === 1 && r.idempotencyKey.startsWith('suite:sr-1:1') ? 'create_workload' : undefined) }, { maxShards: 3 });
        const out = await w.engine.run(request(), w.inputs(Object.keys(specs)));
        // One retry only: the original key and `:1`, never a third ask.
        expect(w.cell.acquires.filter((a) => a.shard === 1).map((a) => a.idempotencyKey)).toEqual(['suite:sr-1:1', 'suite:sr-1:1:1']);
        expect(Object.values(statusOf(out))).toEqual(['passed', 'passed', 'passed']);
        expect(out.firstPass.every((s) => s.shard !== 1)).toBe(true);
        // Once a refresh leaves the shard out (it gave up), no later row asks for it again, and the run's long shards still refresh the others.
        const rows = w.demand.requested;
        const gaveUp = rows.findIndex((shards) => !shards.includes(1));
        expect(gaveUp).toBeGreaterThan(0);
        expect(rows.length - gaveUp).toBeGreaterThan(3);
        expect(rows.slice(gaveUp).every((shards) => !shards.includes(1))).toBe(true);
    });

    it('a claim refused for room is not retried as a failed boot: the wait already covered it', async () => {
        const w = world({ specs: { 'a.cy.ts': { ms: MIN } }, blocked: (r) => r.shard === 0 && r.idempotencyKey !== 'suite:sr-1:0:1' }, { maxShards: 1 });
        await w.engine.run(request(), w.inputs(['a.cy.ts']));
        expect(w.cell.acquires.some((a) => a.idempotencyKey === 'suite:sr-1:0:1')).toBe(false);
    });

    it('asks for its hosts again while it runs, so the demand row (120 s) never lapses under a long shard', async () => {
        const w = world({ specs: { 'a.cy.ts': { ms: 12 * MIN } } }, { maxShards: 1 });
        await w.engine.run(request(), w.inputs(['a.cy.ts']));
        const at = w.demand.requestedAt;
        expect(at.length).toBeGreaterThan(5);
        for (let i = 1; i < at.length; i++) expect(at[i] - at[i - 1]).toBeLessThanOrEqual(60_000);
    });

    it('learns the durations of the specs that passed and of the ones that failed: a failing spec costs its shard that time too', async () => {
        const w = world({ specs: { 'a.cy.ts': { ms: 2 * MIN }, 'b.cy.ts': { ms: 3 * MIN, pr: [{ fail: 'boom' }] } } }, { maxShards: 1 });
        await w.engine.run(request(), w.inputs(['a.cy.ts', 'b.cy.ts']));
        expect(await w.stats.read({ organizationId: ORG, environmentId: ENV }, ['a.cy.ts', 'b.cy.ts'])).toEqual({ 'a.cy.ts': { p50Ms: 2 * MIN }, 'b.cy.ts': { p50Ms: 3 * MIN } });
    });

    it('releases every claim and ends its demand when it is done, however it ended', async () => {
        const w = world({ specs: { 'a.cy.ts': { pr: ['crash'] }, 'b.cy.ts': {} } });
        await w.engine.run(request(), w.inputs(['a.cy.ts', 'b.cy.ts']));
        expect([...w.cell.claims.values()].every((c) => c.released)).toBe(true);
        expect(w.demand.ended).toBe(1);
    });

    it('the same request twice runs the suite once', async () => {
        const w = world({ specs: { 'a.cy.ts': {} } }, { maxShards: 1 });
        const first = await w.engine.run(request(), w.inputs(['a.cy.ts']));
        const again = await w.engine.run(request(), w.inputs(['a.cy.ts']));
        expect(first.replayed).toBe(false);
        expect(again).toMatchObject({ replayed: true, state: 'passed' });
        expect(w.cell.starts).toHaveLength(1);
    });

    it('runs the specs red on the previous push, then those that cover the diff, first in their shard, and balances the same', async () => {
        const w = world({ specs: { 'a.cy.ts': { ms: 10_000 }, 'b.cy.ts': { ms: 20_000 }, 'c.cy.ts': { ms: 30_000 } } }, { maxShards: 1 });
        await w.engine.run(request(), { ...w.inputs(['a.cy.ts', 'b.cy.ts', 'c.cy.ts']), order: { failedBefore: ['c.cy.ts'], diffCoverage: { 'b.cy.ts': 2 } } });
        expect(w.cell.starts[0].specs).toEqual(['c.cy.ts', 'b.cy.ts', 'a.cy.ts']);
        const w2 = world({ specs: { 'a.cy.ts': { ms: 10_000 }, 'b.cy.ts': { ms: 20_000 }, 'c.cy.ts': { ms: 30_000 } } }, { maxShards: 1 });
        await w2.engine.run(request(), w2.inputs(['a.cy.ts', 'b.cy.ts', 'c.cy.ts']));
        // Without the order input the specs keep their path order (no stored duration yet).
        expect(w2.cell.starts[0].specs).toEqual(['a.cy.ts', 'b.cy.ts', 'c.cy.ts']);
    });

    describe('fail fast', () => {
        const names = Array.from({ length: 10 }, (_, i) => `s${i}.cy.ts`);
        const red = { pr: [{ fail: 'boom' }], ms: MIN };
        const spec = (failing: string[]) => Object.fromEntries(names.map((n) => [n, failing.includes(n) ? red : { ms: MIN }]));

        it('stops the first pass when more than 25% of the first batch failed: the command is stopped, the rest is not_run, nothing re-runs and the classifier sees a mass failure', async () => {
            const w = world({ specs: spec(['s0.cy.ts', 's1.cy.ts']) }, { maxShards: 1 });
            const started = w.clock.now();
            const out = await w.engine.run(request(), w.inputs(names, {}));
            expect(statusOf(out)).toEqual({ ...Object.fromEntries(names.map((n) => [n, 'not_run'])), 's0.cy.ts': 'failed', 's1.cy.ts': 'failed' });
            // Two minutes of work and a poll, not ten.
            expect(w.clock.now() - started).toBeLessThan(4 * MIN);
            // No re-run on the PR or main, and the not-run specs are not given a fresh host either.
            expect(w.cell.starts).toHaveLength(1);
            expect(out.classification?.massFailure).toBe(true);
            expect(out.state).toBe('neutral');
        });

        it('across shards: one shard seeing the failures stops the others too', async () => {
            const w = world({ specs: spec(['s0.cy.ts', 's1.cy.ts', 's2.cy.ts']) }, { maxShards: 2 });
            const started = w.clock.now();
            const out = await w.engine.run(request(), w.inputs(names, {}));
            expect(Object.values(statusOf(out)).filter((s) => s === 'not_run').length).toBeGreaterThanOrEqual(4);
            expect(w.clock.now() - started).toBeLessThan(6 * MIN);
            expect(out.classification?.massFailure).toBe(true);
        });

        it('goes on when failures stay within 25% of the first batch', async () => {
            const w = world({ specs: spec(['s0.cy.ts']) }, { maxShards: 1 });
            const out = await w.engine.run(request(), w.inputs(names));
            expect(Object.values(statusOf(out)).filter((s) => s === 'passed')).toHaveLength(9);
            expect(out.classification?.massFailure).toBe(false);
        });

        // dev Run 107549ae: two specs red on a dead 127.0.0.1:5001 and one real failure cut a 74-spec suite after 8.
        const noAnswer = { fail: '`cy.request()` failed trying to load: http://127.0.0.1:5001/p/x the request failed without a response' };
        const assertion = { fail: 'AssertionError: expected 3 to equal 4' };

        it('does not stop on specs red because a local service did not answer: 2 of them and 1 assertion failure in the first 8', async () => {
            const w = world({ specs: Object.fromEntries(names.map((n, i) => [n, { ms: MIN, ...(i === 1 || i === 2 ? { pr: [noAnswer] } : i === 3 ? { pr: [assertion] } : {}) }])) }, { maxShards: 1 });
            const out = await w.engine.run(request(), w.inputs(names));
            expect(Object.values(statusOf(out)).filter((s) => s === 'not_run')).toHaveLength(0);
        });

        it('a real failure in the first spec of a shard still counts: 2 assertion failures at the start stop', async () => {
            const w = world({ specs: Object.fromEntries(names.map((n, i) => [n, { ms: MIN, ...(i <= 1 ? { pr: [assertion] } : {}) }])) }, { maxShards: 1 });
            const out = await w.engine.run(request(), w.inputs(names, {}));
            expect(Object.values(statusOf(out)).filter((s) => s === 'not_run').length).toBeGreaterThan(0);
        });

        it('stops when most specs fail on a dead local service: 8 of 8 environment failures with 10 finished, the rest not_run with cause environment_down', async () => {
            const many = Array.from({ length: 14 }, (_, i) => `e${String(i).padStart(2, '0')}.cy.ts`);
            const w = world({ specs: Object.fromEntries(many.map((n) => [n, { ms: MIN, pr: [noAnswer] }])) }, { maxShards: 1 });
            const out = await w.engine.run(request(), w.inputs(many));
            const notRun = out.classification?.tests.filter((t) => t.reason === 'not_run') ?? [];
            expect(notRun.length).toBeGreaterThan(0);
            expect(notRun.every((t) => t.causeCode === 'environment_down')).toBe(true);
        });

        it('does not stop on 3 environment failures in 10', async () => {
            const w = world({ specs: Object.fromEntries(names.map((n, i) => [n, { ms: MIN, ...(i < 3 ? { pr: [noAnswer] } : {}) }])) }, { maxShards: 1 });
            const out = await w.engine.run(request(), w.inputs(names));
            expect(Object.values(statusOf(out)).filter((s) => s === 'not_run')).toHaveLength(0);
        });

        it('still stops on a real mass failure: 4 assertion failures in the first 8 judged', async () => {
            const w = world({ specs: Object.fromEntries(names.map((n, i) => [n, { ms: MIN, ...(i >= 1 && i <= 4 ? { pr: [assertion] } : {}) }])) }, { maxShards: 1 });
            const out = await w.engine.run(request(), w.inputs(names, {}));
            expect(Object.values(statusOf(out)).filter((s) => s === 'not_run').length).toBeGreaterThan(0);
            expect(out.classification?.massFailure).toBe(true);
        });

        describe('the ratio stop needs evidence against the PR', () => {
            // dev: 3 of the first 5 specs failed in a login `before all` hook and 69 never ran, with no main baseline to say whose fault it was.
            const login = Object.fromEntries(names.map((n, i) => [n, { ms: MIN, ...(i < 3 ? { pr: [{ fail: 'login hook failed' }] } : {}) }]));
            const settled = (out: Parameters<typeof statusOf>[0]) => Object.values(statusOf(out)).filter((s) => s === 'not_run');

            it('with no baseline found, 3 of the first 5 failing does not stop: every spec runs', async () => {
                const w = world({ specs: login }, { maxShards: 1 });
                const out = await w.engine.run(request(), w.inputs(names));
                expect(settled(out)).toHaveLength(0);
                expect(w.cell.starts[0].specs).toEqual(names);
            });

            it('with a baseline that holds the specs that fail, the same failures stop it', async () => {
                const w = world({ specs: login }, { maxShards: 1 });
                const out = await w.engine.run(request(), w.inputs(names, {}));
                expect(settled(out).length).toBeGreaterThan(0);
            });

            it('a spec that failed on main too is not counted: no stop', async () => {
                const w = world({ specs: login }, { maxShards: 1 });
                const out = await w.engine.run(request(), w.inputs(names, { failing: ['s0.cy.ts', 's1.cy.ts', 's2.cy.ts'] }));
                expect(settled(out)).toHaveLength(0);
            });

            it('a baseline that is all green but one of the three still counts the other two: it stops at 2 of 5', async () => {
                const w = world({ specs: login }, { maxShards: 1 });
                const out = await w.engine.run(request(), w.inputs(names, { failing: ['s0.cy.ts'] }));
                expect(settled(out).length).toBeGreaterThan(0);
            });

            it('fail_fast false turns the ratio stop off even with a baseline where they passed', async () => {
                const w = world({ specs: login }, { maxShards: 1, failFast: false });
                const out = await w.engine.run(request(), w.inputs(names, {}));
                expect(settled(out)).toHaveLength(0);
            });

            it('fail_fast false keeps the environment stop: most specs red on a dead local service still stop it, with cause environment_down', async () => {
                const many = Array.from({ length: 14 }, (_, i) => `e${String(i).padStart(2, '0')}.cy.ts`);
                const w = world({ specs: Object.fromEntries(many.map((n) => [n, { ms: MIN, pr: [{ fail: '`cy.request()` failed trying to load: http://127.0.0.1:5001/p/x the request failed without a response' }] }])) }, { maxShards: 1, failFast: false });
                const out = await w.engine.run(request(), w.inputs(many));
                const notRun = out.classification?.tests.filter((t) => t.reason === 'not_run') ?? [];
                expect(notRun.length).toBeGreaterThan(0);
                expect(notRun.every((t) => t.causeCode === 'environment_down')).toBe(true);
            });
        });

        it('a baseline is never cut short: it is main alone and must be complete', async () => {
            const w = world({ specs: Object.fromEntries(names.map((n) => [n, { main: [{ fail: 'boom' } as const], ms: MIN }])) }, { maxShards: 1 });
            const out = await w.engine.run(request({ mode: 'baseline', prNumber: undefined, prSha: undefined, mergeBase: undefined }), w.inputs(names));
            expect(Object.values(statusOf(out)).filter((s) => s === 'failed')).toHaveLength(10);
        });
    });

    describe('cancelling a running suite', () => {
        const names = ['a.cy.ts', 'b.cy.ts', 'c.cy.ts', 'd.cy.ts'];

        it('stops every command, releases every claim, ends the demand and closes the run cancelled: no re-run, no classification, no regression', async () => {
            const w = world({ specs: Object.fromEntries(names.map((n) => [n, { ms: 10 * MIN, ...(n === 'a.cy.ts' ? { pr: [{ fail: 'boom' }] } : {}) }])) }, { maxShards: 2 });
            const stop = new AbortController();
            const started = w.clock.now();
            // A newer push arrives while the shards run.
            const sleep = w.clock.sleep;
            let polls = 0;
            w.clock.sleep = async (ms) => {
                await sleep(ms);
                if (++polls === 4) stop.abort();
            };
            const out = await w.engine.run(request(), { ...w.inputs(names), signal: stop.signal });
            expect(out.state).toBe('cancelled');
            expect(out.classification).toBeUndefined();
            expect((await w.runs.get(ORG, 'sr-1'))?.state).toBe('cancelled');
            expect([...w.cell.claims.values()].every((c) => c.released)).toBe(true);
            expect(w.demand.ended).toBe(1);
            // Nothing after the cancel: no re-run of the red spec, no fresh host, no main host.
            expect(w.cell.acquires.map((a) => a.shard).sort()).toEqual([0, 1]);
            expect(w.clock.now() - started).toBeLessThan(5 * MIN);
        });

        // Dev 2026-12-06: an operator marked the row cancelled by hand; the workflow kept renewing its demand and held the only host slot.
        it('a row ended by hand while the suite runs: it stops renewing its demand, takes no claim and gives the demand back', async () => {
            const w = world({ specs: Object.fromEntries(names.map((n) => [n, { ms: 10 * MIN }])) }, { maxShards: 1 });
            w.demand.queuedUntil = w.clock.now() + 50 * MIN;
            const sleep = w.clock.sleep;
            let polls = 0;
            w.clock.sleep = async (ms) => {
                await sleep(ms);
                if (++polls === 20) await w.runs.finish(ORG, 'sr-1', 'cancelled', new Date(w.clock.now()));
            };
            const out = await w.engine.run(request(), w.inputs(names));
            expect(out.state).toBe('cancelled');
            expect(w.cell.acquires).toEqual([]);
            expect(w.demand.ended).toBe(1);
            // 20 polls of 5 s: the demand was renewed before the row ended and not after (45 s pace).
            expect(w.demand.requested.length).toBeLessThanOrEqual(3);
        });

        // Dev 2026-12-08: a Run-mode suite was cancelled (its row closed) while one shard still waited on the hub for its claim; the
        // run waited for that acquire, so the claims its siblings held stayed taken for 35 more minutes, until the cells were revoked.
        it('a cancel while a shard still waits for its claim ends the run at once and releases every claim, the late one when it comes', async () => {
            const w = world({ acquireDelayMs: (r) => (r.shard === 0 ? 60 * MIN : undefined), specs: Object.fromEntries(names.map((n) => [n, { ms: 10 * MIN }])) }, { maxShards: 2 });
            const stop = new AbortController();
            const started = w.clock.now();
            const sleep = w.clock.sleep;
            w.clock.sleep = async (ms) => {
                await sleep(ms);
                if (!stop.signal.aborted && w.clock.now() - started >= 2 * MIN) stop.abort();
            };
            const out = await w.engine.run(request(), { ...w.inputs(names), signal: stop.signal });
            expect(out.state).toBe('cancelled');
            expect(w.clock.now() - started).toBeLessThan(10 * MIN);
            const held = [...w.cell.claims.values()];
            expect(held.length).toBeGreaterThan(0);
            expect(held.every((c) => c.released)).toBe(true);
            expect(w.demand.ended).toBe(1);
        });

        it('a cancel before the hosts came takes no claim at all', async () => {
            const w = world({ specs: { 'a.cy.ts': {} } }, { maxShards: 1 });
            const stop = new AbortController();
            stop.abort();
            const out = await w.engine.run(request(), { ...w.inputs(['a.cy.ts']), signal: stop.signal });
            expect(out.state).toBe('cancelled');
            expect(w.cell.starts).toEqual([]);
            expect(w.demand.ended).toBe(1);
        });
    });
});

describe('the time a spec costs a shard', () => {
    it("stores a passing spec at the wall time it cost, the runner's start for each spec included, not at the duration the report gives", async () => {
        // Cypress under gVisor: every spec reports 30 s but costs 80 s of the shard (50 s opening the browser).
        const w = world({ overheadMs: 50_000, specs: Object.fromEntries(['a', 'b', 'c', 'd', 'e', 'f'].map((n) => [`${n}.cy.ts`, { ms: 30_000 }])) }, { maxShards: 1 });
        await w.engine.run(request(), w.inputs(['a', 'b', 'c', 'd', 'e', 'f'].map((n) => `${n}.cy.ts`)));
        for (const n of ['a', 'b', 'c', 'd', 'e', 'f']) expect(Math.abs(w.stats.rows.get(`${ORG}|${ENV}|${n}.cy.ts`)!.p50Ms - 80_000)).toBeLessThanOrEqual(5_000);
    });

    it('plans one more shard when the stored wall times no longer fit the target in the shards it had', async () => {
        const specs = Array.from({ length: 12 }, (_, i) => `s${i}.cy.ts`);
        const w = world({ specs: Object.fromEntries(specs.map((s) => [s, { ms: 30_000 }])) }, { maxShards: 8 });
        // 12 specs at 80 s is 16 min of work: two shards by the 10 minute target.
        for (const s of specs) await w.stats.record({ organizationId: ORG, environmentId: ENV }, 'x', [{ spec: s, status: 'passed', durationMs: 80_000 }]);
        await w.engine.run(request(), w.inputs(specs));
        expect(w.demand.requested[0]).toEqual([0, 1]);
    });

    it('plans for the shard cap, not only the target: a shard that may run 3 minutes is planned 2.4 minutes of work', async () => {
        const specs = Array.from({ length: 10 }, (_, i) => `s${i}.cy.ts`);
        const w = world({ specs: Object.fromEntries(specs.map((s) => [s, { ms: 30_000 }])) }, { maxShards: 8, shardTimeoutMs: 3 * MIN });
        for (const s of specs) await w.stats.record({ organizationId: ORG, environmentId: ENV }, 'x', [{ spec: s, status: 'passed', durationMs: 60_000 }]);
        await w.engine.run(request(), w.inputs(specs));
        // 10 minutes of work: three shards by the 4 minute target, five by the 2.4 minutes the cap allows.
        expect(w.demand.requested[0]).toEqual([0, 1, 2, 3, 4]);
    });
});

describe('the runner start of a shard', () => {
    it('is stored once for the environment, not spread over the specs', async () => {
        // Each command starts the runner in 150 s before its first spec; the specs report 30 s each.
        const w = world({ startMs: 150_000, specs: Object.fromEntries(['a', 'b', 'c', 'd'].map((n) => [`${n}.cy.ts`, { ms: 30_000 }])) }, { maxShards: 1 });
        await w.engine.run(request(), w.inputs(['a', 'b', 'c', 'd'].map((n) => `${n}.cy.ts`)));
        expect(Math.abs(w.stats.rows.get(`${ORG}|${ENV}|${SHARD_START_KEY}`)!.p50Ms - 150_000)).toBeLessThanOrEqual(10_000);
        for (const n of ['a', 'b', 'c', 'd']) expect(Math.abs(w.stats.rows.get(`${ORG}|${ENV}|${n}.cy.ts`)!.p50Ms - 30_000)).toBeLessThanOrEqual(10_000);
    });

    it('is planned once per shard: the specs get what the 10 minute target leaves after it', async () => {
        const specs = Array.from({ length: 12 }, (_, i) => `s${i}.cy.ts`);
        const w = world({ specs: Object.fromEntries(specs.map((s) => [s, { ms: 30_000 }])) }, { maxShards: 8 });
        // 24 min of specs: three shards at 10 min of specs each; when each shard first spends 3 min starting, four of 7 min.
        for (const s of specs) await w.stats.record({ organizationId: ORG, environmentId: ENV }, 'x', [{ spec: s, status: 'passed', durationMs: 2 * MIN }]);
        await w.stats.record({ organizationId: ORG, environmentId: ENV }, 'x', [{ spec: SHARD_START_KEY, status: 'passed', durationMs: 3 * MIN }]);
        await w.engine.run(request(), w.inputs(specs));
        expect(w.demand.requested[0]).toEqual([0, 1, 2, 3]);
    });

    it('learns the claim time of the shards and plans with it: a long claim makes more shards, so the run still meets the target', async () => {
        const specs = Array.from({ length: 12 }, (_, i) => `s${i}.cy.ts`);
        const w = world({ specs: Object.fromEntries(specs.map((s) => [s, { ms: 30_000 }])) }, { maxShards: 8 });
        for (const s of specs) await w.stats.record({ organizationId: ORG, environmentId: ENV }, 'x', [{ spec: s, status: 'passed', durationMs: MIN }]);
        await w.stats.record({ organizationId: ORG, environmentId: ENV }, 'x', [{ spec: SHARD_CLAIM_KEY, status: 'passed', durationMs: 6 * MIN }]);
        await w.engine.run(request(), w.inputs(specs));
        // 12 min of specs and 6 min of claim per shard: three shards of 4 min of specs each.
        expect(w.demand.requested[0]).toEqual([0, 1, 2]);
        const stored = await w.stats.read({ organizationId: ORG, environmentId: ENV }, [SHARD_CLAIM_KEY]);
        expect(stored[SHARD_CLAIM_KEY]).toBeDefined();
    });
});

describe('a claim that leaves the target no room', () => {
    it('gives each shard half the target of specs: another host would repeat the whole build', async () => {
        const specs = Array.from({ length: 12 }, (_, i) => `s${i}.cy.ts`);
        const w = world({ specs: Object.fromEntries(specs.map((s) => [s, { ms: 30_000 }])) }, { maxShards: 8 });
        for (const s of specs) await w.stats.record({ organizationId: ORG, environmentId: ENV }, 'x', [{ spec: s, status: 'passed', durationMs: MIN }]);
        // dev 2026-12-09: an 8 min PR build and a 2 min runner start per shard, a 10 minute target.
        await w.stats.record({ organizationId: ORG, environmentId: ENV }, 'x', [{ spec: SHARD_CLAIM_KEY, status: 'passed', durationMs: 8 * MIN }]);
        await w.stats.record({ organizationId: ORG, environmentId: ENV }, 'x', [{ spec: SHARD_START_KEY, status: 'passed', durationMs: 2 * MIN }]);
        await w.engine.run(request(), w.inputs(specs));
        // 12 min of specs at 5 min a shard: three hosts, not the eight the recipe allows.
        expect(w.demand.requested[0]).toEqual([0, 1, 2]);
    });
});

describe('a result file larger than an exec returns', () => {
    it('is read in chunks: the spec has its result, not not_run', async () => {
        const w = world({ reportPadBytes: 40_000, specs: { 'a.cy.ts': { ms: 30_000 }, 'b.cy.ts': { ms: 30_000, pr: [{ fail: 'boom' }] } } }, { maxShards: 1 });
        const out = await w.engine.run(request(), w.inputs(['a.cy.ts', 'b.cy.ts']));
        expect(statusOf(out)).toEqual({ 'a.cy.ts': 'passed', 'b.cy.ts': 'failed' });
    });
});

describe('a failed test its re-run reports without it', () => {
    const t = (title: string, status: 'passed' | 'failed', error?: string) => ({ title, status, attempts: [{ status, ms: 1, ...(error ? { error } : {}) }] });
    it('does not treat skipped, pending or ambiguous retries as clean passes', () => {
        const pass = t('cart', 'passed');
        for (const status of ['skipped', 'pending'] as const)
            expect(testRerun('cart', [{ ...pass, status }])).toMatchObject({ result: 'not_run' });
        expect(testRerun('cart', [pass, pass])).toMatchObject({ result: 'not_run' });
    });
    it('checks failed attempts even when the last native retry passes', () => {
        const pass = t('cart', 'passed');
        const tests = [{ ...pass, attempts: [...t('cart', 'failed', 'new').attempts, ...pass.attempts] }];
        expect(testRerun('cart', tests, 'known')).toEqual({ result: 'passed', quarantineMismatch: true });
        expect(testRerun('cart', tests, 'new')).toEqual({ result: 'passed' });
    });
    it('keeps conflicting native retry evidence out of quarantine', () => {
        const last = t('cart', 'failed', 'known');
        expect(testRerun('cart', [{ ...last, attempts: [
            ...t('cart', 'failed', 'new').attempts, ...last.attempts,
        ] }])).toMatchObject({ result: 'failed', quarantineMismatch: true });
    });
    it('does not transfer a missing test exception to a hook with the same error', () => {
        const hook = t('suite "before each" hook for "cart"', 'failed', 'unhandled promise rejection');
        expect(testRerun('suite cart', [hook])).toMatchObject({
            result: 'failed', errorSignature: 'unhandled promise rejection', quarantineMismatch: true,
        });
    });
    it('fails with a hook that failed in the re-run (the hook stopped the test before it ran)', () => {
        const r = missingTestRerun('suite draws the map', [t('suite "before each" hook: stub for "draws the map"', 'failed', 'unhandled promise rejection')]);
        expect(r).toMatchObject({ result: 'failed', timedOut: false });
    });
    it('passes for a first-pass hook failure the re-run does not name (a hook is reported only when it fails)', () => {
        expect(missingTestRerun('suite "after all" hook for "x"', [t('suite x', 'failed', 'boom')])).toEqual({ result: 'passed' });
    });
    it('is not_run for a test genuinely missing', () => {
        expect(missingTestRerun('suite x', [t('suite y', 'passed')])).toEqual({ result: 'not_run', missingTitle: true });
    });
});

describe('a shard whose host is ready late', () => {
    const six = ['a', 'b', 'c', 'd', 'e', 'f'].map((n) => `${n}.cy.ts`);
    const late = () => {
        const w = world({ acquireDelayMs: (r) => (r.shard === 0 ? 20 * MIN : undefined), specs: Object.fromEntries(six.map((s) => [s, { ms: MIN }])) }, { maxShards: 3 });
        return w;
    };
    const seed = async (w: ReturnType<typeof late>) => {
        for (const s of six) await w.stats.record({ organizationId: ORG, environmentId: ENV }, 'x', [{ spec: s, status: 'passed', durationMs: 4 * MIN }]);
    };

    it('has its specs run by the siblings that finished, on the PR build they hold, instead of leaving them not_run', async () => {
        const w = late();
        await seed(w);
        const started = w.clock.now();
        const out = await w.engine.run(request(), w.inputs(six));
        expect(Object.values(statusOf(out))).toEqual(Array(6).fill('passed'));
        // Not waited for: the run ends long before the late host would have been ready.
        expect(w.clock.now() - started).toBeLessThan(12 * MIN);
        const lateSpecs = (await w.runs.shards(ORG, 'sr-1')).find((s) => s.shard === 0)!.specs;
        expect(lateSpecs).toEqual([]);
        expect(out.firstPass.filter((s) => s.shard === 0)).toEqual([]);
    });

    it('runs what is left of its own specs when its host comes up while a sibling is still busy, and no spec runs twice', async () => {
        const w = world({ acquireDelayMs: (r) => (r.shard === 0 ? 3 * MIN : undefined), specs: Object.fromEntries(six.map((s) => [s, { ms: MIN }])) }, { maxShards: 3 });
        await seed(w as never);
        const out = await w.engine.run(request(), w.inputs(six));
        expect(Object.values(statusOf(out))).toEqual(Array(6).fill('passed'));
        const ran = w.cell.starts.flatMap((s) => s.specs);
        expect([...ran].sort()).toEqual([...six].sort());
    });

    it('a late host that never comes (blocked) leaves its specs to the siblings, and with no sibling free they are infra for the fresh host', async () => {
        const w = world({ blocked: (r) => r.shard === 0, specs: Object.fromEntries(six.map((s) => [s, { ms: MIN }])) }, { maxShards: 3 });
        await seed(w as never);
        const out = await w.engine.run(request(), w.inputs(six));
        expect(Object.values(statusOf(out))).toEqual(Array(6).fill('passed'));
    });
});

// A worker that restarts resumes the suite at once, while the shards' cells are still reconnecting to a hub that
// restarted with it: the hub answers cell_unavailable for the host the shard holds. The suite lived on before; it ended
// errored there, with its hosts still up and its shards left running.
describe("a shard's claim while its cell reconnects to the hub", () => {
    const request = { organizationId: 'org-a', environmentId: 'env-1', runId: 'sr-1', idempotencyKey: 'suite:sr-1:0', consumer: 'suite', suiteRunId: 'sr-1', shard: 0, ref: { side: 'base', sha: 'a'.repeat(40) } } as any;
    const ready = { claimId: 'claim-1' } as any;
    const clock = () => {
        let t = 0;
        return { now: () => t, sleep: async (ms: number) => void (t += ms) };
    };

    it('asks again with the same key until the cell is back, and gets the claim', async () => {
        const c = clock();
        const keys: string[] = [];
        const answers: Array<() => Promise<any>> = [async () => { throw new CellUnavailableError('cell-1'); }, async () => { throw new CellUnavailableError('cell-1'); }, async () => ready];
        const env = { acquire: async (req: any) => (keys.push(req.idempotencyKey), answers.shift()!()) };

        expect(await acquireSuiteClaim(env, request, c, 10 * 60_000)).toBe(ready);
        expect(keys).toEqual(['suite:sr-1:0', 'suite:sr-1:0', 'suite:sr-1:0']);
    });

    it('ends with the error once the cell stays away past the deadline', async () => {
        const c = clock();
        const env = { acquire: async () => { throw new CellUnavailableError('cell-1'); } };

        await expect(acquireSuiteClaim(env, request, c, 60_000)).rejects.toBeInstanceOf(CellUnavailableError);
        expect(c.now()).toBeLessThanOrEqual(60_000);
    });
});

it.each(['unaffected', 'reached', 'unknown', 'shadow', 'no-reach', 'partial'])('records only unaffected flaky specs against the PR head (%s)', async (reach) => {
    const paths = ['cart', 'pay', 'menu', 'orders', 'home'];
    const w = world(
        {
            specs: Object.fromEntries(
                paths.map((spec) => [
                    spec,
                    spec === 'cart'
                        ? {
                              pr: [
                                  { fail: 'AssertionError: cart empty' },
                                  'pass',
                              ],
                          }
                        : {},
                ]),
            ),
        },
        { maxShards: 1 },
    );
    const observeTest = jest.fn().mockResolvedValue(undefined);
    const engine = new SuiteEngine({
        env: w.cell,
        runs: w.runs,
        stats: w.stats,
        demand: w.demand,
        clock: w.clock,
        baselines: w.baselines,
        quarantine: {
            registerSpecs: async () => {},
            observeTest,
            observeMain: async () => {}, quarantinedTests: async () => new Map(),
        },
    });
    const cmd = request({ ...(reach === 'shadow' ? { mode: 'shadow' as const } : {}), mergeSha: 'c'.repeat(40), changedFiles: reach === 'unknown' ? undefined : ['app.js'] });
    await engine.run(cmd, {
        ...w.inputs(paths, {}),
        diffReachComplete: reach !== 'partial',
        diffReachedSpecs: reach === 'no-reach' ? undefined : reach === 'reached' ? ['cart'] : [],
    });
    if (reach !== 'unaffected') {
        expect(observeTest).not.toHaveBeenCalled();
        return;
    }
    expect(observeTest).toHaveBeenCalledWith(
        expect.anything(),
        'cart',
        'cart works',
        expect.any(String),
        expect.objectContaining({ kind: 'classification', sha: cmd.prSha }),
    );
});

it.each([true, false])('applies fail fast to the actual errors in a quarantined spec (matching: %s)', async (matching) => {
    const paths = Array.from(
        { length: 12 },
        (_, i) => String(i).padStart(2, '0') + '.cy.ts',
    );
    const unstable = paths.slice(0, 4);
    const w = world(
        {
            specs: Object.fromEntries(
                paths.map((spec) => [
                    spec,
                    {
                        ms: MIN,
                        ...(unstable.includes(spec)
                            ? { pr: [{ fail: 'AssertionError: cart empty' }] }
                            : {}),
                    },
                ]),
            ),
        },
        { maxShards: 1, gate: 'strict' },
    );
    const quarantined = new Map(
        unstable.map((spec) => [
            spec,
            [
                {
                    title: spec + ' works',
                    signature: matching ? 'AssertionError: cart empty' : 'different failure',
                    version: 1,
                    reason: 'manual',
                },
            ],
        ]),
    );
    const engine = new SuiteEngine({
        env: w.cell,
        runs: w.runs,
        stats: w.stats,
        demand: w.demand,
        clock: w.clock,
        baselines: w.baselines,
        quarantine: {
            registerSpecs: async () => {},
            observeTest: async () => {},
            observeMain: async () => {}, quarantinedTests: async () => quarantined,
        },
    });
    const out = await engine.run(request(), w.inputs(paths, {}));
    const run = await w.runs.get(ORG, out.suiteRunId);
    if (!matching) {
        expect(out.firstPass.some((entry) => entry.status === 'not_run')).toBe(true);
        expect(out.state).toBe('failed');
        expect(run?.state).toBe('failed');
        expect(run?.quarantineDecisions?.flatMap((decision) => decision.suppressedTitles)).toEqual([]);
        return;
    }
    expect(out.firstPass.filter((r) => r.status === 'passed')).toHaveLength(8);
    expect(out.classification?.tests.map(t => [t.spec, t.class]).sort())
        .toEqual(unstable.map(spec => [spec, 'regression']));
    expect(out.state).toBe('failed');
    expect(run?.state).toBe('failed');
    expect(run?.quarantineDecisions).toHaveLength(4);
    expect(
        run?.quarantineDecisions?.every(
            (d) =>
                d.executed &&
                d.suppressedTitles.length === 0 &&
                d.newTitles.length === 1,
        ),
    ).toBe(true);
});

it('requires every expected title to pass on its first attempt for recovery', () => {
    const passed = {title:'cart',status:'passed' as const,attempts:[{status:'passed' as const,ms:1}]};
    const result = {spec:'pay',status:'passed' as const,durationMs:1,tests:[passed]};
    expect(cleanMainExecution(result,['cart'])).toBe(true);
    expect(cleanMainExecution(result,['cart','refund'])).toBe(false);
    expect(cleanMainExecution(result,[])).toBe(false);
    expect(cleanMainExecution({...result,tests:[{...passed,attempts:[{status:'failed',ms:1},...passed.attempts]}]},['cart'])).toBe(false);
});

describe('partial runner reports under a strict gate', () => {
    it.each(['truncated', 'missing_case', 'short_chunk'])('never passes a %s report', async (problem) => {
        const w = world({ specs: { 'a.cy.ts': { ms: MIN } }, ...(problem === 'short_chunk' ? { reportPadBytes: 40000 } : {}) }, { gate: 'strict' });
        const exec = w.cell.exec.bind(w.cell);
        w.cell.exec = async (claim, req) => {
            const out = await exec(claim, req);
            if (!('stdout' in out) || !req.stepId.includes(':read:')) return out;
            if (problem === 'short_chunk' && req.command.startsWith('wc -c')) return { ...out, stdout: String(Number(out.stdout) + 1) };
            if (!req.command.startsWith('cat --')) return out;
            if (problem === 'truncated') return { ...out, stdout: out.stdout.split('</testsuite>')[0] };
            if (problem === 'missing_case') return { ...out, stdout: out.stdout.replace('tests="1"', 'tests="2"') };
            return out;
        };
        const result = await w.engine.run(request(), w.inputs(['a.cy.ts']));
        expect(result.state).toBe('failed');
        expect(result.firstPass[0].status).not.toBe('passed');
    });
});

describe('reading the same report again while the runner is active', () => {
    it.each(['prefix', 'empty', 'complete'])('reads a late failure on the original host after the first poll (%s)', async (first) => {
        const w = world({ specs: { 'a.cy.ts': { ms: 1000, pr: [{ fail: 'assertion failed' }] }, 'b.cy.ts': { ms: MIN } } }, { maxShards: 1, gate: 'strict' });
        const exec = w.cell.exec.bind(w.cell);
        let reads = 0;
        w.cell.exec = async (claim, req) => {
            const out = await exec(claim, req);
            if (!('stdout' in out) || !req.command.startsWith('cat --') || !out.stdout.includes('file="a.cy.ts"')) return out;
            if (claim !== w.cell.starts[0].claimId) return out;
            if (++reads !== 1 || first === 'complete') return out;
            return { ...out, stdout: first === 'empty' ? '<testsuites tests="0"/>' : '<testsuite file="a.cy.ts"><testcase name="first"/>' };
        };
        const result = await w.engine.run(request(), w.inputs(['a.cy.ts', 'b.cy.ts']));
        expect(reads).toBeGreaterThanOrEqual(first === 'complete' ? 1 : 2);
        expect(statusOf(result)['a.cy.ts']).toBe('failed');
    });
});

it.each([
    ['new error', 'known error', 'failed'],
    ['known error', 'new error', 'failed'],
    ['known error', 'known error', 'passed'],
])('judges both first-pass %s and retry %s against the known error', async (first, retry, state) => {
    const paths = ['cart', 'pay', 'menu', 'orders', 'home'];
    const w = world({ specs: {
        cart: { pr: [{ fail: first }, { fail: retry }] },
        pay: {}, menu: {}, orders: {}, home: {},
    } }, { maxShards: 1, gate: 'strict', ciTests: false });
    const known = new Map([['cart', [{
        title: 'cart works', signature: 'known error', version: 1, reason: 'manual',
    }]]]);
    const engine = new SuiteEngine({
        env: w.cell, runs: w.runs, stats: w.stats, demand: w.demand, clock: w.clock, baselines: w.baselines,
        templates: { hasReady: async () => false, requestBuild: async () => {} },
        quarantine: { registerSpecs: async () => {}, observeTest: async () => {}, observeMain: async () => {}, quarantinedTests: async () => known },
    });
    const out = await engine.run(request(), w.inputs(paths, {}));
    expect(out.classification?.tests[0].class).toBe('failed_unconfirmed');
    expect(out.state).toBe(state);
});

it('diagnoses an active regression when known failures would otherwise trigger mass failure', async () => {
    const paths = ['cart', 'pay', 'menu', 'orders', 'home'];
    const w = world({ specs: {
        cart: { pr: [{ fail: 'known' }] }, pay: { pr: [{ fail: 'new' }] },
        menu: {}, orders: {}, home: {},
    } }, { maxShards: 1, ciTests: false });
    const known = new Map([['cart', [{
        title: 'cart works', signature: 'known', version: 1, reason: 'manual',
    }]]]);
    const engine = new SuiteEngine({
        env: w.cell, runs: w.runs, stats: w.stats, demand: w.demand, clock: w.clock, baselines: w.baselines,
        quarantine: { registerSpecs: async () => {}, observeTest: async () => {}, observeMain: async () => {}, quarantinedTests: async () => known },
    });
    const out = await engine.run(request(), w.inputs(paths, {}));
    expect(out.classification?.massFailure).toBe(false);
    expect(out.classification?.tests).toContainEqual(expect.objectContaining({ spec: 'pay', class: 'regression' }));
    expect(out.state).toBe('failed');
});
