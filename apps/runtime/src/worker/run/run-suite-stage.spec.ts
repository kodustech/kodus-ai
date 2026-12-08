import { ZodError } from 'zod';

import { FakeEnvironmentRuntime, type FakeEnvironment } from '@libs/runtime/environment';
import { sealSecret, type RuntimeRunRequested, type SuiteStageResult } from '@libs/runtime/run';
import type { Classification, ClassifiedTest } from '@libs/runtime/suite';

import { shopRunRequest } from '../../e2e/fixtures';
import { SCENARIOS } from '../../fake-cell/scenarios';
import { devSealKey } from '../../testing/dev-seal-key';
import type { StepRunner, SuiteStage } from './ports';
import { LlmBudgetExceededError, LlmUnavailableError } from '../agent/llm-gateway';
import { runRuntimeRun, runSuiteStage } from './run-orchestrator';
import { InMemorySuiteQueue, inMemoryRunDeps } from './testing';

// docs/runtime/e2e-suites.md section 10.2: in Run mode the suite is a stage that runs beside the Run and is independent of it. The
// Run's verdict is what its probes decide, as if the repository had no suite: nothing the suite finds, or fails to finish, enters
// it, and the Run never waits for it. The suite publishes only through its own check.
//
// The stage is a workflow of its own on the suite queue (section 11, `runtime-suites`, partitioned by org): it counts against
// RUNTIME_SUITE_PER_ORG and RUNTIME_SUITE_CONCURRENCY like any suite, waits there when the org's suites are at their cap, and
// never holds the Run's queue slot. The Run enqueues it once, at a fixed place, and cancels it when the Run ends.

type Answers = NonNullable<FakeEnvironment['probes']>[string];
const json = (status: number, body: string) => () => ({ http: { status, headers: {}, body } });
const same: Answers = { base: json(200, '{"ok":true}'), pr: json(200, '{"ok":true}') };
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** The shop where every probe agrees on both sides: without the suite the Run is no_regressions. */
const shop = () =>
    new FakeEnvironmentRuntime({ ...SCENARIOS, shop: { ...SCENARIOS.shop, probes: { 'orders-empty-cart': same, 'orders-list': SCENARIOS.shop.probes!['orders-list'] } } }, () => new Date());

const test = (spec: string, cls: ClassifiedTest['class']): ClassifiedTest => ({ spec, title: `${spec} works`, class: cls, blocks: cls === 'regression', finding: cls === 'regression', baseDrift: 0, prSignature: 'expected <n> got <n>' });
const classification = (...tests: ClassifiedTest[]): Classification => ({ tests, massFailure: false, requestTemplateBuild: false });

const withSuite = (req: RuntimeRunRequested): RuntimeRunRequested => ({ ...req, suite: { mainSha: 'c'.repeat(40), repoToken: sealSecret('ghs_s0', devSealKey(), req.runId), moreRepoTokens: [sealSecret('ghs_s1', devSealKey(), req.runId)], changedFiles: ['src/a.ts'] } });

type Harness = ReturnType<typeof inMemoryRunDeps>;

async function runWith(
    env: FakeEnvironmentRuntime,
    stage: SuiteStage | undefined,
    opts: { suite?: boolean; queue?: boolean; room?: number; cancellationSignal?: () => AbortSignal | undefined; mutate?: (r: RuntimeRunRequested) => RuntimeRunRequested; arrange?: (h: Harness) => void } = {},
) {
    const h = inMemoryRunDeps({ env });
    opts.arrange?.(h);
    if (stage) h.deps.suite = stage;
    const queue = opts.queue === false ? undefined : new InMemorySuiteQueue(h.deps, opts.room === undefined ? {} : { room: opts.room });
    if (queue) h.deps.suiteQueue = queue;
    if (opts.cancellationSignal) h.deps.cancellationSignal = opts.cancellationSignal;
    const base = shopRunRequest();
    const req = (opts.mutate ?? ((r) => r))(opts.suite === false ? base : withSuite(base));
    await h.projection.upsert(req.runId, { attempt: req.attempt, correlationId: req.correlationId, organizationId: req.organizationId, teamId: req.teamId, repositoryId: req.repository.id, repositoryName: req.repository.name, prNumber: req.pullRequest.number, headSha: req.pullRequest.headSha, baseSha: req.pullRequest.baseSha, environmentId: req.environment.environmentId, imageId: req.environment.imageId, state: 'queued', requestedAt: req.requestedAt });
    const t0 = Date.now();
    const result = await runRuntimeRun(req, h.deps).catch((e) => ({ thrown: e as Error }));
    const ms = Date.now() - t0;
    const projection = (await h.projection.get(req.runId))!;
    const check = h.published.find((p) => p.kind === 'check' && p.check?.status === 'completed');
    return { result, ms, projection, check, req, h, queue };
}
const run = (stage: SuiteStage | undefined, opts: Parameters<typeof runWith>[2] = {}) => runWith(shop(), stage, opts);

const stageOf = (outcome: SuiteStageResult | (() => never)): SuiteStage & { calls: unknown[] } => {
    const calls: unknown[] = [];
    return { calls, run: async (req, step, opts) => (calls.push({ runId: req.runId, step, ...(opts ? { opts } : {}) }), typeof outcome === 'function' ? outcome() : outcome) };
};

describe('the suite as a stage of the Run', () => {
    it('without a suite section the stage is never enqueued, and the Run is what its probes say', async () => {
        const stage = stageOf({ status: 'ran', state: 'failed', classification: classification(test('a.cy.ts', 'regression')) });
        const { result, queue } = await run(stage, { suite: false });
        expect(queue!.started).toEqual([]);
        expect(stage.calls).toEqual([]);
        expect(result).toMatchObject({ state: 'no_regressions' });
        // A worker with no suite queue leaves a request that carries the section alone.
        const bare = await run(stage, { queue: false });
        expect(bare.result).toMatchObject({ state: 'no_regressions' });
        expect(stage.calls).toEqual([]);
    });

    it("a fork's PR never runs the suite: nothing is enqueued to take one of the org's suite slots", async () => {
        const stage = stageOf({ status: 'ran', state: 'passed' });
        const { queue } = await run(stage, { mutate: (r) => ({ ...r, pullRequest: { ...r.pullRequest, fork: true } }) });
        expect(queue!.started).toEqual([]);
        expect(stage.calls).toEqual([]);
    });

    it('a regression of the suite is no finding of the Run: the suite reports it in its own check', async () => {
        const { result, projection, check } = await run(stageOf({ status: 'ran', state: 'failed', classification: classification(test('cypress/e2e/a.cy.ts', 'regression')) }));
        expect(result).toMatchObject({ state: 'no_regressions' });
        expect(projection.findings ?? []).toEqual([]);
        expect(check?.check?.conclusion).toBe('success');
    });

    it('whatever the suite classified or ended as, the Run is what its probes say', async () => {
        const outcomes: SuiteStageResult[] = [
            { status: 'ran', state: 'passed', classification: classification(test('a.cy.ts', 'flaky'), test('b.cy.ts', 'pre_existing')) },
            { status: 'ran', state: 'neutral', classification: classification(test('a.cy.ts', 'unclassified'), test('b.cy.ts', 'failed_unconfirmed')) },
            { status: 'unavailable' },
            { status: 'ran', state: 'timed_out' },
            { status: 'ran', state: 'errored' },
        ];
        for (const outcome of outcomes) {
            const { result, projection } = await run(stageOf(outcome));
            expect(result).toMatchObject({ state: 'no_regressions' });
            expect(projection.findings ?? []).toEqual([]);
        }
        const thrown = await run(stageOf(() => { throw new Error('the broker is down'); }));
        expect(thrown.result).toMatchObject({ state: 'no_regressions' });
    });

    it('a stage that could not be enqueued is a suite that did not run, never a Run that errored: said in the log, and nothing to stop', async () => {
        const stage = stageOf({ status: 'ran', state: 'passed' });
        let stops = 0;
        const { result, h } = await run(stage, {
            queue: false,
            arrange: (h) => {
                h.deps.suiteQueue = {
                    start: async () => { throw new Error('the system database is unreachable'); },
                    stop: async () => (stops++, 'absent'),
                };
            },
        });
        expect(result).toMatchObject({ state: 'no_regressions' });
        expect(h.logged.filter((l) => l.msg === 'run.suite_stage_failed')).toHaveLength(1);
        expect(stops).toBe(0);
    });

    it('an environment with no suite leaves the Run alone', async () => {
        expect((await run(stageOf({ status: 'off' }))).result).toMatchObject({ state: 'no_regressions' });
    });

    it("enqueues the stage once, as a workflow of its own: the suite's inner steps are its own, never steps of the Run", async () => {
        const stage = stageOf({ status: 'ran', state: 'passed' });
        const ids: string[] = [];
        const { req, h, queue } = await run(stage, {
            arrange: (h) => {
                h.deps.step = async (name, fn) => (ids.push(name), fn());
            },
        });
        await queue!.settled(req.runId);
        expect(queue!.started.map((s) => s.runId)).toEqual([req.runId]);
        expect(stage.calls).toEqual([{ runId: req.runId, step: expect.any(Function), opts: expect.anything() }]);
        expect((stage.calls[0] as { step: unknown }).step).not.toBe(h.deps.step);
        // The Run's own steps: the enqueue and the stop, never a step that holds the suite.
        expect(ids.filter((id) => id.startsWith('suite:'))).toEqual(['suite:enqueue', 'suite:stop']);
    });

    it("tells the stage its own time: the build's 45 min, the shards at their 25 min cap and the 12 min re-run phase, less five minutes to judge and publish, counted from the Run's start (the suite is enqueued before the machines have room)", async () => {
        const stage = stageOf({ status: 'ran', state: 'passed' });
        const { projection, queue, req } = await run(stage);
        await queue!.settled(req.runId);
        const expected = Date.parse(projection.startedAt!) + (45 + 25 + 12 - 5) * 60_000;
        expect(Date.parse(queue!.started[0].deadlineAt)).toBe(expected);
        const [call] = stage.calls as Array<{ opts: { deadlineAt: string } }>;
        expect(Date.parse(call.opts.deadlineAt)).toBe(expected);
    });
});

// The body of the stage's own workflow (runSuiteStage): what the engine's `runtimeRunSuite` workflow runs on the suite queue.
describe('the stage workflow body', () => {
    const body = (stage: SuiteStage, arrange?: (h: Harness, req: RuntimeRunRequested) => void | Promise<void>) => {
        const h = inMemoryRunDeps({ env: shop() });
        h.deps.suite = stage;
        const req = withSuite(shopRunRequest());
        return {
            h,
            req,
            go: async () => {
                await arrange?.(h, req);
                return runSuiteStage(req, h.deps, '2026-01-01T01:17:00.000Z');
            },
        };
    };

    it("hands the stage the Run's canaries, so the artifacts it keeps are watched for them, and the deadline it was given", async () => {
        const stage = stageOf({ status: 'ran', state: 'passed' });
        await body(stage).go();
        const opts = (stage.calls[0] as { opts: { canaries?: unknown[]; deadlineAt?: string } }).opts;
        expect(opts.canaries?.length).toBeGreaterThan(0);
        expect(opts.deadlineAt).toBe('2026-01-01T01:17:00.000Z');
    });

    it('a stage that throws is a suite that did not run (unavailable, stage_failed), said in the log; a cancellation goes on up', async () => {
        const b = body(stageOf(() => { throw new Error('the broker is down'); }));
        await expect(b.go()).resolves.toEqual({ status: 'unavailable', reason: 'stage_failed' });
        expect(b.h.logged.filter((l) => l.msg === 'run.suite_stage_failed')).toHaveLength(1);
        const cancelled = body(stageOf(() => { throw Object.assign(new Error('workflow cancelled'), { name: 'DBOSWorkflowCancelledError' }); }));
        await expect(cancelled.go()).rejects.toMatchObject({ name: 'DBOSWorkflowCancelledError' });
    });

    it("a canary the suite found raises the Run's security event, once, unless the Run already raised its own", async () => {
        const leaked = body(stageOf({ status: 'ran', state: 'failed', leaked: true }));
        await leaked.go();
        expect((await leaked.h.projection.get(leaked.req.runId))?.securityEvent).toMatchObject({ kind: 'canary', where: 'exec_output' });
        const clean = body(stageOf({ status: 'ran', state: 'passed' }));
        await clean.go();
        expect((await clean.h.projection.get(clean.req.runId))?.securityEvent).toBeUndefined();
        const already = body(stageOf({ status: 'ran', state: 'failed', leaked: true }), (h, req) => h.projection.upsert(req.runId, { securityEvent: { kind: 'canary', where: 'probe_output', at: '2026-01-01T00:00:00.000Z' } }));
        await already.go();
        expect((await already.h.projection.get(already.req.runId))?.securityEvent).toMatchObject({ where: 'probe_output' });
    });

    it('a publish the broker failed is retried by the step runner, but not one the schema refused: that is refused the same way every time', async () => {
        /** A step runner that retries a publish step eight times, as the engine's does (PUBLISH_STEP_RETRY). */
        const retrying: StepRunner = async (name, fn) => {
            for (let n = 1; ; n++) {
                try {
                    return await fn();
                } catch (e) {
                    if (!name.startsWith('publish') || n >= 8) throw e;
                }
            }
        };
        const publishing = (error: () => Error) => {
            let attempts = 0;
            const stage: SuiteStage = {
                run: async (_req, step) => {
                    await step('publish:suite-final', async () => {
                        attempts++;
                        throw error();
                    }).catch(() => undefined);
                    return { status: 'ran', state: 'neutral', classification: classification() };
                },
            };
            return { stage, attempts: () => attempts };
        };
        const broker = publishing(() => new Error('the broker is down'));
        await body(broker.stage, (h) => void (h.deps.step = retrying)).go();
        expect(broker.attempts()).toBe(8);
        const refused = publishing(() => new ZodError([]));
        await body(refused.stage, (h) => void (h.deps.step = retrying)).go();
        expect(refused.attempts()).toBe(1);
    });

    it('reads its cancel signal from its own workflow: the stop of the Run (a cancel of this workflow) aborts it', async () => {
        const parent = new AbortController();
        const stage = stageOf({ status: 'ran', state: 'passed' });
        await body(stage, (h) => void (h.deps.cancellationSignal = () => parent.signal)).go();
        const [call] = stage.calls as Array<{ opts: { cancellationSignal: () => AbortSignal | undefined } }>;
        expect(call.opts.cancellationSignal()!.aborted).toBe(false);
        parent.abort();
        expect(call.opts.cancellationSignal()!.aborted).toBe(true);
    });
});

// The suite starts with the Run, not after its probes (docs/runtime/e2e-suites.md sections 2.2, 11 and 12): it is enqueued before
// the Run boots, runs while the Run boots, probes and judges intent, and the verdict never joins it.
describe('the suite runs beside the Run and the verdict never waits for it', () => {
    /** The shop whose base side takes `ms` to boot, and the order in which the Run reached the machines and the stage. */
    const slowBoot = (ms: number, events: string[]) => {
        const env = shop();
        const acquire = env.acquire.bind(env);
        env.acquire = async (r) => {
            events.push(`acquire:${r.ref.side}`);
            await sleep(ms);
            return acquire(r);
        };
        return env;
    };

    it('starts the suite before the Run boots its machines, not after its probes', async () => {
        const events: string[] = [];
        const stage: SuiteStage = { run: async () => (events.push('suite:start'), { status: 'ran', state: 'passed' }) };
        await runWith(slowBoot(1, events), stage);
        expect(events.indexOf('suite:start')).toBeGreaterThanOrEqual(0);
        expect(events.indexOf('suite:start')).toBeLessThan(events.indexOf('acquire:base'));
    });

    it('takes about the longer of the Run and the suite, not their sum', async () => {
        const N = 400;
        const slow: SuiteStage = { run: async () => (await sleep(N), { status: 'ran', state: 'passed' }) };
        const fast: SuiteStage = { run: async () => ({ status: 'ran', state: 'passed' }) };
        const alone = await runWith(slowBoot(N, []), fast);
        const both = await runWith(slowBoot(N, []), slow);
        expect(both.ms).toBeLessThan(alone.ms + N * 0.6);
        expect(both.result).toMatchObject({ state: 'no_regressions' });
    });

    it("a suite that throws leaves the Run's own probe results as they are", async () => {
        const ok = await runWith(slowBoot(1, []), { run: async () => ({ status: 'ran', state: 'passed' }) });
        const broken = await runWith(slowBoot(1, []), { run: async () => { throw new Error('the broker is down'); } });
        const verdicts = (p: typeof ok.projection) => (p.probes ?? []).map((x) => ({ probeId: x.probeId, verdict: x.verdict, reason: x.reason }));
        expect(verdicts(broken.projection)).toEqual(verdicts(ok.projection));
        expect(verdicts(ok.projection).length).toBeGreaterThan(0);
        expect(broken.result).toMatchObject({ state: 'no_regressions' });
    });

    it("a suite waiting on the suite queue (the org's suites at their cap) never holds the Run: the Run reaches its verdict, cancels it, and it never runs", async () => {
        const stage = stageOf({ status: 'ran', state: 'passed' });
        const { result, req, queue, h } = await run(stage, { room: 0 });
        expect(result).toMatchObject({ state: 'no_regressions' });
        expect(stage.calls).toEqual([]);
        expect(queue!.stopped).toEqual([{ runId: req.runId, where: 'queued' }]);
        expect(h.logged.find((l) => l.msg === 'run.suite_stage_stopped')).toMatchObject({ runId: req.runId, cause: 'run_ended', suite: 'queued' });
    });

    it('a suite slow to wind down after its cancel does not hold the Run: the workflow returns once the cancel is asked', async () => {
        const events: string[] = [];
        const stage: SuiteStage = {
            run: async (_req, _step, opts) => {
                const signal = opts!.cancellationSignal!()!;
                await new Promise<void>((done) => (signal.aborted ? done() : signal.addEventListener('abort', () => done(), { once: true })));
                // Its commands killed and its claims released, as the engine does after a cancel: slow.
                await sleep(150);
                events.push('suite:stopped');
                return { status: 'ran', state: 'cancelled' };
            },
        };
        const { result, req, queue } = await run(stage);
        events.push('run:returned');
        expect(result).toMatchObject({ state: 'no_regressions' });
        await queue!.settled(req.runId);
        expect(events).toEqual(['run:returned', 'suite:stopped']);
    });

    // A Run-mode suite ends with its Run, whatever the end (dev 2026-12-07: a suite left to run after its Run's verdict held the only
    // host of the account for 30 min while the next Run waited for room): the PR's own test path is never held by a suite.
    describe('a Run that ends stops its suite with it', () => {
        /** A suite that works for 60 ms unless it is stopped, and notes what the Run's state was when it ended. */
        const watchedSuite = () => {
            const seen: { ended?: 'finished' | 'stopped'; runStateAtEnd?: string } = {};
            let h!: Harness;
            const stage: SuiteStage = {
                run: async (req, step, opts) => {
                    const signal = opts!.cancellationSignal!()!;
                    const stopped = await new Promise<boolean>((done) => {
                        const timer = setTimeout(() => done(false), 60);
                        signal.addEventListener('abort', () => (clearTimeout(timer), done(true)), { once: true });
                    });
                    seen.ended = stopped ? 'stopped' : 'finished';
                    seen.runStateAtEnd = (await h.projection.get(req.runId))?.state;
                    if (stopped) return { status: 'ran', state: 'cancelled' };
                    await step('publish', async () => undefined);
                    return { status: 'ran', state: 'passed' };
                },
            };
            return { seen, stage, arrange: (deps: Harness) => void (h = deps) };
        };

        const llmDown = (h: Harness) => void jest.spyOn(h.llm, 'complete').mockRejectedValue(new LlmUnavailableError('provider down'));
        const llmBudget = (h: Harness) => void jest.spyOn(h.llm, 'complete').mockRejectedValue(new LlmBudgetExceededError('budget'));
        const thrown = (h: Harness) => void jest.spyOn(h.llm, 'complete').mockRejectedValue(new Error('boom'));
        const unbootable = (r: RuntimeRunRequested): RuntimeRunRequested => ({ ...r, environment: { environmentId: 'broken', imageId: 'img-shop-1', expose: [] } });
        /** Past the Run's own 45 min as soon as it starts testing. */
        const pastItsTime = (h: Harness) => {
            let late = false;
            const step = h.deps.step;
            h.deps.step = async (name, fn) => {
                const out = await step(name, fn);
                if (name === 'testing:at') late = true;
                return out;
            };
            h.deps.now = () => new Date(Date.now() + (late ? 60 * 60_000 : 0));
        };
        /** Both sides stop answering after their resets (a Run that ends early with a verdict of its own). */
        const sidesUnreachable = (h: Harness) => {
            h.deps.sleep = async () => undefined;
            jest.spyOn(h.deps.env, 'probe').mockImplementation(async (_claimId, _p, stepId) => {
                return { code: 'vm_unhealthy' as const, stepId: stepId ?? 'x', vmHealth: 'unreachable' as const, services: [{ name: 'web', state: 'exited', exitCode: 137, logTail: ['Killed'] }] } as any;
            });
        };

        it.each([
            ['errored: the LLM is unavailable', llmDown, undefined, 'errored'],
            ['errored: the LLM budget is spent', llmBudget, undefined, 'errored'],
            ['errored: an unexpected error', thrown, undefined, 'errored'],
            ['could_not_boot: the base does not boot', undefined, unbootable, 'could_not_boot'],
            ['timed_out: the Run ran past its own 45 min', pastItsTime, undefined, 'timed_out'],
            ['an unreachable side ends the Run early', sidesUnreachable, undefined, 'partly_tested'],
        ] as const)('%s: the suite is cancelled once the Run is final', async (_name, arrange, mutate, state) => {
            const w = watchedSuite();
            const { result, req, queue, h } = await runWith(shop(), w.stage, {
                ...(mutate ? { mutate } : {}),
                arrange: (h) => {
                    w.arrange(h);
                    arrange?.(h);
                },
            });
            expect(result).toMatchObject({ state });
            expect(queue!.stopped).toEqual([{ runId: req.runId, where: 'running' }]);
            expect(h.logged.find((l) => l.msg === 'run.suite_stage_stopped')).toMatchObject({ cause: 'run_ended', suite: 'running' });
            await queue!.settled(req.runId);
            expect(w.seen.ended).toBe('stopped');
            // The Run's own end (state, comment, check) is final before the suite is stopped: it never waited for it.
            expect(['errored', 'could_not_boot', 'timed_out', 'partly_tested']).toContain(w.seen.runStateAtEnd);
        });

        it('a Run that reaches its verdict does not wait for the suite: its state is final first, then its suite is cancelled', async () => {
            const w = watchedSuite();
            const { result, req, queue } = await runWith(shop(), w.stage, { arrange: w.arrange });
            expect(result).toMatchObject({ state: 'no_regressions' });
            await queue!.settled(req.runId);
            expect(w.seen.ended).toBe('stopped');
            expect(w.seen.runStateAtEnd).toBe('no_regressions');
        });

        it('a Run cancelled or superseded stops its suite', async () => {
            const w = watchedSuite();
            const cancel = new AbortController();
            const { result, req, queue, h } = await runWith(shop(), w.stage, {
                cancellationSignal: () => cancel.signal,
                arrange: (h) => {
                    w.arrange(h);
                    const step = h.deps.step;
                    h.deps.step = async (name, fn) => {
                        if (name === 'log:booted') {
                            cancel.abort();
                            throw Object.assign(new Error('workflow cancelled'), { name: 'DBOSWorkflowCancelledError' });
                        }
                        return step(name, fn);
                    };
                },
            });
            expect(result).toEqual({ thrown: expect.objectContaining({ name: 'DBOSWorkflowCancelledError' }) });
            expect(h.logged.find((l) => l.msg === 'run.suite_stage_stopped')).toMatchObject({ cause: 'run_cancelled' });
            await queue!.settled(req.runId);
            expect(w.seen.ended).toBe('stopped');
        });

        it("a cancelled workflow cannot ask for the stop itself (DBOS refuses every call): the Run still ends with its own cancellation, and the engine's stop cancels the suite", async () => {
            const w = watchedSuite();
            const { result, h } = await runWith(shop(), w.stage, {
                arrange: (h) => {
                    w.arrange(h);
                    let cancelled = false;
                    const step = h.deps.step;
                    h.deps.step = async (name, fn) => {
                        if (cancelled || name === 'log:booted') {
                            cancelled = true;
                            throw Object.assign(new Error('workflow cancelled'), { name: 'DBOSWorkflowCancelledError' });
                        }
                        return step(name, fn);
                    };
                },
            });
            expect(result).toEqual({ thrown: expect.objectContaining({ name: 'DBOSWorkflowCancelledError', message: 'workflow cancelled' }) });
            expect(h.logged.find((l) => l.msg === 'run.suite_stage_stopped')).toMatchObject({ cause: 'run_cancelled', suite: 'unknown' });
        });

        it('a security violation halts the Run and stops its suite', async () => {
            const w = watchedSuite();
            const env = shop();
            const acquire = env.acquire.bind(env);
            env.acquire = async (a) => (a.ref.side === 'pr' ? { status: 'blocked', blockers: [{ kind: 'security_violation', signature: 'credential_exfiltration', message: 'x' }] } : acquire(a));
            const { result, req, queue, h } = await runWith(env, w.stage, { arrange: w.arrange });
            expect(result).toMatchObject({ state: 'halted' });
            expect(h.logged.find((l) => l.msg === 'run.suite_stage_stopped')).toMatchObject({ cause: 'run_halted' });
            await queue!.settled(req.runId);
            expect(w.seen.ended).toBe('stopped');
        });
    });
});
