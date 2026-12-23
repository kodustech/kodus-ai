import type { RuntimeSuiteRequested } from '@libs/runtime/contracts/runtime-commands';
import { errorSignature } from '@libs/runtime/suite';

import { FakeSuiteCell, FakeSuiteDemand, InMemorySuiteMainResults, InMemorySuiteRuns, InMemorySuiteSpecStats, SuiteClock, type FakeSuiteWorld } from './testing';
import { MAIN_HOST_SHARD, mainRerunGroups, reusableMainTest, type SuiteConfig, SuiteEngine } from './suite-engine';
import { SUITE_MAIN_RERUN_HOSTS } from '@libs/runtime/protocol/recipe';

// docs/runtime/e2e-suites.md 7.2, lazy baseline: main is run only for the specs a PR failed, a stored per-spec result of the
// same (environment, main sha, spec, suite digest) is reused, and main's history of a spec feeds the classifier.

const MIN = 60_000;
const ORG = 'org-a';
const ENV = 'env-shop';
const ERR = 'expected 3 got 4';
const MAIN = 'a'.repeat(40);
const config: SuiteConfig = { runner: 'cypress', command: 'fake-runner --specs "{specs}"', cwd: 'apps/dashboard', env: {}, resultsGlob: 'results/*.xml', shardTimeoutMs: 25 * MIN, maxShards: 1 };
const request = (over: Partial<RuntimeSuiteRequested> = {}): RuntimeSuiteRequested => ({
    suiteRunId: 'sr-1',
    organizationId: ORG,
    environmentId: ENV,
    repositoryId: 'repo-1',
    mode: 'ci',
    prNumber: 7,
    prSha: 'b'.repeat(40),
    mergeBase: MAIN,
    mainSha: MAIN,
    requestedAt: '2026-11-27T12:00:00.000Z',
    key: 'sr-1',
    ...over,
});
const oks = Object.fromEntries(['o1', 'o2', 'o3', 'o4', 'o5'].map((n) => [`${n}.cy.ts`, {}]));

async function run(scenario: FakeSuiteWorld, store: InMemorySuiteMainResults, over: Partial<RuntimeSuiteRequested> = {}, extraSpecs: string[] = [], cfg: SuiteConfig = config) {
    const clock = new SuiteClock();
    const cell = new FakeSuiteCell(clock, scenario);
    const runs = new InMemorySuiteRuns(clock);
    const engine = new SuiteEngine({ env: cell, runs, stats: new InMemorySuiteSpecStats(), demand: new FakeSuiteDemand(clock), clock, mainResults: store });
    const paths = [...Object.keys(scenario.specs), ...extraSpecs];
    const out = await engine.run(request(over), { config: cfg, specs: paths.map((path) => ({ path, sizeBytes: 100 })) });
    const reruns = (await runs.results(ORG, request(over).suiteRunId)).filter((r) => r.phase !== 'shard').map((r) => `${r.phase}:${r.spec}`).sort();
    return { out, cell, reruns };
}
const classOf = (o: { classification?: { tests: Array<{ spec: string; class: string }> } }) => Object.fromEntries((o.classification?.tests ?? []).map((t) => [t.spec, t.class]));
const usedMainHost = (cell: FakeSuiteCell) => cell.acquires.some((a) => a.shard === MAIN_HOST_SHARD);

describe('main re-run spread over hosts', () => {
    it('splits the failed specs over up to SUITE_MAIN_RERUN_HOSTS groups, none empty, every spec once', () => {
        const specs = Array.from({ length: 14 }, (_, i) => `s${i}.cy.ts`);
        const groups = mainRerunGroups(specs, specs.slice(0, 12).map((path) => ({ path, sizeBytes: 100 })), {});
        expect(groups).toHaveLength(SUITE_MAIN_RERUN_HOSTS);
        expect(groups.flat().sort()).toEqual([...specs].sort());
        expect(groups.every((g) => g.length > 0)).toBe(true);
        expect(mainRerunGroups(['a.cy.ts', 'b.cy.ts'], [], {})).toHaveLength(2);
    });

    // Dev 2026-12-09: twelve failed specs on one main host ran one after the other into the 12-minute re-run cap.
    it('runs main for several failed specs on hosts side by side, one shard each, and still classifies them', async () => {
        const many = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`ok${i}.cy.ts`, {}]));
        const failing = Object.fromEntries(Array.from({ length: 6 }, (_, i) => [`reg${i}.cy.ts`, { pr: [{ fail: ERR }] }]));
        const { out, cell } = await run({ specs: { ...many, ...failing } }, new InMemorySuiteMainResults());
        const mainShards = new Set(cell.acquires.filter((a) => a.shard >= MAIN_HOST_SHARD).map((a) => a.shard));
        expect(mainShards.size).toBe(SUITE_MAIN_RERUN_HOSTS);
        expect(Object.values(classOf(out))).toEqual(Array(6).fill('regression'));
    });
});

describe('main results kept per spec', () => {
    // The first PR to fail a spec pays a main host; what main said is kept for the next PR on the same commit.
    it('stores what the main re-run said of a failed spec', async () => {
        const store = new InMemorySuiteMainResults();
        const { cell } = await run({ specs: { ...oks, 'reg.cy.ts': { pr: [{ fail: ERR }] } } }, store);
        expect(usedMainHost(cell)).toBe(true);
        expect(store.records).toHaveLength(1);
        expect(store.records[0]).toMatchObject({ source: 'rerun', mainSha: MAIN, rows: [{ spec: 'reg.cy.ts', status: 'passed' }] });
    });

    // A second PR on the same main commit that fails the same spec needs no main host: the stored result answers, with the same verdict.
    it('reuses a stored main result: the next PR failing the same spec starts no main host and gets the same class', async () => {
        const store = new InMemorySuiteMainResults();
        const scenario = { specs: { ...oks, 'reg.cy.ts': { pr: [{ fail: ERR }] } } };
        const first = await run(scenario, store);
        const second = await run(scenario, store, { suiteRunId: 'sr-2', key: 'sr-2' });
        expect(classOf(first.out)).toEqual({ 'reg.cy.ts': 'regression' });
        expect(usedMainHost(second.cell)).toBe(false);
        expect(classOf(second.out)).toEqual({ 'reg.cy.ts': 'regression' });
    });

    it('reuses pending tests with a skipped attempt but never drops retry evidence', () => {
        const skipped = { status: 'skipped' as const, ms: 0 };
        const pending = { title: 'future case', status: 'pending' as const, attempts: [skipped] };
        expect(reusableMainTest(pending)).toBe(true);
        expect(reusableMainTest({ ...pending, attempts: [{ status: 'failed', ms: 1 }, skipped] })).toBe(false);
        expect(reusableMainTest({ ...pending, quarantineIneligible: true })).toBe(false);
    });

    it.each([false, undefined])('reruns main when the stored attempt evidence is ambiguous or legacy (%s)', async (reusable) => {
        const store = new InMemorySuiteMainResults();
        const scenario = { specs: { ...oks, 'reg.cy.ts': { pr: [{ fail: ERR }] } } };
        await run(scenario, store);
        const [stored] = store.records;
        const [row] = stored.rows;
        expect(row.tests[0].reusable).toBe(true);
        const seeded = new InMemorySuiteMainResults();
        await seeded.record({ ...stored, rows: [{ ...row, tests: row.tests.map(t => ({ ...t, reusable })) }] });
        const second = await run(scenario, seeded, { suiteRunId: 'sr-2', key: 'sr-2' });
        expect(usedMainHost(second.cell)).toBe(true);
        expect(classOf(second.out)).toEqual({ 'reg.cy.ts': 'regression' });
    });

    // A stored failure is reused too: a spec red on main stays pre-existing for the next PR without a host.
    it('reuses a stored failure on main as pre-existing, with no main host', async () => {
        const store = new InMemorySuiteMainResults();
        const scenario = { specs: { ...oks, 'old.cy.ts': { pr: [{ fail: ERR }], main: [{ fail: ERR }] } } };
        await run(scenario, store);
        const second = await run(scenario, store, { suiteRunId: 'sr-2', key: 'sr-2' });
        expect(usedMainHost(second.cell)).toBe(false);
        expect(classOf(second.out)).toEqual({ 'old.cy.ts': 'pre_existing' });
    });

    // prod 2026-12-21: one spec red on main held every result of the day about 5 min, on both sides, PR after PR.
    it('a PR failing the test main fails, with its error, runs it again on neither side', async () => {
        const store = new InMemorySuiteMainResults();
        const scenario = { specs: { ...oks, 'old.cy.ts': { pr: [{ fail: ERR }], main: [{ fail: ERR }] } } };
        const first = await run(scenario, store);
        expect(first.reruns).toEqual(['rerun_main:old.cy.ts', 'rerun_pr:old.cy.ts']);
        const second = await run(scenario, store, { suiteRunId: 'sr-2', key: 'sr-2', mergeBase: 'c'.repeat(40), mainBehind: 5 });
        expect(classOf(second.out)).toEqual({ 'old.cy.ts': 'pre_existing' });
        expect(second.out.state).toBe('passed');
        expect(second.reruns).toEqual([]);
    });

    it('a PR failing that spec with another error is still run again on the PR', async () => {
        const store = new InMemorySuiteMainResults();
        await run({ specs: { ...oks, 'old.cy.ts': { pr: [{ fail: ERR }], main: [{ fail: ERR }] } } }, store);
        const second = await run({ specs: { ...oks, 'old.cy.ts': { pr: [{ fail: 'the page is blank' }], main: [{ fail: ERR }] } } }, store, { suiteRunId: 'sr-2', key: 'sr-2' });
        expect(classOf(second.out)).toEqual({ 'old.cy.ts': 'pre_existing_changed' });
        expect(second.reruns).toEqual(['rerun_pr:old.cy.ts']);
    });

    it('a check that is the raw result of the tests still confirms the red on the PR', async () => {
        const store = new InMemorySuiteMainResults();
        const scenario = { specs: { ...oks, 'old.cy.ts': { pr: [{ fail: ERR }], main: [{ fail: ERR }] } } };
        await run(scenario, store);
        const second = await run(scenario, store, { suiteRunId: 'sr-2', key: 'sr-2' }, [], { ...config, ciTests: true });
        expect(second.reruns).toContain('rerun_pr:old.cy.ts');
    });

    // A silent benchmark of a day's PRs paid main's re-run on every one of them, which the same PRs in CI pay once per main commit.
    it('a benchmark keeps what main said, for the next PR to reuse', async () => {
        const store = new InMemorySuiteMainResults();
        const scenario = { specs: { ...oks, 'old.cy.ts': { pr: [{ fail: ERR }], main: [{ fail: ERR }] } } };
        const benchmark = { maxShards: 4, reuseRunner: false };
        await run(scenario, store, { manualCi: true, benchmark });
        expect(store.records).toHaveLength(1);
        const second = await run(scenario, store, { suiteRunId: 'sr-2', key: 'sr-2', manualCi: true, benchmark });
        expect(second.reruns).toEqual([]);
    });

    // A changed suite (a spec added) has another digest: the old main result is not reused and main runs the spec again.
    it('does not reuse a result of another suite digest', async () => {
        const store = new InMemorySuiteMainResults();
        const scenario = { specs: { ...oks, 'reg.cy.ts': { pr: [{ fail: ERR }] } } };
        await run(scenario, store);
        const second = await run({ specs: { ...scenario.specs, 'new.cy.ts': {} } }, store, { suiteRunId: 'sr-2', key: 'sr-2' });
        expect(usedMainHost(second.cell)).toBe(true);
    });

    // The same commit gave a pass and a fail: no single run is evidence, so main runs the spec again.
    it('does not reuse a result when the same commit gave different outcomes', async () => {
        const store = new InMemorySuiteMainResults();
        const scenario = { specs: { ...oks, 'reg.cy.ts': { pr: [{ fail: ERR }] } } };
        await run(scenario, store);
        const [stored] = store.records;
        await store.record({ ...stored, suiteRunId: 'sr-x', observedAt: new Date(stored.observedAt.getTime() + 1), rows: [{ spec: 'reg.cy.ts', status: 'failed', errorSignature: 'x', tests: [{ title: 't', status: 'failed', errorSignature: 'x' }] }] });
        const third = await run(scenario, store, { suiteRunId: 'sr-3', key: 'sr-3' });
        expect(usedMainHost(third.cell)).toBe(true);
    });

    // A PR with nothing failing never starts main: the lazy rule's whole saving.
    it('starts no main host when nothing failed on the PR', async () => {
        const store = new InMemorySuiteMainResults();
        const { cell } = await run({ specs: oks }, store);
        expect(usedMainHost(cell)).toBe(false);
        expect(store.records).toHaveLength(0);
    });
});

describe('main history feeds the classifier', () => {
    // main gave different outcomes for this spec on one commit, failing with the very error the PR hit: the PR met main's flake.
    it('classifies a PR failure that main also flakes on as flaky, not a regression', async () => {
        const store = new InMemorySuiteMainResults();
        const sig = errorSignature(ERR);
        const seed = (runId: string, status: 'passed' | 'failed', min: number) => store.record({ organizationId: ORG, environmentId: ENV, suiteRunId: runId, mainSha: 'c'.repeat(40), suiteDigest: 'old', source: 'baseline', observedAt: new Date(Date.parse('2026-11-20T00:00:00Z') + min * MIN), rows: [{ spec: 'flk.cy.ts', status, ...(status === 'failed' ? { errorSignature: sig } : {}), tests: [] }] });
        await seed('h1', 'passed', 0);
        await seed('h2', 'failed', 1);
        const { out } = await run({ specs: { ...oks, 'flk.cy.ts': { pr: [{ fail: ERR }] } } }, store);
        expect(classOf(out)).toEqual({ 'flk.cy.ts': 'flaky' });
        expect(out.classification?.tests[0]).toMatchObject({ flakyOnMain: true, blocks: false });
        expect(out.state).toBe('passed');
    });

    // The same failure with no flake in main's history is a regression as before.
    it('keeps a regression when main shows no flake', async () => {
        const { out } = await run({ specs: { ...oks, 'reg.cy.ts': { pr: [{ fail: ERR }] } } }, new InMemorySuiteMainResults());
        expect(classOf(out)).toEqual({ 'reg.cy.ts': 'regression' });
    });
});

describe('a baseline records main per spec', () => {
    // A full run on main is the one place every spec's main result is learned, for the PRs that follow.
    it('stores every spec it ran as a main observation', async () => {
        const store = new InMemorySuiteMainResults();
        const { out } = await run({ specs: { ...oks, 'old.cy.ts': { main: [{ fail: ERR }] } } }, store, { mode: 'baseline', prNumber: undefined, prSha: undefined, mergeBase: undefined });
        expect(out.state).toBe('failed');
        expect(store.records[0]).toMatchObject({ source: 'baseline', mainSha: MAIN });
        expect(store.records[0].rows.map((r) => [r.spec, r.status]).sort()).toEqual([...Object.keys(oks).map((s) => [s, 'passed']), ['old.cy.ts', 'failed']].sort());
    });
});

describe('diagnosing a quarantined failure from exact main evidence', () => {
    const spec = 'known.cy.ts';
    const title = spec + ' works';
    const signature = errorSignature(ERR);
    async function scenario(change = '') {
        const clock = new SuiteClock();
        const store = new InMemorySuiteMainResults();
        const match = { title, reusable: change !== 'ambiguous', status: 'failed' as const, errorSignature: signature };
        const record = { organizationId: ORG, environmentId: ENV, suiteRunId: 'prior-run', mainSha: MAIN, suiteDigest: 'digest', source: 'rerun' as const, observedAt: new Date(clock.now()) };
        const row = { spec, status: 'failed' as const, errorSignature: signature, tests: [match] };
        await store.record({ ...record, rows: [row] });
        if (change === 'missing') await store.record({ ...record, suiteRunId: 'other', rows: [{ ...row, tests: [{ ...match, errorSignature: undefined }] }] });
        if (change === 'extra') await store.record({ ...record, suiteRunId: 'other', rows: [{ ...row, tests: [match, { ...match, title: 'another failure' }] }] });
        if (change === 'mixed') await store.record({ ...record, suiteRunId: 'other', rows: [{ spec, status: 'passed', tests: [{ title, status: 'passed' }] }] });
        if (change === 'duplicate') await store.record({ ...record, suiteRunId: 'other', rows: [{ ...row, tests: [match, match] }] });
        const cell = new FakeSuiteCell(clock, { specs: { ...oks, [spec]: { pr: [{ fail: change === 'error' ? 'different' : ERR, junitError: change === 'runtime-error' }] } } });
        const engine = new SuiteEngine({
            env: cell, runs: new InMemorySuiteRuns(clock), stats: new InMemorySuiteSpecStats(), demand: new FakeSuiteDemand(clock), clock, mainResults: store,
            quarantine: {
                registerSpecs: async () => {},
                observeTest: async () => {},
                observeMain: async () => {}, quarantinedTests: async () =>
                    new Map([
                        [
                            spec,
                            [
                                {
                                    title:
                                        change === 'unknown'
                                            ? 'another'
                                            : title,
                                    signature:
                                        change === 'signature'
                                            ? 'another error'
                                            : signature,
                                    version: 1,
                                    reason:
                                        change === 'flaky'
                                            ? 'flaky'
                                            : 'pre_existing',
                                },
                            ],
                        ],
                    ]),
            },
        });
        const out = await engine.run(request(change === 'drift' ? { mergeBase: 'd'.repeat(40) } : {}), {
            config: { ...config, ciTests: change !== 'classified' }, specs: [...Object.keys(oks), spec].map(path => ({ path, sizeBytes: 100 })),
            suiteDigest: change === 'digest' ? 'other' : 'digest',
        });
        return { out, starts: cell.starts.filter(s => s.specs.includes(spec) && cell.claims.get(s.claimId)?.side === 'pr') };
    }

    it('always executes the first pass and reuses only a matching pre-existing failure', async () => {
        const { out, starts } = await scenario();
        expect(starts).toHaveLength(1);
        expect(out.classification?.tests[0]).toMatchObject({ class: 'pre_existing', title, prSignature: signature, mainSignature: signature });
        expect(out.state).toBe('passed');
    });
    it.each([
        'missing',
        'extra',
        'mixed',
        'duplicate',
        'drift',
        'digest',
        'unknown',
        'signature',
        'error',
        'flaky',
        'ambiguous',
        'runtime-error',
    ])('keeps the PR retry for %s', async (change) => {
        expect((await scenario(change)).starts).toHaveLength(2);
    });
    // Outside the raw-result mode a red main already shows needs no quarantine to skip its retry.
    it('runs no PR retry when the suite is classified', async () => {
        const { out, starts } = await scenario('classified');
        expect(starts).toHaveLength(1);
        expect(out.classification?.tests[0]).toMatchObject({ class: 'pre_existing', title });
    });
});
