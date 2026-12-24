import type { RuntimeSuiteRequested } from '@libs/runtime/contracts/runtime-commands';

import { FakeSuiteCell, FakeSuiteDemand, InMemorySuiteCoverageMaps, InMemorySuiteQueue, InMemorySuiteRuns, InMemorySuiteSpecStats, SuiteClock, type FakeSuiteWorld } from './testing';
import { type SuiteConfig, SuiteEngine } from './suite-engine';

// docs/runtime/e2e-suites.md 10.2 and D9: a Run's suite runs beside the Run's boot on its own shard hosts. Its PR side builds the PR
// once and publishes the image; a shard waits for that image (bounded by the suite's deadline) and boots from the pull. It never
// rebuilds the PR in parallel, and an image that is not there is a reason on the specs, not an infrastructure failure.

const MIN = 60_000;
const ORG = 'org-a';
const ENV = 'env-shop';
const config: SuiteConfig = { runner: 'cypress', command: 'fake-runner --specs "{specs}"', cwd: 'apps/dashboard', env: {}, resultsGlob: 'results/*.xml', shardTimeoutMs: 25 * MIN, maxShards: 2 };
const request = (over: Partial<RuntimeSuiteRequested> = {}): RuntimeSuiteRequested => ({
    suiteRunId: 'sr-1',
    organizationId: ORG,
    environmentId: ENV,
    repositoryId: 'repo-1',
    mode: 'run',
    targetId: 'run-1',
    prNumber: 7,
    prSha: 'b'.repeat(40),
    mergeBase: 'a'.repeat(40),
    mainSha: 'a'.repeat(40),
    requestedAt: '2026-11-27T12:00:00.000Z',
    key: 'run-1',
    ...over,
} as RuntimeSuiteRequested);
const files = (...paths: string[]) => paths.map((path) => ({ path, sizeBytes: 100 }));
const specs = ['a', 'b', 'c', 'd'].map((n) => `${n}.cy.ts`);

// These cases are the shared PR image (RUNTIME_SUITE_SHARED_PR_IMAGE=1); the last one of the CI block is the default, off.
function world(spec: FakeSuiteWorld, sharedPrImage = true) {
    const clock = new SuiteClock();
    const cell = new FakeSuiteCell(clock, spec);
    const runs = new InMemorySuiteRuns(clock);
    const demand = new FakeSuiteDemand(clock);
    const engine = new SuiteEngine({ env: cell, runs, stats: new InMemorySuiteSpecStats(), demand, clock, maps: new InMemorySuiteCoverageMaps(), queue: new InMemorySuiteQueue(), ...(sharedPrImage ? { sharedPrImage: true } : {}) });
    const inputs = (extra: Record<string, unknown> = {}) => ({ config, specs: files(...specs), ...extra });
    return { clock, cell, runs, demand, engine, inputs };
}
const ok = { specs: Object.fromEntries(specs.map((s) => [s, { ms: MIN }])) } satisfies FakeSuiteWorld;

describe('a Run-mode suite and the PR image its PR side publishes', () => {
    it('asks every PR-side shard to wait for the PR image, and a CI-mode suite does not', async () => {
        const run = world(ok);
        await run.engine.run(request(), run.inputs());
        expect(run.cell.acquires.length).toBeGreaterThan(0);
        expect(run.cell.acquires.every((a) => a.awaitPrImage === true)).toBe(true);

    });

    it('a CI-mode suite builds the PR side once: the first shard whose host came builds, the others wait for its image (10.3a)', async () => {
        const ci = world(ok);
        const out = await ci.engine.run(request({ mode: 'ci' }), ci.inputs());
        const pr = ci.cell.acquires.filter((a) => a.ref.side === 'pr' && (a.shard ?? 0) < 60);
        expect(pr.filter((a) => !a.awaitPrImage).map((a) => a.shard)).toEqual([0]);
        expect(pr.filter((a) => a.awaitPrImage).map((a) => a.shard)).toEqual([1]);
        // The builder asks to push the image its siblings await: without it no suite claim may write the PR repository (dev 2026-12-09).
        expect(pr.filter((a) => a.buildsPrImage).map((a) => a.shard)).toEqual([0]);
        expect(out.firstPass.map((s) => s.status)).toEqual(Array(4).fill('passed'));
    });

    it('a CI-mode suite without the shared PR image builds the PR side on every shard: none waits for an image, none pushes one', async () => {
        const ci = world(ok, false);
        const out = await ci.engine.run(request({ mode: 'ci' }), ci.inputs());
        const pr = ci.cell.acquires.filter((a) => a.ref.side === 'pr' && (a.shard ?? 0) < 60);
        expect(pr.map((a) => a.shard)).toEqual([0, 1]);
        expect(pr.some((a) => a.awaitPrImage || a.buildsPrImage)).toBe(false);
        expect(out.firstPass.map((s) => s.status)).toEqual(Array(4).fill('passed'));
    });

    it("a CI-mode shard whose builder's image never came builds the PR itself, and its specs run (no not_run for a missing image)", async () => {
        const ci = world({ ...ok, prImageUnavailable: (req) => (req.awaitPrImage ? 'push_failed' : undefined) });
        const out = await ci.engine.run(request({ mode: 'ci' }), ci.inputs());
        const shard1 = ci.cell.acquires.filter((a) => a.shard === 1);
        expect(shard1.map((a) => !!a.awaitPrImage)).toEqual([true, false]);
        // Once every shard builds, nobody waits for an image: the fallback's own build is not pushed.
        expect(shard1.some((a) => a.buildsPrImage)).toBe(false);
        expect(out.firstPass.map((s) => s.status)).toEqual(Array(4).fill('passed'));
    });

    it('a shard held past the host wait while the PR image is built still takes its claim, inside the suite deadline', async () => {
        // The hub answers "not yet" for 20 minutes (the PR side is building); the host wait alone is 10.
        const w = world({ ...ok, blocked: () => w.clock.now() < t0 + 20 * MIN });
        const t0 = w.clock.now();
        const out = await w.engine.run(request(), w.inputs({ deadlineAt: t0 + 45 * MIN }));
        expect(out.firstPass.map((s) => s.status)).toEqual(Array(4).fill('passed'));
    });

    it('hands the hub the suite deadline as the PR image wait bound, and a shard held 50 min for the image still boots inside it', async () => {
        // No fixed 30 min from the shard's own acquire: the bound is the suite's deadline, which the hub is told too.
        const w = world({ ...ok, blocked: () => w.clock.now() < t0 + 50 * MIN });
        const t0 = w.clock.now();
        const deadlineAt = t0 + 80 * MIN;
        const out = await w.engine.run(request(), w.inputs({ deadlineAt }));
        expect(out.firstPass.map((s) => s.status)).toEqual(Array(4).fill('passed'));
        expect(w.cell.acquires.every((a) => a.prImageDeadlineAt === deadlineAt)).toBe(true);
    });

    it("a CI-mode suite's builder sends no PR image deadline; a shard that waits for its image waits no longer than the suite", async () => {
        const ci = world(ok);
        const deadline = ci.clock.now() + 80 * MIN;
        await ci.engine.run(request({ mode: 'ci' }), ci.inputs({ deadlineAt: deadline }));
        expect(ci.cell.acquires.filter((a) => !a.awaitPrImage).every((a) => a.prImageDeadlineAt === undefined)).toBe(true);
        expect(ci.cell.acquires.filter((a) => a.awaitPrImage).every((a) => a.prImageDeadlineAt === deadline)).toBe(true);
    });

    it('does not turn the specs into infra when the PR image is not there: they are not_run with the cause, and no fresh host is asked', async () => {
        const w = world({ ...ok, prImageUnavailable: () => 'push_failed' });
        const out = await w.engine.run(request(), w.inputs({ deadlineAt: w.clock.now() + 45 * MIN }));
        expect(out.firstPass.map((s) => s.status)).toEqual(Array(4).fill('not_run'));
        expect(w.cell.starts).toEqual([]);
        // Nothing built the PR a second time: no acquire on the fresh-host shard.
        expect(w.cell.acquires.some((a) => a.shard === 62)).toBe(false);
        const stored = await w.runs.results(ORG, 'sr-1');
        expect(stored.filter((r) => r.status === 'not_run').every((r) => r.errorSignature === 'PR image unavailable: push_failed')).toBe(true);
        expect(stored.some((r) => r.status === 'infra')).toBe(false);
        // The classification carries the cause as a code, never the hub's text; an unknown reason is not the platform's.
        expect(out.classification?.tests.map((t) => [t.reason, t.causeCode])).toEqual(Array(4).fill(['not_run', 'push_failed']));
    });
});

// A bot's PR (Dependabot, Renovate, an App) is code nobody in the org reviewed: its PR-side shards get no org secret and no
// approved egress host, as a fork's PR side never does (the hub reads forkPullRequest on the claim).
describe("the PR-side shards of a bot's pull request", () => {
    it('are marked like a fork, and a person\'s are not', async () => {
        const bot = world(ok);
        await bot.engine.run(request({ prAuthorIsBot: true }), bot.inputs());
        expect(bot.cell.acquires.length).toBeGreaterThan(0);
        expect(bot.cell.acquires.every((a) => a.forkPullRequest === true)).toBe(true);

        const person = world(ok);
        await person.engine.run(request(), person.inputs());
        expect(person.cell.acquires.some((a) => a.forkPullRequest)).toBe(false);
    });
});

// Dev 2026-11-30: the hub held every PR-side shard's acquire in one call for 29 minutes while the PR side built. The engine asked
// for its hosts again only while it waited for them, so their demand rows (120 s) lapsed two minutes after the hosts came, the
// fleet ended the three hosts as served, and the acquires the hub answered at last went to cells that were gone.
describe("the shards' hosts while the hub holds their acquires for the PR image", () => {
    it('are asked for again at the refresh pace for as long as the acquires are held, and no longer once they are answered', async () => {
        let ticks: Array<() => void> = [];
        const ticker = (_ms: number, fn: () => void) => {
            ticks.push(fn);
            return () => {
                ticks = ticks.filter((t) => t !== fn);
            };
        };
        const clock = new SuiteClock();
        const cell = new FakeSuiteCell(clock, ok);
        const demand = new FakeSuiteDemand(clock);
        let release!: () => void;
        const held = new Promise<void>((r) => (release = r));
        let holding = 0;
        const acquire = cell.acquire.bind(cell);
        cell.acquire = async (r) => {
            holding++;
            await held;
            return acquire(r);
        };
        const engine = new SuiteEngine({ env: cell, runs: new InMemorySuiteRuns(clock), stats: new InMemorySuiteSpecStats(), demand, clock, maps: new InMemorySuiteCoverageMaps(), queue: new InMemorySuiteQueue(), ticker });
        const done = engine.run(request(), { config, specs: files(...specs), deadlineAt: clock.now() + 45 * MIN });
        while (holding === 0) await new Promise((r) => setImmediate(r));
        expect(ticks.length).toBeGreaterThan(0);

        const before = demand.requested.length;
        for (let i = 0; i < 20; i++) {
            clock.t += 50_000;
            for (const t of [...ticks]) t();
            await new Promise((r) => setImmediate(r));
        }
        // Twenty refresh periods (more than 16 minutes) held: the demand was asked again every time, so it never lapsed.
        expect(demand.requested.length - before).toBe(20);
        expect(demand.requested.at(-1)!.length).toBeGreaterThan(0);

        release();
        const out = await done;
        expect(out.firstPass.map((s) => s.status)).toEqual(Array(4).fill('passed'));
        expect(ticks).toEqual([]);
    });
});
