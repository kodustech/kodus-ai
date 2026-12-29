import { FakeEnvironmentRuntime, type FakeEnvironment } from '@libs/runtime/environment';

import { shopRunRequest } from '../../e2e/fixtures';
import { SCENARIOS } from '../../fake-cell/scenarios';
import { inMemoryRunDeps } from './testing';
import { RUN_TIMEOUT_MS, runRuntimeRun } from './run-orchestrator';
import { runPastLimit } from '../dbos/run-engine.service';

// Pilot apps are not the instant toy shop: they boot in minutes, a reset recreates them slowly, and some die after it.
// These specs run whole Runs on a FakeEnvironment with those time and failure knobs (FakeSideTiming) under fake timers,
// and pin what the Run does today. `it.failing` marks a gap: the test states the correct behavior and fails until it is fixed.

const MIN = 60_000;
const SEC = 1_000;

// The app's health path once it listens: the fake answers a probe it has no script for with no HTTP at all.
const up = () => ({ http: { status: 200, headers: {}, body: 'ok' } });

// A PR that changes nothing the probes see: whatever a Run says about it comes from the app's time and failures, not its code.
const same = (status: number, body: string) => () => ({ http: { status, headers: {}, body } });
const calm: FakeEnvironment['probes'] = {
    'run-ready': { base: up, pr: up },
    'orders-empty-cart': { base: same(400, '{"error":"cart is empty"}'), pr: same(400, '{"error":"cart is empty"}') },
    'orders-list': { base: same(200, '{"items":[]}'), pr: same(200, '{"items":[]}') },
};

const heavy = (timing: FakeEnvironment['timing'], extra: Partial<FakeEnvironment> = {}): Record<string, FakeEnvironment> => ({ heavy: { ...SCENARIOS.shop, probes: calm, ...extra, timing } });

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** One Run on the heavy environment; the recipe's health_timeout is `healthTimeoutSeconds`. */
async function runHeavy(timing: FakeEnvironment['timing'], opts: { healthTimeoutSeconds?: number; scenario?: Partial<FakeEnvironment>; runMs?: number } = {}) {
    const env = new FakeEnvironmentRuntime(heavy(timing, opts.scenario), () => new Date(), sleep);
    // What each probe the Run sent got back, with the seconds since the Run began: the readiness checks apart from the probes under test.
    const answers: Array<{ atSec: number; claim: string; probe: string; status: number | string }> = [];
    const t0 = Date.now();
    const realProbe = env.probe.bind(env);
    env.probe = async (claimId, p, stepId, evidence) => {
        const out: any = await realProbe(claimId, p, stepId, evidence);
        answers.push({ atSec: Math.round((Date.now() - t0) / SEC), claim: claimId, probe: p.id, status: out.http?.status ?? out.code });
        return out;
    };
    const h = inMemoryRunDeps({ env });
    h.deps.now = () => new Date();
    h.deps.sleep = sleep;
    const base = shopRunRequest();
    const req = {
        ...base,
        requestedAt: new Date().toISOString(),
        environment: { ...base.environment, environmentId: 'heavy', ready: { service: 'web', port: 3000, path: '/health', waitSeconds: opts.healthTimeoutSeconds ?? 900 } },
    };
    await h.projection.upsert(req.runId, { attempt: req.attempt, organizationId: req.organizationId, state: 'queued', requestedAt: req.requestedAt });
    const started = Date.now();
    let result: Awaited<ReturnType<typeof runRuntimeRun>> | undefined;
    let failure: unknown;
    const done = runRuntimeRun(req, h.deps).then(
        (r) => void (result = r),
        (e) => void (failure = e),
    );
    // Virtual time moves in steps so concurrent sleepers (the two sides) interleave as they would in real time.
    const limit = opts.runMs ?? RUN_TIMEOUT_MS + 30 * MIN;
    let settled = false;
    void done.then(() => void (settled = true));
    while (!settled && Date.now() - started < limit) await jest.advanceTimersByTimeAsync(5 * SEC);
    await done;
    const run = (await h.projection.get(req.runId))!;
    const tested = answers.filter((a) => !a.probe.includes('warmup') && a.probe !== 'run-ready');
    return { result, failure, run, env, h, req, tookMs: Date.now() - started, answers, tested };
}

const protectedApp = (base: number, pr: number): NonNullable<FakeEnvironment['probes']> => ({
    'run-ready': { base: up, pr: up },
    'orders-empty-cart': { base: same(base, '{"error":"unauthorized"}'), pr: same(pr, '{"error":"unauthorized"}') },
    'orders-list': { base: same(base, '{"error":"unauthorized"}'), pr: same(pr, '{"error":"unauthorized"}') },
});

describe('a Run on a heavy pilot app', () => {
    beforeEach(() => jest.useFakeTimers({ now: new Date('2026-11-01T12:00:00Z') }));
    afterEach(() => jest.useRealTimers());

    describe('a. slow boots are not a regression', () => {
        it('base 7 min and PR 25 min end as the instant app does: no finding, no timeout cause, the boot times on the Run', async () => {
            const instant = await runHeavy({});
            const slow = await runHeavy({ base: { bootMs: 7 * MIN }, pr: { bootMs: 25 * MIN } });
            // Today: partly_tested (the calm PR shows no finding), the same state and verdict as the instant app.
            expect(slow.result).toEqual(instant.result);
            expect(slow.result?.state).not.toBe('regression');
            expect(slow.run.findings).toEqual([]);
            expect(slow.run.timeoutCause).toBeUndefined();
            // The Run lasted the slower boot (25 min), well inside its 45 min; the base's own boot is what bootMs reports for it.
            expect(slow.tookMs).toBeGreaterThanOrEqual(25 * MIN);
            expect(slow.tookMs).toBeLessThan(RUN_TIMEOUT_MS);
            expect(slow.run.phaseMs).toMatchObject({ boot: 7 * MIN, apply: 18 * MIN });
        });
    });

    describe('b. a reset that takes 300 s and an app that answers 503 for 200 s after it', () => {
        const slowReset = { resetMs: 300 * SEC, readyAfterMs: 200 * SEC, notReadyAs: 503 as const };

        it('waits out the 503 in the first round of each side before it sends the probe', async () => {
            const out = await runHeavy({ base: slowReset, pr: slowReset });
            const first = out.tested.filter((a) => a.probe === 'orders-empty-cart').slice(0, 2);
            // 300 s of reset, 200 s of 503, then the probe: the first round has no earlier answer to call this 503 a behavior.
            expect(first.map((a) => [a.atSec, a.status])).toEqual([[500, 400], [500, 400]]);
        });

        // After one answer under 500 (answeredBefore), a 503 is still a start under way: the ready check waits up to health_timeout.
        it('never sends a probe at an app that is still answering 503 after its reset (round 2 on)', async () => {
            const out = await runHeavy({ base: slowReset, pr: slowReset });
            expect(out.tested.filter((a) => a.status === 503)).toEqual([]);
        });

        it('does not turn the early 503 into a regression finding', async () => {
            const out = await runHeavy({ base: slowReset, pr: slowReset });
            expect(out.result?.state).not.toBe('regression');
            expect(out.run.findings).toEqual([]);
        });
    });

    describe('c. the PR app exits 137 after the first reset', () => {
        const killed = { failAfterReset: { afterRound: 1, exit: { code: 137 as const, logTail: ['Killed'] } } };

        it('is not reported as a PR regression: no finding, the probes are inconclusive', async () => {
            const out = await runHeavy({ pr: killed });
            expect(out.result?.state).toBe('partly_tested');
            expect(out.run.findings).toEqual([]);
            expect((out.run.probes ?? []).map((p) => p.verdict)).toEqual(['inconclusive', 'inconclusive']);
        });

        // The exit code is on the Run, not only in the round's evidence file: the probes' reason and the Run's reason name it.
        it('says on the Run that the PR app exited with 137', async () => {
            const out = await runHeavy({ pr: killed });
            expect(out.run.reason).toContain("the PR's web exited with code 137 after its reset");
            expect((out.run.probes ?? []).every((p) => p.reason.includes("the PR's web exited with code 137 after its reset"))).toBe(true);
        });
    });

    describe('d. an app that needs a credential', () => {
        it('every probe 401 on both sides: partly_tested, each path uncovered as not_authenticated', async () => {
            const out = await runHeavy({}, { scenario: { probes: protectedApp(401, 401) } });
            expect(out.result?.state).toBe('partly_tested');
            expect(out.run.uncovered).toEqual(expect.arrayContaining([expect.objectContaining({ reason: 'inconclusive', inconclusiveCause: 'not_authenticated' })]));
            expect(out.run.uncovered?.every((u) => u.inconclusiveCause === 'not_authenticated')).toBe(true);
            expect(out.run.findings).toEqual([]);
        });

        it('base 200 and PR 401: the finding is not hidden behind the credential cause', async () => {
            const out = await runHeavy({}, { scenario: { probes: protectedApp(200, 401) } });
            expect(out.result?.state).toBe('regression');
            expect(out.run.findings?.length).toBeGreaterThan(0);
            expect(out.run.uncovered ?? []).toEqual([]);
        });
    });

    describe('e. the total budget', () => {
        // Base 7 min, PR 7 min, each reset 3 min: the Run lasts about 19 min, inside the 45.
        const inside = { bootMs: 7 * MIN, resetMs: 3 * MIN };
        // Each reset 10 min: the first probe is decided at 37 min, and the second one's next round would end at 47.
        const beyond = { bootMs: 7 * MIN, resetMs: 10 * MIN };
        // Each reset 20 min: the first probe's second base round would end at 47.
        const nothingDecided = { bootMs: 7 * MIN, resetMs: 20 * MIN };

        it('inside the budget the Run ends with a verdict and a reason for each probe, never errored', async () => {
            const out = await runHeavy({ base: inside, pr: inside });
            expect(out.failure).toBeUndefined();
            expect(out.result?.state).not.toBe('errored');
            expect(out.tookMs).toBeLessThan(RUN_TIMEOUT_MS);
            expect((out.run.probes ?? []).every((p) => typeof p.reason === 'string' && p.reason.length > 0)).toBe(true);
        });

        it('the sweeper (runPastLimit) flags a testing Run once it passed the 45 min', () => {
            const bootingAt = '2026-11-01T12:00:00Z';
            const at = (min: number) => new Date(Date.parse(bootingAt) + min * MIN);
            expect(runPastLimit({ state: 'testing', bootingAt, capacityWait: null }, at(44))).toBe(false);
            expect(runPastLimit({ state: 'testing', bootingAt, capacityWait: null }, at(46))).toBe(true);
        });

        // The round in flight used to pass the 45 min: the sweeper cancelled the Run and the probes it had decided were lost.
        it('a Run out of time ends before the sweeper, with the regression it decided', async () => {
            const out = await runHeavy({ base: beyond, pr: beyond }, { scenario: { probes: protectedApp(200, 401) } });
            expect(out.tookMs).toBeLessThan(RUN_TIMEOUT_MS);
            expect(out.result?.state).toBe('regression');
            expect((out.run.probes ?? []).map((p) => p.verdict)).toEqual(['finding']);
            expect(out.run.timeoutCause).toBe('ran_too_long');
        });

        it('with no probe decided the Run ends timed_out with the ran_too_long cause and a reason that names the time', async () => {
            const out = await runHeavy({ base: nothingDecided, pr: nothingDecided });
            expect(out.tookMs).toBeLessThan(RUN_TIMEOUT_MS);
            expect(out.result?.state).toBe('timed_out');
            expect(out.run.timeoutCause).toBe('ran_too_long');
            expect(out.run.reason).toMatch(/min/);
        });
    });
});
