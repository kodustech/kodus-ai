import type { RuntimeSuiteRequested } from '@libs/runtime/contracts/runtime-commands';
import { PULL_START_KEY, QUEUE_LEASE_MS, QUEUE_MAX_ATTEMPTS, queueEntries, SHARD_CLAIM_KEY, SHARD_START_KEY } from '@libs/runtime/suite';

import { FakeSuiteCell, FakeSuiteDemand, InMemorySuiteBaselines, InMemorySuiteCoverageMaps, InMemorySuiteQueue, InMemorySuiteRuns, InMemorySuiteSpecStats, seedMainBaseline, SuiteClock, type FakeAttempt, type FakeSuiteWorld } from './testing';
import { fillSpecs, type SuiteConfig, SuiteEngine } from './suite-engine';

// docs/runtime/e2e-suites.md section 6, dynamic queue: every shard pulls the next spec (or a small batch) from a per-run queue
// until it is empty, a lost shard's claims go back to the others, and the results model is the one of a fixed plan.

const MIN = 60_000;
const ORG = 'org-a';
const ENV = 'env-shop';
const config: SuiteConfig = { runner: 'cypress', command: 'fake-runner --specs "{specs}"', cwd: 'apps/dashboard', env: {}, resultsGlob: 'results/*.xml', shardTimeoutMs: 25 * MIN, maxShards: 2 };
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
    requestedAt: '2026-11-27T12:00:00.000Z',
    key: 'sr-1',
    ...over,
});
const files = (...paths: string[]) => paths.map((path) => ({ path, sizeBytes: 100 }));

function world(spec: FakeSuiteWorld, o: { queue: boolean; cfg?: Partial<SuiteConfig>; shortCypressBatches?: boolean }) {
    const clock = new SuiteClock();
    const cell = new FakeSuiteCell(clock, spec);
    const runs = new InMemorySuiteRuns(clock);
    const stats = new InMemorySuiteSpecStats();
    const demand = new FakeSuiteDemand(clock);
    const queue = new InMemorySuiteQueue();
    const maps = new InMemorySuiteCoverageMaps();
    const baselines = new InMemorySuiteBaselines();
    const engine = new SuiteEngine({ env: cell, runs, stats, demand, clock, maps, baselines, shortCypressBatches: o.shortCypressBatches ?? false, ...(o.queue ? { queue } : {}) });
    const inputs = (paths: string[], extra: Record<string, unknown> = {}) => ({ config: { ...config, ...o.cfg }, specs: files(...paths), ...extra });
    return { clock, cell, runs, stats, demand, queue, maps, engine, inputs, baselines };
}
const statusOf = (o: { firstPass: Array<{ spec: string; status: string }> }) => Object.fromEntries(o.firstPass.map((s) => [s.spec, s.status]));
const six = ['a-slow', 'b', 'c', 'd', 'e', 'f'].map((n) => `${n}.cy.ts`);
const sixWorld = { specs: Object.fromEntries(six.map((s) => [s, { ms: s.startsWith('a-slow') ? 10 * MIN : MIN }])) } satisfies FakeSuiteWorld;
const wrongStats = async (w: ReturnType<typeof world>, paths: string[]) => {
    for (const spec of paths) await w.stats.record({ organizationId: ORG, environmentId: ENV }, 'x', [{ spec, status: 'passed', durationMs: 4 * MIN }]);
};

describe('a benchmark that reuses the runner', () => {
    const paths = Array.from({ length: 32 }, (_, i) => `test-${i}.cy.ts`);
    const specs = Object.fromEntries(paths.map((s) => [s, { ms: 30_000 }]));
    const measured = async (w: ReturnType<typeof world>) => {
        const key = { organizationId: ORG, environmentId: ENV };
        for (const path of paths) await w.stats.record(key, 'x', [{ spec: path, status: 'passed', durationMs: 30_000 }]);
        await w.stats.record(key, 'x', [{ spec: SHARD_START_KEY, status: 'passed', durationMs: 30_000 }]);
        await w.stats.record(key, 'x', [{ spec: PULL_START_KEY, status: 'passed', durationMs: 10_000 }]);
    };
    const bench = (reuseRunner: boolean) => request({ manualCi: true, benchmark: { maxShards: 8, reuseRunner } });

    it("runs each host's specs in one runner call, never through the queue, and records no spec times", async () => {
        const w = world({ specs }, { queue: true, shortCypressBatches: true, cfg: { maxShards: 8 } });
        await measured(w);
        const before = new Map(w.stats.rows);
        const out = await w.engine.run(bench(true), w.inputs(paths));
        expect(w.queue.pulls).toEqual([]);
        const byClaim = Map.groupBy(w.cell.starts, (x) => x.claimId);
        expect(byClaim.size).toBeGreaterThan(1);
        for (const calls of byClaim.values()) expect(calls).toHaveLength(1);
        expect(w.cell.starts.flatMap((x) => x.specs).sort()).toEqual([...paths].sort());
        expect(out.firstPass.every((r) => r.status === 'passed')).toBe(true);
        expect(w.stats.rows).toEqual(before);
    });

    it("without it pulls from the queue as the PR's CI does", async () => {
        const w = world({ specs }, { queue: true, shortCypressBatches: true, cfg: { maxShards: 8 } });
        await measured(w);
        const out = await w.engine.run(bench(false), w.inputs(paths));
        expect(w.queue.pulls.length).toBeGreaterThan(0);
        expect(w.cell.starts.length).toBeGreaterThan(new Set(w.cell.starts.map((x) => x.claimId)).size);
        expect(out.firstPass.every((r) => r.status === 'passed')).toBe(true);
    });
});

describe('short Cypress CI batches', () => {
    const paths = Array.from({ length: 32 }, (_, i) => `test-${i}.cy.ts`);
    const specs = Object.fromEntries(paths.map((s) => [s, { ms: 30_000 }]));

    // A run's last six short specs went to the shard that asked first, which ended 85 s after the others (dev 2026-12-22).
    it('shares the last short specs instead of handing them all to one shard', async () => {
        const long = Array.from({ length: 8 }, (_, i) => `long-${i}.cy.ts`);
        const short = Array.from({ length: 8 }, (_, i) => `short-${i}.cy.ts`);
        const all = Object.fromEntries([...long.map((s) => [s, { ms: 60_000 }]), ...short.map((s) => [s, { ms: 10_000 }])]);
        const w = world({ specs: all }, { queue: true, shortCypressBatches: true, cfg: { maxShards: 8 } });
        const key = { organizationId: ORG, environmentId: ENV };
        const record = (spec: string, durationMs: number) => w.stats.record(key, 'x', [{ spec, status: 'passed', durationMs }]);
        for (const [s, v] of Object.entries(all)) await record(s, (v as { ms: number }).ms);
        await record(SHARD_START_KEY, 30_000);
        await record(PULL_START_KEY, 10_000);
        const out = await w.engine.run(request(), w.inputs([...long, ...short]));
        const tails = w.queue.pulls.filter((p) => p.specs.every((s) => s.startsWith('short')));
        expect(Math.max(...tails.map((p) => p.specs.length))).toBeLessThanOrEqual(2);
        expect(out.firstPass.every((r) => r.status === 'passed')).toBe(true);
    });
    const measured = async (w: ReturnType<typeof world>, pullMs?: number) => {
        const key = { organizationId: ORG, environmentId: ENV };
        const record = (spec: string, durationMs: number) => w.stats.record(key, 'x', [{ spec, status: 'passed', durationMs }]);
        for (const path of paths) await record(path, 30_000);
        await record(SHARD_START_KEY, 30_000);
        await record(SHARD_CLAIM_KEY, 170_000);
        if (pullMs !== undefined) await record(PULL_START_KEY, pullMs);
    };

    it.each([
        { enabled: true, runner: 'cypress', limit: 20, fair: 20, cost: 10_000, expected: 10 },
        { enabled: true, runner: 'cypress', limit: 8, fair: 20, cost: 10_000, expected: 8 },
        { enabled: true, runner: 'cypress', limit: 6, fair: 20, cost: 10_000, expected: 6 },
        { enabled: true, runner: 'cypress', limit: 20, fair: 5, cost: 10_000, expected: 5 },
        { enabled: false, runner: 'cypress', limit: 20, fair: 20, cost: 10_000, expected: 3 },
        { enabled: true, runner: 'playwright', limit: 20, fair: 20, cost: 10_000, expected: 3 },
        { enabled: true, runner: 'cypress', limit: 20, fair: 20, cost: 30_001, expected: 3 },
        { enabled: true, runner: 'cypress', limit: 20, fair: 20, cost: undefined, expected: 3 },
    ] as const)('requests $expected hosts for $runner with limit $limit, fair share $fair and startup $cost (enabled $enabled)', async ({ enabled, runner, limit, fair, cost, expected }) => {
        const w = world({ specs }, { queue: true, shortCypressBatches: enabled, cfg: { runner, maxShards: limit } });
        w.demand.fairShare = async () => fair;
        await measured(w, cost);
        const out = await w.engine.run(request(), w.inputs(paths));
        expect(w.demand.requested[0]).toHaveLength(expected);
        expect(out.firstPass.map((r) => r.spec).sort()).toEqual([...paths].sort());
    });

    it('releases idle hosts before the last batch ends, keeping a runner for recovery', async () => {
        const w = world({ specs: { ...specs, [paths[0]]: { ms: 6 * MIN } } }, { queue: true, shortCypressBatches: true, cfg: { maxShards: 8 } });
        await measured(w, 10_000);
        const out = await w.engine.run(request(), w.inputs(paths));
        const releases = [...w.cell.claims.values()].map((c) => c.releasedAt!).sort((a, b) => a - b);
        expect(releases).toHaveLength(8);
        expect(releases[5] + MIN).toBeLessThan(releases[7]);
        expect(releases[6] + MIN).toBeGreaterThan(releases[7]);
        expect(out.firstPass.map((r) => r.spec).sort()).toEqual([...paths].sort());
        expect(out.firstPass.every((r) => r.status === 'passed')).toBe(true);
    });

    it('recovers an omitted spec on the remaining runner after the others retire', async () => {
        const w = world({ specs: { ...specs, [paths[0]]: { ms: 6 * MIN, pr: ['omit', 'pass'] } } }, { queue: true, shortCypressBatches: true, cfg: { maxShards: 8 } });
        await measured(w, 10_000);
        const out = await w.engine.run(request(), w.inputs(paths));
        const attempts = w.cell.starts.filter((s) => s.specs.includes(paths[0]));
        expect(attempts).toHaveLength(2);
        expect(attempts[0].claimId).not.toBe(attempts[1].claimId);
        expect(w.cell.acquires.some((x) => x.shard === 62)).toBe(false);
        expect(out.firstPass.map((r) => r.spec).sort()).toEqual([...paths].sort());
        expect(out.firstPass.every((r) => r.status === 'passed')).toBe(true);
    });

    // A host whose CPU the provider gave to others held a 14 s spec for 410 s while its siblings sat done (dev 2026-12-23).
    it('runs a pull far past its time beside the slow host that holds it, and takes the first result of each spec', async () => {
        const w = world({ specs, slowdown: (claim) => (claim === 'claim:suite:sr-1:0' ? 20 : 1) }, { queue: true, shortCypressBatches: true, cfg: { maxShards: 8 } });
        await measured(w, 10_000);
        const out = await w.engine.run(request(), w.inputs(paths));
        expect(out.firstPass.map((r) => r.spec).sort()).toEqual([...paths].sort());
        expect(out.firstPass.every((r) => r.status === 'passed')).toBe(true);
        expect(w.cell.acquires.some((x) => x.shard === 62)).toBe(false);
        const slow = w.cell.starts.filter((x) => x.claimId === 'claim:suite:sr-1:0').flatMap((x) => x.specs);
        const taken = slow.filter((s) => w.cell.starts.some((x) => x.claimId !== 'claim:suite:sr-1:0' && x.specs.includes(s)));
        expect(slow.length).toBeGreaterThan(0);
        expect(taken.length).toBeGreaterThan(0);
        // One spec alone takes 10 min there.
        const claims = [...w.cell.claims.values()];
        expect(Math.max(...claims.map((c) => c.releasedAt!)) - Math.min(...claims.map((c) => c.acquiredAt))).toBeLessThan(8 * MIN);
    });

    // Two starved hosts at the end of one run: the kept shard alone helped them one after the other (dev 2026-12-23, suite 1bba195d).
    it('helps several slow hosts at once with the shards that ran out of specs', async () => {
        const slow = ['claim:suite:sr-1:0', 'claim:suite:sr-1:1', 'claim:suite:sr-1:2'];
        const w = world({ specs, slowdown: (claim) => (slow.includes(claim) ? 20 : 1) }, { queue: true, shortCypressBatches: true, cfg: { maxShards: 8 } });
        await measured(w, 10_000);
        const out = await w.engine.run(request(), w.inputs(paths));
        expect(out.firstPass.map((r) => r.spec).sort()).toEqual([...paths].sort());
        expect(out.firstPass.every((r) => r.status === 'passed')).toBe(true);
        const held = new Set(w.cell.starts.filter((x) => slow.includes(x.claimId)).flatMap((x) => x.specs));
        const helping = w.cell.spans.filter((x) => !slow.includes(x.claimId) && x.specs.some((s) => held.has(s)));
        expect(new Set(helping.map((x) => x.claimId)).size).toBe(3);
        // At once, not one after the other: at some moment all three ran.
        const together = Math.max(...helping.map((at) => new Set(helping.filter((x) => x.from <= at.from && at.from < x.until()).map((x) => x.claimId)).size));
        expect(together).toBe(3);
    });

    // Due after half its specs alone, a pull of one short spec was late before Cypress had launched. A shard's first pull starts it
    // cold (30 s here, `SHARD_START_KEY`), a later one warm (12 s, `PULL_START_KEY`).
    it.each([
        { pull: 'first', slowFrom: 1, startMs: 30_000 },
        { pull: 'later', slowFrom: 2, startMs: 12_000 },
    ])("lets the runner of a shard's $pull pull start before it counts as late", async ({ slowFrom, startMs }) => {
        const held = 'claim:suite:sr-1:0';
        const w = world(
            { specs, slowdown: (claim) => (claim === held && w.cell.starts.filter((x) => x.claimId === held).length >= slowFrom ? 20 : 1) },
            { queue: true, shortCypressBatches: true, cfg: { maxShards: 8 } },
        );
        await measured(w, 12_000);
        const late: Array<{ msg: string; shard: number; specs: number; ranMs: number; dueMs: number }> = [];
        (w.engine as unknown as { d: { log?: (e: (typeof late)[number]) => void } }).d.log = (e) => e.msg === 'suite.pull_overdue' && e.shard === 0 && late.push(e);
        await w.engine.run(request(), w.inputs(paths));
        expect(late.length).toBeGreaterThan(0);
        for (const e of late) {
            // Every spec is stored at 30 s.
            expect(e.dueMs).toBe(startMs + e.specs * 15_000);
            expect(e.ranMs).toBeGreaterThan(e.dueMs);
        }
    });

    // Two places for the whole suite: one a gone shard kept would leave a later slow pull with nobody beside it.
    it('gives back the place of a helper that left', async () => {
        const w = world({ specs, slowdown: (claim) => (claim === 'claim:suite:sr-1:0' ? 20 : 1) }, { queue: true, shortCypressBatches: true, cfg: { maxShards: 8 } });
        await measured(w, 10_000);
        const engine = w.engine as unknown as { tailHelper(ctx: { helpers?: Set<number> }, shard: number): boolean };
        const asked = jest.spyOn(engine, 'tailHelper');
        await w.engine.run(request(), w.inputs(paths));
        expect(asked.mock.results.some((r) => r.value === true)).toBe(true);
        expect([...asked.mock.calls[0][0].helpers!]).toEqual([]);
    });

    it('loses no time on a spec that is slow on every host: the first host to run it reports it', async () => {
        const w = world({ specs: { ...specs, [paths[0]]: { ms: 12 * MIN } } }, { queue: true, shortCypressBatches: true, cfg: { maxShards: 8 } });
        await measured(w, 10_000);
        const out = await w.engine.run(request(), w.inputs(paths));
        const starts = w.cell.starts.filter((x) => x.specs.includes(paths[0])).map((x) => x.claimId);
        expect(starts).toHaveLength(2);
        expect(starts[0]).not.toBe(starts[1]);
        expect(out.firstPass.filter((r) => r.spec === paths[0])).toHaveLength(1);
        expect(`claim:suite:sr-1:${out.firstPass.find((r) => r.spec === paths[0])!.shard}`).toBe(starts[0]);
        expect(out.firstPass.every((r) => r.status === 'passed')).toBe(true);
    });

    it('hands the only spec of a pull the runner left out to a sibling, not to a fresh host', async () => {
        const all = { ...specs, 'long.cy.ts': { ms: 3 * MIN, pr: ['omit', 'pass'] as FakeAttempt[] } };
        const w = world({ specs: all }, { queue: true, shortCypressBatches: true, cfg: { maxShards: 8 } });
        await measured(w, 10_000);
        await w.stats.record({ organizationId: ORG, environmentId: ENV }, 'x', [{ spec: 'long.cy.ts', status: 'passed', durationMs: 3 * MIN }]);
        const out = await w.engine.run(request(), w.inputs(Object.keys(all)));
        const runs = w.cell.starts.filter((x) => x.specs.includes('long.cy.ts'));
        expect(runs[0].specs).toEqual(['long.cy.ts']);
        // The sibling that took it, and an idle shard beside it: 3 min is past half the stored time.
        expect(runs).toHaveLength(3);
        expect(new Set(runs.map((x) => x.claimId)).size).toBe(3);
        expect(w.cell.acquires.some((x) => x.shard === 62)).toBe(false);
        expect(out.firstPass.every((r) => r.status === 'passed')).toBe(true);
    });

    it('limits a normal Cypress pull to the time left on its shard even when short batches are off', async () => {
        const w = world({ specs }, { queue: true, cfg: { shardTimeoutMs: 95_000 } });
        await measured(w, 15_000);
        const claim = w.queue.claimNext.bind(w.queue);
        const first: string[][] = [];
        w.queue.claimNext = async (q) => {
            const batch = await claim(q);
            if (q.shard === 0 && batch.length) first.push(batch);
            return batch;
        };
        await w.engine.run(request(), w.inputs(paths.slice(0, 16)));
        // The queue includes the spec that crosses the target. Leave room for command startup.
        expect(first[0]).toHaveLength(2);
    });

    it('leaves the next batch to a newer runner when this shard has less than one pull left', async () => {
        const w = world({ specs, acquireDelayMs: (r) => r.shard === 1 ? 120_000 : 0 }, { queue: true, shortCypressBatches: true, cfg: { shardTimeoutMs: 8 * MIN } });
        const starts: number[] = [];
        const claim = w.queue.claimNext.bind(w.queue);
        w.queue.claimNext = async (q) => {
            const batch = await claim(q);
            if (q.shard === 0 && batch.length) starts.push(q.now.getTime());
            return batch;
        };
        await measured(w, 10_000);
        const planned = paths.slice(0, 26);
        const out = await w.engine.run(request(), w.inputs(planned));
        expect(out.firstPass.filter((r) => r.status === 'passed').map((r) => r.spec).sort()).toEqual([...planned].sort());
        expect(starts.length).toBeGreaterThan(1);
        expect(Math.max(...starts) - starts[0]).toBeLessThanOrEqual(7 * MIN);
    });

    it('gives a late worker one spec, then allows it to pull a normal batch', async () => {
        const w = world({ specs, acquireDelayMs: (r) => r.shard === 1 ? 85_000 : 0 }, { queue: true, shortCypressBatches: true });
        const sizes: number[] = [];
        const claim = w.queue.claimNext.bind(w.queue);
        w.queue.claimNext = async (q) => {
            const batch = await claim(q);
            if (q.shard === 1 && batch.length) sizes.push(batch.length);
            return batch;
        };
        await measured(w, 10_000);
        const out = await w.engine.run(request(), w.inputs(paths));
        expect(sizes.slice(0, 2)).toEqual([1, 2]);
        expect(out.firstPass.map((r) => r.spec).sort()).toEqual([...paths].sort());
    });
});

describe("a shard's share of the queue", () => {
    const sixteen = Array.from({ length: 16 }, (_, i) => `s${String(i).padStart(2, '0')}.cy.ts`);
    const measured = async (w: ReturnType<typeof world>, pullStartMs?: number) => {
        for (const spec of sixteen) await w.stats.record({ organizationId: ORG, environmentId: ENV }, 'x', [{ spec, status: 'passed', durationMs: MIN }]);
        await w.stats.record({ organizationId: ORG, environmentId: ENV }, 'x', [{ spec: SHARD_START_KEY, status: 'passed', durationMs: 2 * MIN }]);
        if (pullStartMs !== undefined) await w.stats.record({ organizationId: ORG, environmentId: ENV }, 'x', [{ spec: PULL_START_KEY, status: 'passed', durationMs: pullStartMs }]);
    };
    const commandsPerClaim = (w: ReturnType<typeof world>) => [...new Set(w.cell.starts.map((s) => s.claimId))].map((c) => w.cell.starts.filter((s) => s.claimId === c).length);

    // dev 2026-12-11, suite d1dbe86a: every shard took its whole share in one pull, and the one on a slow host ran 6 minutes while
    // the others sat idle. Two pulls let a sibling take what the slow one has not started; the later pull's start is learned.
    it('is taken in two pulls while a later pull starts cheaply, and what that start costs is stored', async () => {
        const w = world({ startMs: 10_000, specs: Object.fromEntries(sixteen.map((s) => [s, { ms: MIN }])) }, { queue: true });
        await measured(w);
        const out = await w.engine.run(request(), w.inputs(sixteen));
        expect(Object.values(statusOf(out))).toEqual(Array(16).fill('passed'));
        expect(commandsPerClaim(w)).toEqual([2, 2]);
        // 10 s, seen at a poll every 5 s.
        const learned = w.stats.rows.get(`${ORG}|${ENV}|${PULL_START_KEY}`)!.p50Ms;
        expect(learned).toBeGreaterThanOrEqual(10_000);
        expect(learned).toBeLessThanOrEqual(15_000);
    });

    it('is taken in one pull once a later pull is known to start slowly', async () => {
        const w = world({ startMs: 10_000, specs: Object.fromEntries(sixteen.map((s) => [s, { ms: MIN }])) }, { queue: true });
        await measured(w, 3 * MIN);
        await w.engine.run(request(), w.inputs(sixteen));
        expect(commandsPerClaim(w)).toEqual([1, 1]);
    });
});

describe('the dynamic spec queue in the first pass', () => {
    it.each([false, true])('retires idle baseline hosts but keeps a reserve for abandoned work (omit=%s)', async (omit) => {
        const specs = Object.fromEntries(six.map((path, i) => [path, {
            ...sixWorld.specs[path],
            covers: [`src/${path}`],
            ...(i === 0 && omit ? { main: ['omit', 'pass'] as FakeAttempt[] } : {}),
        }]));
        const w = world({ specs, acquireDelayMs: (r) => r.shard === 2 ? MIN : 0 }, { queue: true, cfg: { maxShards: 3 } });
        await wrongStats(w, six);
        const endShard = jest.fn(async (_shard: number) => undefined);
        Object.assign(w.demand, { endShard });
        const out = await w.engine.run(request({ mode: 'baseline', prNumber: undefined, prSha: undefined, mergeBase: undefined }), w.inputs(six, { coverage: true }));
        const releases = [...w.cell.claims.values()].map(c => c.releasedAt!).sort((a, b) => a - b);
        expect(releases).toHaveLength(3);
        expect(releases[0] + MIN).toBeLessThan(releases[2]);
        if (!omit) expect(releases[1] + MIN).toBeGreaterThan(releases[2]);
        expect(endShard).toHaveBeenCalledTimes(3);
        expect(out.firstPass.map(s => s.spec).sort()).toEqual([...six].sort());
        expect(out.firstPass.every(s => s.status === 'passed')).toBe(true);
        expect(Object.keys((await w.maps.newest(ORG, ENV))!.specs).sort()).toEqual([...six].sort());
        const attempts = w.cell.starts.filter((s) => s.specs.includes(six[0]));
        expect(attempts).toHaveLength(omit ? 2 : 1);
        if (omit) {
            expect(attempts[1].claimId).not.toBe(attempts[0].claimId);
            expect(w.cell.claims.get(attempts[1].claimId)?.shard).toBe(2);
        }
    });

    // A spec whose stored time is wrong (it takes 10 minutes, the stats say 4) makes its shard the tail with a fixed plan; with the queue the other shard takes the rest meanwhile.
    it('does not let a slow shard become the tail: the other shard drains the queue while it runs the slow spec', async () => {
        const fixed = world(sixWorld, { queue: false });
        await wrongStats(fixed, six);
        const t0 = fixed.clock.now();
        await fixed.engine.run(request(), fixed.inputs(six));
        const fixedMs = fixed.clock.now() - t0;

        const dynamic = world(sixWorld, { queue: true });
        await wrongStats(dynamic, six);
        const t1 = dynamic.clock.now();
        const out = await dynamic.engine.run(request(), dynamic.inputs(six));
        const dynamicMs = dynamic.clock.now() - t1;

        expect(Object.values(statusOf(out))).toEqual(Array(6).fill('passed'));
        expect(dynamicMs).toBeLessThan(fixedMs);
        // The shard that took the slow spec took nothing else while it ran.
        const slowShard = dynamic.cell.starts.find((s) => s.specs.includes('a-slow.cy.ts'))!;
        expect(slowShard.specs).toEqual(['a-slow.cy.ts']);
        expect(dynamic.cell.starts.filter((s) => s.claimId === slowShard.claimId)).toHaveLength(1);
    });

    // The queue hands each spec out once; only an idle shard at the end may run one a second time, and it is still reported once.
    it('hands every spec out exactly once across the shards', async () => {
        const w = world(sixWorld, { queue: true, cfg: { maxShards: 3 } });
        for (const spec of six) await w.stats.record({ organizationId: ORG, environmentId: ENV }, 'x', [{ spec, status: 'passed', durationMs: sixWorld.specs[spec].ms }]);
        const out = await w.engine.run(request(), w.inputs(six));
        expect(w.queue.pulls.flatMap((p) => p.specs).sort()).toEqual([...six].sort());
        expect(out.firstPass.map((r) => r.spec).sort()).toEqual([...six].sort());
    });

    // The run's record says who ran what: the stored plan lists the specs each shard pulled, not the estimate it started from.
    it('rewrites the stored plan to the specs each shard pulled and stores one result per spec', async () => {
        const w = world(sixWorld, { queue: true });
        await wrongStats(w, six);
        const out = await w.engine.run(request(), w.inputs(six));
        const plan = await w.runs.shards(ORG, 'sr-1');
        expect(plan.flatMap((s) => s.specs).sort()).toEqual([...six].sort());
        expect(out.firstPass.map((s) => s.shard).sort()).toEqual(six.map((s) => plan.find((p) => p.specs.includes(s))!.shard).sort());
        expect((await w.runs.results(ORG, 'sr-1')).filter((r) => r.phase === 'shard')).toHaveLength(6);
    });

    // Short specs ride in one command (one runner start for all of them); a spec as long as the batch target goes alone.
    it('hands short specs to a shard together and a long spec alone', async () => {
        const w = world({ specs: Object.fromEntries(['p', 'q', 'r', 's'].map((n) => [`${n}.cy.ts`, { ms: 10_000 }])) }, { queue: true, cfg: { maxShards: 1 } });
        for (const n of ['p', 'q', 'r', 's']) await w.stats.record({ organizationId: ORG, environmentId: ENV }, 'x', [{ spec: `${n}.cy.ts`, status: 'passed', durationMs: 10_000 }]);
        await w.engine.run(request(), w.inputs(['p', 'q', 'r', 's'].map((n) => `${n}.cy.ts`)));
        // 4 x 10 s: six of them would fill the minute, so the four ride together.
        expect(w.cell.starts).toHaveLength(1);
        expect(w.cell.starts[0].specs).toHaveLength(4);
    });

    // A host that is lost mid-run gives its specs back: the other shard runs them, and nothing is reported infra or sent to a fresh host.
    it('gives the unfinished specs of a shard that lost its host to the other shard', async () => {
        const w = world({ specs: Object.fromEntries(six.map((s) => [s, { ms: MIN }])) }, { queue: true });
        await wrongStats(w, six);
        w.cell.loseHostOf('claim:suite:sr-1:0');
        const out = await w.engine.run(request(), w.inputs(six));
        expect(Object.values(statusOf(out))).toEqual(Array(6).fill('passed'));
        expect(out.state).toBe('passed');
        expect(w.cell.acquires.some((a) => a.shard === 62)).toBe(false);
        expect(out.firstPass.every((s) => s.shard === 1)).toBe(true);
    });

    // A shard that died while holding a claim (no word, no release) has its spec re-queued after the lease and run by a living shard, not before.
    it('re-queues the claim of a shard that went silent after the lease timeout and runs it elsewhere', async () => {
        const w = world({ specs: Object.fromEntries(['a', 'b', 'c'].map((n) => [`${n}.cy.ts`, { ms: MIN }])) }, { queue: true });
        const paths = ['a', 'b', 'c'].map((n) => `${n}.cy.ts`);
        await wrongStats(w, paths);
        // An earlier attempt of this step (shard 9) claimed b and died with it.
        await w.queue.seed(ORG, 'sr-1', queueEntries({ specs: files(...paths), stats: { 'a.cy.ts': { p50Ms: MIN }, 'b.cy.ts': { p50Ms: MIN }, 'c.cy.ts': { p50Ms: MIN } } }));
        await w.queue.claimNext({ organizationId: ORG, suiteRunId: 'sr-1', shard: 9, now: new Date(w.clock.now()), maxSpecs: 1 });
        const claimedAt = w.clock.now();
        const out = await w.engine.run(request(), w.inputs(paths));
        expect(Object.values(statusOf(out))).toEqual(Array(3).fill('passed'));
        // The ghost's spec could only be taken once its lease was over.
        expect(w.clock.now() - claimedAt).toBeGreaterThanOrEqual(QUEUE_LEASE_MS);
    });

    // A shard whose claim is slow to come is not waited for once the queue is empty: it takes nothing and the run ends without it.
    it('does not wait for a shard whose host is ready after the queue was drained', async () => {
        const w = world({ acquireDelayMs: (r) => (r.shard === 1 ? 30 * MIN : undefined), specs: Object.fromEntries(six.map((s) => [s, { ms: MIN }])) }, { queue: true });
        await wrongStats(w, six);
        // What the drained shard's row says when the run starts closing its shards: the stuck detector reads the rows meanwhile.
        let drainedRowAtClose: string | undefined;
        const closeShards = w.runs.closeShards.bind(w.runs);
        w.runs.closeShards = async (org, suiteRunId, at) => {
            drainedRowAtClose ??= (await w.runs.shards(org, suiteRunId)).find((r) => r.shard === 1)?.state;
            return closeShards(org, suiteRunId, at);
        };
        const t0 = w.clock.now();
        const out = await w.engine.run(request(), w.inputs(six));
        expect(Object.values(statusOf(out))).toEqual(Array(6).fill('passed'));
        expect(w.clock.now() - t0).toBeLessThan(15 * MIN);
        expect(out.firstPass.every((s) => s.shard === 0)).toBe(true);
        // Done when drained, not left planned until the run ends: a planned row reads as a shard still waiting (stuck).
        expect(drainedRowAtClose).toBe('finished');
    });

    // A replayed step (the worker restarted mid-pass) numbers its pulls from 0 again but pulls other specs: the cell refuses a step id
    // it saw with another command, so a key that is only the pull's number ended every shard at its first pull (dev 2026-12-08).
    it('runs the queue on the shards when an earlier attempt of the step used the same pull numbers for other specs', async () => {
        const w = world(sixWorld, { queue: true });
        await wrongStats(w, six);
        for (const shard of [0, 1]) for (const n of [0, 1, 2]) w.cell.stepCommands.set(`sr-1-${shard}-q${n}:start`, 'an earlier attempt of the step');
        const out = await w.engine.run(request(), w.inputs(six));
        expect(Object.values(statusOf(out))).toEqual(Array(6).fill('passed'));
        expect(w.cell.stepConflicts).toEqual([]);
        expect(w.cell.acquires.some((a) => a.shard === 62)).toBe(false);
    });

    // A shard that reaches its own cap mid-batch hands back what it did not finish: a sibling that came later (its cap is later) runs it,
    // instead of the specs ending not_run and all going to one fresh host with a cap of its own.
    it('hands the specs a shard did not finish at its own cap back to a sibling with time left', async () => {
        const slow = ['s1', 's2', 's3', 's4'].map((n) => `${n}.cy.ts`);
        const fast = Array.from({ length: 20 }, (_, i) => `f${i}.cy.ts`);
        const w = world({ acquireDelayMs: (r) => (r.shard === 1 ? 4 * MIN : undefined), specs: { ...Object.fromEntries(slow.map((s) => [s, { ms: 3 * MIN }])), ...Object.fromEntries(fast.map((s) => [s, { ms: 10_000 }])) } }, { queue: true, cfg: { shardTimeoutMs: 10 * MIN } });
        await w.stats.record({ organizationId: ORG, environmentId: ENV }, 'x', [...slow.map((spec) => ({ spec, status: 'passed' as const, durationMs: 45_000 })), ...fast.map((spec) => ({ spec, status: 'passed' as const, durationMs: 30_000 }))]);
        const out = await w.engine.run(request(), w.inputs([...slow, ...fast]));
        expect(Object.values(statusOf(out))).toEqual(Array(24).fill('passed'));
        // Shard 0 took the four slow specs at once and its cap ended the fourth; shard 1 ran it in the first pass.
        expect(out.firstPass.find((x) => x.spec === 's4.cy.ts')?.shard).toBe(1);
        expect(w.cell.acquires.some((a) => a.shard === 62)).toBe(false);
    });

    // A host the provider makes after the 10-minute wait still joins: it pulls what is left instead of being destroyed on arrival
    // while the shards that came run the whole suite (dev 2026-12-08: 4 of 6 hosts came 11 to 15 minutes late).
    describe('a shard whose host comes after the host wait', () => {
        const twelve = Array.from({ length: 12 }, (_, i) => `s${i}.cy.ts`);
        const lateWorld = async () => {
            const w = world({ specs: Object.fromEntries(twelve.map((s) => [s, { ms: 3 * MIN }])) }, { queue: true, cfg: { maxShards: 3 } });
            await w.stats.record({ organizationId: ORG, environmentId: ENV }, 'x', twelve.map((spec) => ({ spec, status: 'passed' as const, durationMs: 3 * MIN })));
            return w;
        };

        it('joins and pulls from the queue while specs are left', async () => {
            const w = await lateWorld();
            w.demand.readyAtOf.set(2, w.clock.now() + 12 * MIN);
            const out = await w.engine.run(request(), w.inputs(twelve));
            expect(Object.values(statusOf(out))).toEqual(Array(12).fill('passed'));
            expect(out.firstPass.some((x) => x.shard === 2)).toBe(true);
            expect(w.cell.acquires.some((a) => a.shard === 62)).toBe(false);
        });

        // The shards whose host came do not wait for the last one: two suites asked 20 hosts each of an account that holds 25, and
        // the first held 19 hosts idle for 8 minutes waiting for its 20th (dev 2026-12-09, suite 45daffa0).
        it('lets the shards whose host is up start before the late one comes', async () => {
            const w = await lateWorld();
            const t0 = w.clock.now();
            w.demand.readyAtOf.set(2, t0 + 5 * MIN);
            const firstAcquireAt: number[] = [];
            const acquire = w.cell.acquire.bind(w.cell);
            w.cell.acquire = async (req) => {
                firstAcquireAt.push(w.clock.now());
                return acquire(req);
            };
            const out = await w.engine.run(request(), w.inputs(twelve));
            expect(Object.values(statusOf(out))).toEqual(Array(12).fill('passed'));
            expect(Math.min(...firstAcquireAt) - t0).toBeLessThan(MIN);
            expect(out.firstPass.some((x) => x.shard === 2)).toBe(true);
        });

        it('is not waited for once nothing is left to hand out', async () => {
            const w = await lateWorld();
            w.demand.readyAtOf.set(2, w.clock.now() + 60 * MIN);
            const t0 = w.clock.now();
            const out = await w.engine.run(request(), w.inputs(twelve));
            expect(Object.values(statusOf(out))).toEqual(Array(12).fill('passed'));
            expect(w.cell.acquires.some((a) => a.shard === 2)).toBe(false);
            expect(w.clock.now() - t0).toBeLessThan(40 * MIN);
        });
    });

    // With no shard's claim granted nothing can run the queue: every spec is infra and goes to the fresh host, as with a fixed plan.
    it('sends every spec to the fresh host when no shard got its claim', async () => {
        const w = world({ blocked: (r) => r.shard !== undefined && r.shard < 62, specs: Object.fromEntries(six.map((s) => [s, { ms: MIN }])) }, { queue: true });
        await wrongStats(w, six);
        const out = await w.engine.run(request(), w.inputs(six));
        expect(out.firstPass).toHaveLength(6);
        expect(out.firstPass.every((s) => s.shard === 62 && s.status === 'passed')).toBe(true);
    });

    // A run no shard could start (the PR image never came) leaves the whole queue unclaimed. The record of who owned what must still
    // follow the balance across the shards that were asked, not name shard 0 for every spec.
    describe('when no shard pulled anything', () => {
        const names = Array.from({ length: 74 }, (_, i) => `spec-${String(i).padStart(2, '0')}.cy.ts`);
        const shardRows = async (w: ReturnType<typeof world>) => (await w.runs.results(ORG, 'sr-1')).filter((r) => r.phase === 'shard');

        it('spreads 74 specs with no history over 3 shards within one spec of each other', async () => {
            const w = world({ prImageUnavailable: () => 'push_failed', specs: Object.fromEntries(names.map((n) => [n, { ms: MIN }])) }, { queue: true, cfg: { maxShards: 3 } });
            const out = await w.engine.run(request(), w.inputs(names, { deadlineAt: w.clock.now() + 45 * MIN }));
            expect(out.firstPass.every((s) => s.status === 'not_run')).toBe(true);
            const rows = await shardRows(w);
            const counts = [0, 1, 2].map((shard) => rows.filter((r) => r.shard === shard).length);
            expect(counts.reduce((a, b) => a + b, 0)).toBe(74);
            expect(Math.max(...counts) - Math.min(...counts)).toBeLessThanOrEqual(1);
        });

        it('balances the shards total time by the known durations', async () => {
            const w = world({ prImageUnavailable: () => 'push_failed', specs: Object.fromEntries(names.map((n) => [n, { ms: MIN }])) }, { queue: true, cfg: { maxShards: 3 } });
            const known = names.slice(0, 12);
            const ms = (spec: string) => (known.indexOf(spec) < 0 ? 0 : known.indexOf(spec) < 3 ? 9 * MIN : MIN);
            for (const spec of known) await w.stats.record({ organizationId: ORG, environmentId: ENV }, 'x', [{ spec, status: 'passed', durationMs: ms(spec) }]);
            await w.engine.run(request(), w.inputs(names, { deadlineAt: w.clock.now() + 45 * MIN }));
            const rows = await shardRows(w);
            // The three long specs sit on three different shards.
            for (const shard of [0, 1, 2]) expect(rows.filter((r) => r.shard === shard && known.indexOf(r.spec) >= 0 && known.indexOf(r.spec) < 3)).toHaveLength(1);
        });
    });

    // A shard stopped by fail fast pulls nothing more: what is still in the queue is not_run, like the rest of a fixed plan.
    it('leaves what is still queued as not_run when fail fast stops the pass', async () => {
        const names = Array.from({ length: 10 }, (_, i) => `s${i}.cy.ts`);
        const w = world({ specs: Object.fromEntries(names.map((n, i) => [n, i < 3 ? { pr: [{ fail: 'boom' }], ms: MIN } : { ms: MIN }])) }, { queue: true, cfg: { maxShards: 1 } });
        // Fail fast needs a main baseline where these specs passed.
        await seedMainBaseline(w.baselines, { organizationId: ORG, environmentId: ENV, mainSha: 'a'.repeat(40), config: { ...config, maxShards: 1 } as SuiteConfig, specs: names });
        const out = await w.engine.run(request(), w.inputs(names, { mainHistory: ['a'.repeat(40)] }));
        expect(Object.values(statusOf(out)).filter((s) => s === 'not_run').length).toBeGreaterThanOrEqual(4);
        expect(out.classification?.massFailure).toBe(true);
    });

    // The stored results of specs an earlier attempt finished are read back: a replayed step judges the whole suite, not what was left.
    it('reads back the results an earlier attempt of the step stored for specs it finished', async () => {
        const w = world({ specs: { 'a.cy.ts': { ms: MIN }, 'b.cy.ts': { ms: MIN } } }, { queue: true, cfg: { maxShards: 1 } });
        const paths = ['a.cy.ts', 'b.cy.ts'];
        await w.runs.create({ suiteRunId: 'sr-1', organizationId: ORG, environmentId: ENV, repositoryId: 'repo-1', mode: 'ci', mainSha: 'a'.repeat(40), requestedAt: new Date('2026-11-27T12:00:00Z') });
        await w.queue.seed(ORG, 'sr-1', queueEntries({ specs: files(...paths), stats: {} }));
        await w.queue.claimNext({ organizationId: ORG, suiteRunId: 'sr-1', shard: 0, now: new Date(w.clock.now()), maxSpecs: 1 });
        await w.queue.complete(ORG, 'sr-1', ['a.cy.ts'], new Date(w.clock.now()));
        await w.runs.recordResults(ORG, 'sr-1', { phase: 'shard', shard: 0 }, [{ spec: 'a.cy.ts', status: 'passed', durationMs: 5_000, tests: [{ title: 'a works', status: 'passed', attempts: [{ status: 'passed', ms: 5_000 }] }] }]);
        const out = await w.engine.run(request(), w.inputs(paths));
        expect(statusOf(out)).toEqual({ 'a.cy.ts': 'passed', 'b.cy.ts': 'passed' });
        expect(w.cell.starts.flatMap((s) => s.specs)).toEqual(['b.cy.ts']);
    });

    // A baseline that collects coverage runs one spec per command and never two at once against a service, queue or not.
    it('keeps a baseline with coverage to one spec per command, one at a time on a claim', async () => {
        const paths = ['a.cy.ts', 'b.cy.ts', 'c.cy.ts'];
        const w = world({ specs: Object.fromEntries(paths.map((p) => [p, { ms: 30_000, covers: [`src/${p}`] }])) }, { queue: true, cfg: { maxShards: 1 } });
        const out = await w.engine.run(request({ mode: 'baseline', prNumber: undefined, prSha: undefined, mergeBase: undefined }), w.inputs(paths, { coverage: true }));
        expect(Object.values(statusOf(out))).toEqual(Array(3).fill('passed'));
        expect(w.cell.starts.every((s) => s.specs.length === 1)).toBe(true);
        expect(w.cell.maxConcurrentOnClaim).toBe(1);
        expect(Object.keys((await w.maps.newest(ORG, ENV))!.specs).sort()).toEqual(paths);
    });

    // A spec that hangs holds its shard up to the shard's cap (25 min): the recipe's spec cap stops the pull, the hung spec is
    // not_run (and not given a fresh host's window), and what the runner had not started goes back to the queue and runs.
    describe('with the recipe spec cap (timeout.spec)', () => {
        const names = ['a-hang.cy.ts', 'b.cy.ts', 'c.cy.ts'];
        const specs = { 'a-hang.cy.ts': { ms: 20 * MIN }, 'b.cy.ts': { ms: 10_000 }, 'c.cy.ts': { ms: 10_000 } };
        const withStats = async (w: ReturnType<typeof world>) => {
            await w.stats.record({ organizationId: ORG, environmentId: ENV }, 'x', [{ spec: 'a-hang.cy.ts', status: 'passed', durationMs: 30_000 }, { spec: 'b.cy.ts', status: 'passed', durationMs: 10_000 }, { spec: 'c.cy.ts', status: 'passed', durationMs: 10_000 }]);
        };

        it('stops the hung spec at the cap and still runs the specs that rode with it', async () => {
            const w = world({ specs }, { queue: true, cfg: { maxShards: 1, specTimeoutMs: 2 * MIN } });
            await withStats(w);
            const t0 = w.clock.now();
            const out = await w.engine.run(request(), w.inputs(names));
            expect(statusOf(out)).toEqual({ 'a-hang.cy.ts': 'not_run', 'b.cy.ts': 'passed', 'c.cy.ts': 'passed' });
            // 3 specs x 2 min for the pull, then the other two take 20 s: far from the hung spec's 20 minutes.
            expect(w.clock.now() - t0).toBeLessThan(10 * MIN);
            // The hung spec ran once: no fresh host started it again.
            expect(w.cell.starts.filter((s) => s.specs.includes('a-hang.cy.ts'))).toHaveLength(1);
            expect(w.cell.acquires.some((a) => a.shard === 62)).toBe(false);
            // Not a platform fault and not a failure: the spec is not_run with its own cause.
            expect(out.classification?.tests.map((t) => t.causeCode)).toEqual(['spec_timeout']);
        });

        // The kill is TERM, then KILL, then a look: a runner still alive after it must not get a second runner beside it.
        it('stops pulling on a claim whose runner survived the kill', async () => {
            const w = world({ specs, survivesKill: true }, { queue: true, cfg: { maxShards: 1, specTimeoutMs: 2 * MIN } });
            await withStats(w);
            const out = await w.engine.run(request(), w.inputs(names));
            expect(w.cell.starts.filter((s) => s.claimId === 'claim:suite:sr-1:0')).toHaveLength(1);
            // What it left went to the fresh host, not to a second runner on the claim that still holds the first.
            expect(out.firstPass.find((x) => x.spec === 'b.cy.ts')?.shard).toBe(62);
        });

        // A runner that exits on its own and leaves a spec out is not a spec that hung, however long the gate made the pull wait.
        it('does not call a spec stuck when the command ended on its own after a long wait', async () => {
            const w = world({ specs: { ...specs, 'a-hang.cy.ts': { ms: 10_000, pr: ['omit', 'pass'] } }, forwardDown: (_c, age) => (age < 60_000 ? ['firebase:5001'] : []) }, { queue: true, cfg: { maxShards: 1, specTimeoutMs: 20_000 } });
            await withStats(w);
            const out = await w.engine.run(request(), w.inputs(names));
            // It went back to the queue (a stuck spec would not have) and the shard ran it again: it passed, with no fresh host.
            expect(statusOf(out)['a-hang.cy.ts']).toBe('passed');
            expect(w.cell.acquires.some((a) => a.shard === 62)).toBe(false);
        });

        it('sends the unstarted tail to a fresh host after the runner crashes twice mid-pull', async () => {
            const w = world({ specs: { 'a-hang.cy.ts': { ms: 5_000 }, 'b.cy.ts': { pr: ['crash', 'crash', 'pass'] }, 'c.cy.ts': {} } }, { queue: true, cfg: { maxShards: 1 } });
            await withStats(w);
            const out = await w.engine.run(request(), w.inputs(names));
            expect(w.cell.starts.map((s) => s.specs)).toEqual([names, names.slice(1), names.slice(1)]);
            expect(out.firstPass.map(({ spec, shard, status }) => [spec, shard, status])).toEqual([[names[0], 0, 'passed'], [names[1], 62, 'passed'], [names[2], 62, 'passed']]);
        });

        // A spec a finished command leaves out on a host that reported the others is not worth a boot and a build: a living shard
        // runs it again, and only one that is left out on every attempt goes to the fresh host.
        it('runs a spec the runner left out again on a living shard, and sends it to the fresh host only past its attempts', async () => {
            const once = world({ specs: { ...specs, 'a-hang.cy.ts': { ms: 10_000, pr: ['omit', 'pass'] } } }, { queue: true, cfg: { maxShards: 1 } });
            await withStats(once);
            const a = await once.engine.run(request(), once.inputs(names));
            expect(statusOf(a)['a-hang.cy.ts']).toBe('passed');
            expect(a.firstPass.find((x) => x.spec === 'a-hang.cy.ts')?.shard).toBe(0);
            expect(once.cell.acquires.some((x) => x.shard === 62)).toBe(false);

            const always = world({ specs: { ...specs, 'a-hang.cy.ts': { ms: 10_000, pr: [...Array(QUEUE_MAX_ATTEMPTS).fill('omit'), 'pass'] } } }, { queue: true, cfg: { maxShards: 1 } });
            await withStats(always);
            const b = await always.engine.run(request(), always.inputs(names));
            expect(always.cell.starts.filter((x) => x.claimId === 'claim:suite:sr-1:0' && x.specs.includes('a-hang.cy.ts'))).toHaveLength(QUEUE_MAX_ATTEMPTS);
            expect(b.firstPass.find((x) => x.spec === 'a-hang.cy.ts')?.shard).toBe(62);
        });

        it('gives the specs a runner left out to a sibling that is still pulling, and stops the shard that dropped them', async () => {
            const many: Record<string, { ms: number; pr?: FakeAttempt[] }> = { 'a-hang.cy.ts': { ms: 30_000, pr: ['omit', 'pass'] } };
            for (let i = 0; i < 19; i++) many[`s${String(i).padStart(2, '0')}.cy.ts`] = { ms: 30_000 };
            const w = world({ specs: many }, { queue: true, cfg: { maxShards: 2 } });
            await w.stats.record({ organizationId: ORG, environmentId: ENV }, 'x', Object.keys(many).map((spec) => ({ spec, status: 'passed' as const, durationMs: MIN })));
            const out = await w.engine.run(request(), w.inputs(Object.keys(many)));
            expect(Object.values(statusOf(out))).toEqual(Array(20).fill('passed'));
            const runs = w.cell.starts.filter((x) => x.specs.includes('a-hang.cy.ts')).map((x) => x.claimId);
            expect(runs).toHaveLength(2);
            expect(runs[1]).not.toBe(runs[0]);
            expect(w.cell.acquires.some((x) => x.shard === 62)).toBe(false);
            // The claim that dropped it started nothing after that pull.
            const dropped = w.cell.starts.findIndex((x) => x.specs.includes('a-hang.cy.ts'));
            expect(w.cell.starts.slice(dropped + 1).some((x) => x.claimId === runs[0])).toBe(false);
        });

        // Playwright runs specs in parallel: no culprit can be named, so no spec is skipped or marked; what it never reported is handed out again.
        it('gives every unreported spec back for a runner that does not take them in order', async () => {
            const w = world({ specs }, { queue: true, cfg: { runner: 'playwright', maxShards: 1, specTimeoutMs: 2 * MIN, shardTimeoutMs: 15 * MIN } });
            await w.stats.record({ organizationId: ORG, environmentId: ENV }, 'x', [{ spec: 'a-hang.cy.ts', status: 'passed', durationMs: 5_000 }, { spec: 'b.cy.ts', status: 'passed', durationMs: 30_000 }, { spec: 'c.cy.ts', status: 'passed', durationMs: 30_000 }]);
            const out = await w.engine.run(request(), w.inputs(names));
            expect(statusOf(out)['b.cy.ts']).toBe('passed');
            expect(statusOf(out)['c.cy.ts']).toBe('passed');
            // Each pull spends an attempt: it is handed out QUEUE_MAX_ATTEMPTS times and no more.
            expect(w.queue.pulls.filter((p) => p.specs.includes('a-hang.cy.ts'))).toHaveLength(QUEUE_MAX_ATTEMPTS);
            expect(out.classification?.tests.some((t) => t.causeCode === 'spec_timeout')).toBeFalsy();
        });

        it('leaves the batch to its own cap when the recipe sets none', async () => {
            const w = world({ specs }, { queue: true, cfg: { maxShards: 1 } });
            await withStats(w);
            const out = await w.engine.run(request(), w.inputs(names));
            expect(Object.values(statusOf(out))).toEqual(Array(3).fill('passed'));
        });
    });
});

describe('overlapping diagnosis with the tail of a CI queue', () => {
    const paths = Array.from({ length: 24 }, (_, i) => `case-${String(i).padStart(2, '0')}.cy.ts`);
    const red = paths[5];
    const slow = paths[0];
    async function scenario(mode: 'ci' | 'shadow', flaky: boolean, cancelRetry = false) {
        const specs: FakeSuiteWorld['specs'] = Object.fromEntries(paths.map((p) => [p, { ms: p === slow ? 8 * MIN : 12_000 }]));
        specs[red].pr = flaky ? [{ fail: 'bad' }, 'pass'] : [{ fail: 'bad' }];
        const w = world({ specs }, { queue: true, cfg: { maxShards: 5 } });
        await wrongStats(w, paths);
        const stop = new AbortController();
        const sleep = w.clock.sleep.bind(w.clock);
        if (cancelRetry) w.clock.sleep = async (ms) => {
            await sleep(ms);
            if (w.cell.starts.filter((s) => s.specs.includes(red)).length === 2) stop.abort();
        };
        const result = await w.engine.run(request({ mode }), { ...w.inputs(paths), signal: stop.signal });
        const at = (phase: 'shard' | 'rerun_pr', spec: string) => w.runs.recordedAt('sr-1', phase, spec)!;
        return { ...w, result, retry: at('rerun_pr', red), last: at('shard', slow) };
    }
    it.each([true, false])('uses an idle PR host once, before the straggler, flaky=%s', async (flaky) => {
        const w = await scenario('ci', flaky);
        expect(w.retry).toBeLessThan(w.last);
        expect(w.result.firstPass).toHaveLength(paths.length);
        expect(w.result.classification?.tests[0].class).toBe(flaky ? 'flaky' : 'regression');
        expect(w.result.state).toBe(flaky ? 'passed' : 'failed');
        expect(w.cell.starts.filter((s) => s.specs.includes(red) && w.cell.claims.get(s.claimId)?.side === 'pr')).toHaveLength(2);
        expect([...w.cell.claims.values()].every((c) => c.releasedAt !== undefined)).toBe(true);
    });
    it('counts streamed reports from an unfinished batch before giving a clean host back', async () => {
        // Four batches of six. The slow batch has already reported five green specs.
        // Only 17 greens are in finished batches, below the required 18.
        const specs: FakeSuiteWorld['specs'] = Object.fromEntries(paths.map((p, i) => [p, { ms: i === 23 ? 8 * MIN : i >= 18 ? 5_000 : 15_000 }]));
        specs[red].pr = [{ fail: 'bad' }, 'pass'];
        const w = world({ specs }, { queue: true, cfg: { maxShards: 4 } });
        await wrongStats(w, paths);
        const claim = w.queue.claimNext.bind(w.queue);
        w.queue.claimNext = (q) => claim({ ...q, targetMs: 30 * MIN, maxSpecs: 6 });
        const result = await w.engine.run(request(), w.inputs(paths));
        expect(result.classification?.tests[0].class).toBe('flaky');
        expect(w.runs.recordedAt('sr-1', 'rerun_pr', red)).toBeLessThan(w.runs.recordedAt('sr-1', 'shard', paths[23])!);
    });

    it('uses a mixed host for its own failure when the only clean host is still busy', async () => {
        const specs: FakeSuiteWorld['specs'] = Object.fromEntries(paths.map((p, i) => [p, { ms: i === 23 ? 8 * MIN : i >= 18 ? 5_000 : 15_000 }]));
        const reds = [paths[1], paths[7], paths[13]];
        for (const path of reds) specs[path].pr = [{ fail: 'bad' }, 'pass'];
        const w = world({ specs }, { queue: true, cfg: { maxShards: 4 } });
        await wrongStats(w, paths);
        const claim = w.queue.claimNext.bind(w.queue);
        w.queue.claimNext = (q) => claim({ ...q, targetMs: 30 * MIN, maxSpecs: 6 });
        const result = await w.engine.run(request(), w.inputs(paths));
        expect(result.classification?.tests.map((t) => t.class)).toEqual(['flaky', 'flaky', 'flaky']);
        const last = w.runs.recordedAt('sr-1', 'shard', paths[23])!;
        expect(reds.filter((p) => w.runs.recordedAt('sr-1', 'rerun_pr', p)! < last)).toHaveLength(2);
        for (const path of reds) {
            const starts = w.cell.starts.filter((s) => s.specs.includes(path) && w.cell.claims.get(s.claimId)?.side === 'pr');
            expect(starts).toHaveLength(2);
            expect(starts[1].claimId).toBe(starts[0].claimId);
        }
    });

    it('cancels a running retry with the first pass, releases all claims and publishes no diagnosis', async () => {
        const w = await scenario('ci', false, true);
        expect(w.result.state).toBe('cancelled');
        expect(w.result.classification).toBeUndefined();
        expect(w.result.firstPass.find((s) => s.spec === slow)?.status).toBe('not_run');
        expect([...w.cell.claims.values()].every((c) => c.released)).toBe(true);
        expect(w.demand.ended).toBe(1);
    });
    it('leaves shadow runs sequential', async () => {
        const w = await scenario('shadow', false);
        expect(w.retry).toBeGreaterThanOrEqual(w.last);
    });
});

describe('the recipe batch (suite.batch)', () => {
    const paths = Array.from({ length: 12 }, (_, i) => `spec-${String(i).padStart(2, '0')}.cy.ts`);
    const specs = Object.fromEntries(paths.map((s) => [s, { ms: 20_000 }]));
    const commandsOf = (w: ReturnType<typeof world>) => w.cell.starts.filter((s) => s.specs.length > 0);

    it('without a batch keeps the engine sizes: unmeasured specs go one per pull, as before', async () => {
        const w = world({ specs }, { queue: true, cfg: { maxShards: 1 } });
        const out = await w.engine.run(request(), w.inputs(paths));
        expect(out.firstPass.every((r) => r.status === 'passed')).toBe(true);
        expect(commandsOf(w).every((c) => c.specs.length === 1)).toBe(true);
    });

    it('batch.specs caps every command and a target past the specs feeds the queue at that size', async () => {
        const w = world({ specs }, { queue: true, cfg: { maxShards: 1, batch: { maxSpecs: 3, targetMs: 30 * MIN } } });
        const out = await w.engine.run(request(), w.inputs(paths));
        expect(out.firstPass.map((r) => r.spec).sort()).toEqual(paths);
        expect(out.firstPass.every((r) => r.status === 'passed')).toBe(true);
        const sizes = commandsOf(w).map((c) => c.specs.length);
        expect(sizes).toEqual([3, 3, 3, 3]);
    });

    it('batch.specs 1 runs every spec in its own command even when measured durations would group them', async () => {
        const w = world({ specs }, { queue: true, cfg: { maxShards: 1, batch: { maxSpecs: 1 } } });
        const key = { organizationId: ORG, environmentId: ENV };
        for (const p of paths) await w.stats.record(key, 'x', [{ spec: p, status: 'passed', durationMs: 20_000 }]);
        await w.stats.record(key, 'x', [{ spec: SHARD_START_KEY, status: 'passed', durationMs: 30_000 }]);
        const out = await w.engine.run(request(), w.inputs(paths));
        expect(out.firstPass.every((r) => r.status === 'passed')).toBe(true);
        expect(commandsOf(w).map((c) => c.specs.length)).toEqual(paths.map(() => 1));
    });

    it('a batch on a custom runner joins the specs with spaces and still runs them all', async () => {
        const w = world({ specs }, { queue: true, cfg: { runner: 'custom', command: 'run-e2e --specs "{specs}"', maxShards: 1, batch: { maxSpecs: 4, targetMs: 30 * MIN } } });
        const out = await w.engine.run(request(), w.inputs(paths));
        expect(out.firstPass.every((r) => r.status === 'passed')).toBe(true);
        expect(commandsOf(w).map((c) => c.specs.length)).toEqual([4, 4, 4]);
    });

    it('fills {specs} by the runner capability: a comma list for Cypress, files for Playwright and custom runners', () => {
        expect(fillSpecs({ runner: 'cypress', command: 'c --spec "{specs}"' }, ['a', 'b'])).toBe('c --spec "a,b"');
        expect(fillSpecs({ runner: 'playwright', command: 'p {specs}' }, ['a', 'b'])).toBe('p a b');
        expect(fillSpecs({ runner: 'custom', command: 'x {specs}' }, ['a', 'b'])).toBe('x a b');
    });

    it('a recipe batch turns the deployment short batches off for that suite', async () => {
        const many = Array.from({ length: 32 }, (_, i) => `t-${i}.cy.ts`);
        const w = world({ specs: Object.fromEntries(many.map((s) => [s, { ms: 30_000 }])) }, { queue: true, shortCypressBatches: true, cfg: { maxShards: 20, batch: { maxSpecs: 2 } } });
        const key = { organizationId: ORG, environmentId: ENV };
        for (const p of many) await w.stats.record(key, 'x', [{ spec: p, status: 'passed', durationMs: 30_000 }]);
        await w.stats.record(key, 'x', [{ spec: SHARD_START_KEY, status: 'passed', durationMs: 30_000 }]);
        await w.stats.record(key, 'x', [{ spec: SHARD_CLAIM_KEY, status: 'passed', durationMs: 170_000 }]);
        await w.stats.record(key, 'x', [{ spec: PULL_START_KEY, status: 'passed', durationMs: 10_000 }]);
        const out = await w.engine.run(request(), w.inputs(many));
        expect(out.firstPass.every((r) => r.status === 'passed')).toBe(true);
        // Short batches would have asked 8 hosts (see above); the recipe's batch plans its own count.
        expect(w.demand.requested[0].length).not.toBe(8);
        expect(commandsOf(w).every((c) => c.specs.length <= 2)).toBe(true);
    });
});
