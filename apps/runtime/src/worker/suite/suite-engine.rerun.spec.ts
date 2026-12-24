import type { RuntimeSuiteRequested } from '@libs/runtime/contracts/runtime-commands';

import { FakeSuiteCell, FakeSuiteDemand, InMemorySuiteBaselines, InMemorySuiteRuns, InMemorySuiteSpecStats, seedMainBaseline, SuiteClock, type FakeSuiteWorld } from './testing';
import { type SuiteConfig, SuiteEngine, type SuiteEngineDeps, type SuiteInputs } from './suite-engine';

// docs/runtime/e2e-suites.md section 9: what the engine does with the specs that failed in the first pass. The PR
// re-run stays on the shard host that holds the PR build; the main re-run goes to a template host; the classifier says
// whose fault each red test is. The seeded fixture's runner is a fake cell that gives each spec, side and attempt an
// outcome, so every row of the rules runs end to end.

const MIN = 60_000;
const ORG = 'org-a';
const ENV = 'env-shop';
const ERR = 'expected 3 got 4';
const config: SuiteConfig = { runner: 'cypress', command: 'fake-runner --specs "{specs}"', cwd: 'apps/dashboard', env: {}, resultsGlob: 'results/*.xml', shardTimeoutMs: 25 * MIN, maxShards: 1 };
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

function world(scenario: FakeSuiteWorld, over: { cfg?: Partial<SuiteConfig>; deps?: Partial<SuiteEngineDeps>; inputs?: Partial<SuiteInputs> } = {}) {
    const clock = new SuiteClock();
    const cell = new FakeSuiteCell(clock, scenario);
    const runs = new InMemorySuiteRuns(clock);
    const demand = new FakeSuiteDemand(clock);
    const engine = new SuiteEngine({ env: cell, runs, stats: new InMemorySuiteSpecStats(), demand, clock, ...over.deps });
    const specs = Object.keys(scenario.specs);
    const run = (r: Partial<RuntimeSuiteRequested> = {}) => engine.run(request(r), { config: { ...config, ...over.cfg }, specs: specs.map((path) => ({ path, sizeBytes: 100 })), ...over.inputs });
    return { cell, runs, demand, run, clock };
}
/** Specs that pass: with the one under test they keep the red share of the suite under 25% (a larger share is the environment, 9.4). */
const oks = Object.fromEntries(['o1', 'o2', 'o3', 'o4', 'o5'].map((n) => [`${n}.cy.ts`, {}]));
const classOf = (o: { classification?: { tests: Array<{ spec: string; class: string }> } }) => Object.fromEntries((o.classification?.tests ?? []).map((t) => [t.spec, t.class]));

describe('re-running what failed in the first pass', () => {
    it('a test that fails on the PR twice and passes on main is a regression, and the run is failed', async () => {
        const w = world({ specs: { ...oks, 'reg.cy.ts': { pr: [{ fail: ERR }] } } });
        const out = await w.run();
        expect(classOf(out)).toEqual({ 'reg.cy.ts': 'regression' });
        expect(out.classification?.tests[0]).toMatchObject({ blocks: true, finding: true });
        expect(out.state).toBe('failed');
    });

    it('keeps the classification on the run, so the publisher reads what each red test was after the engine is gone', async () => {
        const w = world({ specs: { ...oks, 'reg.cy.ts': { pr: [{ fail: ERR }] } } });
        const out = await w.run();
        const stored = await w.runs.get(ORG, 'sr-1');
        expect(stored?.classification).toEqual(out.classification);
        expect(stored?.classification?.tests[0]).toMatchObject({ spec: 'reg.cy.ts', class: 'regression' });
    });

    it('fails on the PR twice and on main with the same error: pre-existing, which never fails the run', async () => {
        const w = world({ specs: { ...oks, 'old.cy.ts': { pr: [{ fail: ERR }], main: [{ fail: ERR }] } } });
        const out = await w.run();
        expect(classOf(out)).toEqual({ 'old.cy.ts': 'pre_existing' });
        expect(out.state).toBe('passed');
    });

    // dev 2026-12-09: 15 specs red on main with the PR's error held a full suite 8.6 min in the PR re-run.
    it('a spec the merge base baseline shows red with the same error is pre-existing with no re-run on either side', async () => {
        const baselines = new InMemorySuiteBaselines();
        const specs = { ...oks, 'old.cy.ts': { pr: [{ fail: 'boom' }], main: [{ fail: 'boom' }] }, 'other.cy.ts': { pr: [{ fail: ERR }], main: [{ fail: 'boom' }] } };
        const w = world({ specs }, { deps: { baselines }, inputs: { mainHistory: ['a'.repeat(40)] } });
        await seedMainBaseline(baselines, { organizationId: ORG, environmentId: ENV, mainSha: 'a'.repeat(40), config, specs: Object.keys(specs), failing: ['old.cy.ts', 'other.cy.ts'] });
        const out = await w.run();
        expect(classOf(out)).toEqual({ 'old.cy.ts': 'pre_existing', 'other.cy.ts': 'pre_existing_changed' });
        const rows = await w.runs.results(ORG, 'sr-1');
        expect(rows.filter((r) => r.phase !== 'shard').map((r) => `${r.phase}:${r.spec}`).sort()).toEqual(['rerun_main:other.cy.ts', 'rerun_pr:other.cy.ts']);
        // The changed one is an unproven red: neutral, as before.
        expect(out.state).toBe('neutral');
    });

    // prod 2026-12-19: PRs based a few commits after main's last full run re-ran, on both sides, the one spec main failed with their error.
    it('a baseline of an ancestor of the merge base inside the freshness bound still saves the re-run of a spec red on main', async () => {
        const baselines = new InMemorySuiteBaselines();
        const older = 'c'.repeat(40);
        const specs = { ...oks, 'old.cy.ts': { pr: [{ fail: 'boom' }], main: [{ fail: 'boom' }] }, 'reg.cy.ts': { pr: [{ fail: ERR }] } };
        const w = world({ specs }, { deps: { baselines }, inputs: { mainHistory: ['a'.repeat(40), 'd'.repeat(40), older] } });
        await seedMainBaseline(baselines, { organizationId: ORG, environmentId: ENV, mainSha: older, config, specs: Object.keys(specs), failing: ['old.cy.ts'] });
        const out = await w.run();
        expect(classOf(out)).toEqual({ 'old.cy.ts': 'pre_existing', 'reg.cy.ts': 'regression' });
        const rows = await w.runs.results(ORG, 'sr-1');
        expect(rows.filter((r) => r.phase !== 'shard').map((r) => `${r.phase}:${r.spec}`).sort()).toEqual(['rerun_main:reg.cy.ts', 'rerun_pr:reg.cy.ts']);
        // Not the merge base's own baseline: the run does not claim it as the evidence it was judged against.
        expect((await w.runs.get(ORG, 'sr-1'))?.baselineSha).toBeUndefined();
    });

    it('a baseline past the freshness bound is history: the spec red there is re-run on both sides', async () => {
        const baselines = new InMemorySuiteBaselines();
        const history = Array.from({ length: 23 }, (_, i) => i.toString(16).padStart(2, '0').repeat(20));
        const specs = { ...oks, 'old.cy.ts': { pr: [{ fail: 'boom' }], main: [{ fail: 'boom' }] } };
        const w = world({ specs }, { deps: { baselines }, inputs: { mainHistory: history } });
        await seedMainBaseline(baselines, { organizationId: ORG, environmentId: ENV, mainSha: history[22], config, specs: Object.keys(specs), failing: ['old.cy.ts'] });
        const out = await w.run({ mergeBase: history[0], mainSha: history[0] });
        expect(classOf(out)).toEqual({ 'old.cy.ts': 'pre_existing' });
        const rows = await w.runs.results(ORG, 'sr-1');
        expect(rows.filter((r) => r.phase !== 'shard').map((r) => `${r.phase}:${r.spec}`).sort()).toEqual(['rerun_main:old.cy.ts', 'rerun_pr:old.cy.ts']);
    });

    it('fails on main with another error: pre-existing changed, flagged for a person but not blocking', async () => {
        const w = world({ specs: { ...oks, 'old.cy.ts': { pr: [{ fail: ERR }], main: [{ fail: 'the page is blank' }] } } });
        const out = await w.run();
        expect(classOf(out)).toEqual({ 'old.cy.ts': 'pre_existing_changed' });
        // Not proven to be the same failure as main: it used to end `passed`, now it is an unproven red (neutral, failed with the strict gate).
        expect(out.state).toBe('neutral');
        const strict = world({ specs: { ...oks, 'old.cy.ts': { pr: [{ fail: ERR }], main: [{ fail: 'the page is blank' }] } } }, { cfg: { gate: 'strict' } });
        expect((await strict.run()).state).toBe('failed');
    });

    it('passes on the PR re-run: flaky, whatever main said, and it does not block', async () => {
        const w = world({ specs: { ...oks, 'flaky.cy.ts': { pr: [{ fail: ERR }, 'pass'] } } });
        const out = await w.run();
        expect(classOf(out)).toEqual({ 'flaky.cy.ts': 'flaky' });
        expect(out.state).toBe('passed');
        expect(out.classification?.tests[0]).toMatchObject({ blocks: false, finding: false });
    });

    // dev 2026-12-23: the PR re-run passed and the suite waited 5 min more for a main host whose answer nobody read.
    it.each([
        ['its host is still coming', { acquireDelayMs: (r: { ref: { side: string } }) => (r.ref.side === 'base' ? 9 * MIN : undefined) }, 1_000],
        ['its command is running', {}, 9 * MIN],
    ])('does not wait for main once nothing fails again on the PR: %s', async (_, slow, mainMs) => {
        const w = world({ ...slow, specs: { ...oks, 'flaky.cy.ts': { ms: 1_000, mainMs, pr: [{ fail: ERR }, 'pass'] } } });
        const at = w.clock.now();
        const out = await w.run();
        expect(classOf(out)).toEqual({ 'flaky.cy.ts': 'flaky' });
        expect(out.state).toBe('passed');
        expect(w.clock.now() - at).toBeLessThan(5 * MIN);
        const rows = await w.runs.results(ORG, 'sr-1');
        expect(rows.filter((r) => r.phase === 'rerun_main')).toEqual([]);
        // A claim that was still booting is released when it comes.
        for (let i = 0; i < 5_000 && w.cell.released.length < w.cell.acquires.length; i++) await new Promise((r) => setImmediate(r));
        expect(w.cell.released).toHaveLength(w.cell.acquires.length);
    });

    it('re-runs on the shard host that holds the PR build, and on one template host for main, both asked as demand rows of the run', async () => {
        const w = world({ specs: { ...oks, 'reg.cy.ts': { pr: [{ fail: ERR }] } } });
        await w.run();
        const first = w.cell.starts[0].claimId;
        // Starts: the first pass, then the PR re-run in the same claim, then main's in another.
        expect(w.cell.starts.map((s) => s.specs)).toEqual([[...Object.keys(oks), 'reg.cy.ts'], ['reg.cy.ts'], ['reg.cy.ts']].map((x) => expect.arrayContaining(x)));
        const byClaim = w.cell.starts.map((s) => s.claimId);
        expect(byClaim.filter((c) => c === first)).toHaveLength(2);
        const main = w.cell.acquires.filter((a) => a.ref.side === 'base');
        expect(main).toEqual([expect.objectContaining({ consumer: 'suite', suiteRunId: 'sr-1', shard: 63, ref: { side: 'base', sha: 'a'.repeat(40) } })]);
        expect(w.cell.acquires.filter((a) => a.ref.side === 'pr')).toHaveLength(1);
        expect(w.demand.requested.some((r) => r.includes(63))).toBe(true);
        expect([...w.cell.claims.values()].every((c) => c.released)).toBe(true);
    });

    it('gives back the shard hosts with nothing to re-run before main re-runs end, instead of holding them to the end of the run', async () => {
        const w = world({ specs: { ...oks, 'reg.cy.ts': { pr: [{ fail: ERR }] } } }, { cfg: { maxShards: 3 } });
        await w.run();
        const claims = [...w.cell.claims.values()];
        const pr = claims.filter((c) => c.side === 'pr' && (c.shard ?? 0) < 60);
        const main = claims.filter((c) => c.side !== 'pr');
        expect(pr.length).toBe(3);
        expect(main.length).toBeGreaterThan(0);
        const mainEnd = Math.min(...main.map((m) => m.releasedAt!));
        // Two shards ran only passing specs: they are given back as the re-runs start, while main's re-run is still running.
        expect(pr.filter((c) => c.releasedAt! < mainEnd).length).toBeGreaterThanOrEqual(2);
        expect(pr.every((c) => c.released)).toBe(true);
    });

    it('stores the re-runs as their own phases of the run', async () => {
        const w = world({ specs: { ...oks, 'reg.cy.ts': { pr: [{ fail: ERR }] } } });
        await w.run();
        const rows = await w.runs.results(ORG, 'sr-1');
        expect(rows.map((r) => `${r.phase}:${r.spec}:${r.status}`).sort()).toEqual(['rerun_main:reg.cy.ts:passed', 'rerun_pr:reg.cy.ts:failed', ...Object.keys(oks).map((o) => `shard:${o}:passed`), 'shard:reg.cy.ts:failed'].sort());
    });

    it('a shard that lost its runner re-runs its specs once on a fresh host: they pass, so the fault was infra', async () => {
        const w = world({ specs: { 'a.cy.ts': { pr: ['crash', 'pass'] }, 'b.cy.ts': {} } });
        const out = await w.run();
        // The runner died before it reported anything, so both specs of the shard were unreported.
        expect(classOf(out)).toEqual({ 'a.cy.ts': 'infra', 'b.cy.ts': 'infra' });
        expect(out.firstPass.map((s) => s.status)).toEqual(['passed', 'passed']);
        expect(out.state).toBe('passed');
        expect(w.cell.acquires.filter((a) => a.shard === 62)).toHaveLength(1);
    });

    it('the fresh host runs beside the PR re-run, not before it: a cold host that comes late never holds the re-runs (dev 2026-12-08: 23 min)', async () => {
        const w = world({ specs: { ...oks, 'reg.cy.ts': { pr: [{ fail: ERR }] }, 'lost.cy.ts': { ms: 10 * MIN, pr: ['omit', 'pass'] } } });
        const out = await w.run();
        const at = (phase: 'shard' | 'rerun_pr', spec: string) => w.runs.recordedAt('sr-1', phase, spec) ?? NaN;
        // The fresh host's 10 min spec is still running when the PR re-run reports.
        expect(at('rerun_pr', 'reg.cy.ts')).toBeLessThan(at('shard', 'lost.cy.ts'));
        expect(classOf(out)['reg.cy.ts']).toBe('regression');
        expect(out.firstPass.find((s) => s.spec === 'lost.cy.ts')?.status).toBe('passed');
    });

    it('a fresh host that is not there by the re-runs\' cap is given up: its spec stays not_run and the run does not wait for it (dev 2026-12-09: a PR build on the fresh host held the result 12 min past both re-runs)', async () => {
        const w = world({ specs: { ...oks, 'reg.cy.ts': { pr: [{ fail: ERR }] }, 'lost.cy.ts': { pr: ['omit', 'pass'] } }, acquireDelayMs: (r) => (r.shard === 62 ? 30 * MIN : undefined) });
        const clock = w.demand['clock'] as { now(): number };
        const out = await w.run();
        const rerunAt = w.runs.recordedAt('sr-1', 'rerun_pr', 'reg.cy.ts') ?? NaN;
        expect(clock.now() - rerunAt).toBeLessThanOrEqual(13 * MIN);
        expect(classOf(out)).toMatchObject({ 'reg.cy.ts': 'regression', 'lost.cy.ts': 'unclassified' });
        expect(out.firstPass.find((s) => s.spec === 'lost.cy.ts')?.status).toBe('not_run');
        // The claim that came after the cap is released, not left running.
        expect([...w.cell.claims.values()].every((c) => c.released)).toBe(true);
    });

    it("main's host asked after a first pass that waited long in the fleet's queue still gets its own wait (dev 2026-12-08: given up before its first read, every failure stayed unconfirmed)", async () => {
        const w = world({ specs: { ...oks, 'reg.cy.ts': { pr: [{ fail: ERR }] } } });
        const t0 = w.demand['clock'].now();
        // The account was full for 59 min: the first pass starts at its end and finishes past the first pass's 60 min bound.
        w.demand.queuedUntil = t0 + 59 * MIN;
        w.demand.readyAtOf.set(63, t0 + 75 * MIN);
        const out = await w.run();
        expect(w.cell.acquires.some((a) => a.shard === 63)).toBe(true);
        expect(classOf(out)['reg.cy.ts']).toBe('regression');
    });

    it('infra again on the fresh host is unclassified, never a regression, and the run fails whatever the gate', async () => {
        const w = world({ specs: { 'a.cy.ts': { pr: ['crash'] }, 'b.cy.ts': {} } });
        const out = await w.run();
        expect(out.classification?.tests).toEqual([expect.objectContaining({ spec: 'a.cy.ts', class: 'unclassified', reason: 'infra', blocks: false }), expect.objectContaining({ spec: 'b.cy.ts', class: 'unclassified', reason: 'infra', blocks: false })]);
        expect(out.state).toBe('failed');
        expect((await world({ specs: { 'a.cy.ts': { pr: ['crash'] }, 'b.cy.ts': {} } }, { cfg: { gate: 'strict' } }).run()).state).toBe('failed');
    });

    it('specs a shard timeout left unrun are queued once on a fresh host; still unfinished they are unclassified not_run', async () => {
        const w = world({ specs: { 'a.cy.ts': { ms: MIN }, 'slow.cy.ts': { ms: 90 * MIN } } });
        const out = await w.run();
        expect(out.classification?.tests).toEqual([expect.objectContaining({ spec: 'slow.cy.ts', class: 'unclassified', reason: 'not_run' })]);
        expect(out.state).toBe('neutral');
    });

    it('more than 25% of the specs red is the environment, not the tests: nothing is re-run and nothing is a regression', async () => {
        const baselines = new InMemorySuiteBaselines();
        const w = world({ specs: { 'a.cy.ts': { pr: [{ fail: ERR }] }, 'b.cy.ts': { pr: [{ fail: ERR }] }, 'c.cy.ts': {}, 'd.cy.ts': {} } }, { deps: { baselines }, inputs: { mainHistory: ['a'.repeat(40)] } });
        // Fail fast needs a main baseline where these specs passed.
        await seedMainBaseline(baselines, { organizationId: ORG, environmentId: ENV, mainSha: 'a'.repeat(40), config, specs: ['a.cy.ts', 'b.cy.ts', 'c.cy.ts', 'd.cy.ts'] });
        const out = await w.run();
        expect(out.classification?.massFailure).toBe(true);
        // The two red specs, and c/d, which fail fast (6.1) left unrun once the first two specs were over 25% red.
        expect(classOf(out)).toEqual({ 'a.cy.ts': 'unclassified', 'b.cy.ts': 'unclassified', 'c.cy.ts': 'unclassified', 'd.cy.ts': 'unclassified' });
        expect(w.cell.starts).toHaveLength(1);
        expect(out.state).toBe('neutral');
    });

    it('with no ready template main is not waited for: failed twice on the PR, unconfirmed, and a template build is asked for', async () => {
        const requested: string[] = [];
        const w = world({ specs: { ...oks, 'reg.cy.ts': { pr: [{ fail: ERR }] } } }, { deps: { templates: { hasReady: async () => false, requestBuild: async (o, e) => void requested.push(`${o}/${e}`) } } });
        const out = await w.run();
        expect(classOf(out)).toEqual({ 'reg.cy.ts': 'failed_unconfirmed' });
        expect(w.cell.acquires.filter((a) => a.ref.side === 'base')).toEqual([]);
        expect(requested).toEqual([`${ORG}/${ENV}`]);
        expect(out.state).toBe('neutral');
    });

    it('with no main host in two attempts the PR is classified without main: unconfirmed, not a finding', async () => {
        const w = world({ specs: { ...oks, 'reg.cy.ts': { pr: [{ fail: ERR }] }, }, blocked: (r) => r.shard >= 63 });
        const out = await w.run();
        expect(classOf(out)).toEqual({ 'reg.cy.ts': 'failed_unconfirmed' });
        // Two attempts at a main host, each asked again while it waits for room (one idempotency key per attempt).
        expect(new Set(w.cell.acquires.filter((a) => a.shard === 63).map((a) => a.idempotencyKey)).size).toBe(2);
        expect(out.classification?.tests[0].finding).toBe(false);
    });

    it('a pass on main that is ahead of the merge base, for a spec the diff does not reach, is unconfirmed, not a finding', async () => {
        const w = world({ specs: { ...oks, 'reg.cy.ts': { pr: [{ fail: ERR }] } } }, { inputs: { baseDrift: 4, diffReachedSpecs: [] } });
        const out = await w.run();
        expect(classOf(out)).toEqual({ 'reg.cy.ts': 'regression_unconfirmed' });
        expect(out.classification?.tests[0].baseDrift).toBe(4);
        expect(out.state).toBe('neutral');
        const reached = world({ specs: { ...oks, 'reg.cy.ts': { pr: [{ fail: ERR }] } } }, { inputs: { baseDrift: 4, diffReachedSpecs: ['reg.cy.ts'] } });
        expect(classOf(await reached.run())).toEqual({ 'reg.cy.ts': 'regression' });
    });

    it('with the strict gate an unproven failure fails the run; by default it is neutral', async () => {
        const unproven = { ...oks, 'old.cy.ts': { pr: [{ fail: ERR }], main: [{ fail: 'the page is blank' }] } };
        expect((await world({ specs: unproven }).run()).state).toBe('neutral');
        expect((await world({ specs: unproven }, { cfg: { gate: 'strict' } }).run()).state).toBe('failed');
    });

    it('a baseline run is the first pass alone: a red spec on main is a result, never re-run or classified', async () => {
        const w = world({ specs: { ...oks, 'red.cy.ts': { main: [{ fail: ERR }] } } });
        const out = await w.run({ mode: 'baseline', prNumber: undefined, prSha: undefined, mergeBase: undefined });
        expect(out.classification).toBeUndefined();
        expect(w.cell.starts).toHaveLength(1);
        expect(w.cell.acquires.every((a) => a.ref.side === 'base')).toBe(true);
    });
});

// What a run cost in machine time, as the hosts held it: the first pass on the shard hosts, and the re-runs on the PR and main hosts.
// The usage report and the run page read it; a run that did not measure it (one stored before this) says nothing, never zero.
describe('the machine time a suite run records', () => {
    it('a green run holds hosts for its first pass only: no re-run time', async () => {
        const w = world({ specs: { 'a.cy.ts': { ms: 3 * MIN }, 'b.cy.ts': { ms: 2 * MIN } } });
        await w.run();
        const stored = await w.runs.get(ORG, 'sr-1');
        expect(stored?.firstPassMs).toBeGreaterThanOrEqual(5 * MIN);
        expect(stored?.rerunMs).toBe(0);
    });

    it('a red spec adds the time of its re-runs on the PR host and on the main host, apart from the first pass', async () => {
        const w = world({ specs: { ...oks, 'reg.cy.ts': { ms: 2 * MIN, pr: [{ fail: ERR }] } } });
        await w.run();
        const stored = await w.runs.get(ORG, 'sr-1');
        expect(stored?.firstPassMs).toBeGreaterThan(0);
        // Two re-runs of a 2 minute spec: one on the PR, one on main.
        expect(stored?.rerunMs).toBeGreaterThanOrEqual(4 * MIN);
    });

    it('a baseline records its time as a first pass', async () => {
        const w = world({ specs: { 'a.cy.ts': { ms: 3 * MIN } } });
        await w.run({ mode: 'baseline', prNumber: undefined, prSha: undefined, mergeBase: undefined });
        const stored = await w.runs.get(ORG, 'sr-1');
        expect(stored?.firstPassMs).toBeGreaterThanOrEqual(3 * MIN);
        expect(stored?.rerunMs).toBe(0);
    });
});

describe('a shard host that failed everything it ran the same way', () => {
    // 25 specs on 5 shards, dealt by size in path order: shard 0 holds 00, 05, 10, 15 and 20, and its environment failed them all alike.
    const names = Array.from({ length: 25 }, (_, i) => `${String(i).padStart(2, '0')}.cy.ts`);
    const sickOnes = names.filter((_, i) => i % 5 === 0);
    const scenario = { specs: Object.fromEntries(names.map((n) => [n, sickOnes.includes(n) ? { pr: [{ fail: 'emulator function "api" is not serving (GET /healthz)' }, 'pass' as const] } : {}])) } satisfies FakeSuiteWorld;

    it('has its specs re-run on the other shards hosts, so the host is not taken for the PR', async () => {
        const w = world(scenario, { cfg: { maxShards: 5 } });
        const out = await w.run();
        const firstHost = w.cell.starts.find((s) => s.specs.includes(sickOnes[0]))!.claimId;
        const reruns = w.cell.starts.filter((s) => s.specs.some((x) => sickOnes.includes(x))).slice(1);
        expect(reruns.length).toBeGreaterThan(0);
        expect(reruns.every((s) => s.claimId !== firstHost)).toBe(true);
        for (const s of sickOnes) expect(classOf(out)[s]).toBe('flaky');
    });
});
