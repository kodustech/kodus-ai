import { ZodError } from 'zod';

import { FakeEnvironmentRuntime, type FakeEnvironment } from '@libs/runtime/environment';
import { sealSecret, type RuntimeRunRequested, type SuiteStageResult } from '@libs/runtime/run';
import type { Classification, ClassifiedTest } from '@libs/runtime/suite';

import { shopRunRequest } from '../../e2e/fixtures';
import { SCENARIOS } from '../../fake-cell/scenarios';
import { devSealKey } from '../../testing/dev-seal-key';
import type { SuiteStage } from './ports';
import { LlmBudgetExceededError, LlmUnavailableError } from '../agent/llm-gateway';
import { runRuntimeRun } from './run-orchestrator';
import { inMemoryRunDeps } from './testing';

// docs/runtime/e2e-suites.md section 10.2: in Run mode the suite is a stage that runs beside the Run and is independent of it. The
// Run's verdict is what its probes decide, as if the repository had no suite: nothing the suite finds, or fails to finish, enters
// it, and the Run never waits for it. The suite publishes only through its own check.

type Answers = NonNullable<FakeEnvironment['probes']>[string];
const json = (status: number, body: string) => () => ({ http: { status, headers: {}, body } });
const same: Answers = { base: json(200, '{"ok":true}'), pr: json(200, '{"ok":true}') };

/** The shop where every probe agrees on both sides: without the suite the Run is no_regressions. */
const shop = () =>
    new FakeEnvironmentRuntime({ ...SCENARIOS, shop: { ...SCENARIOS.shop, probes: { 'orders-empty-cart': same, 'orders-list': SCENARIOS.shop.probes!['orders-list'] } } }, () => new Date());

const test = (spec: string, cls: ClassifiedTest['class']): ClassifiedTest => ({ spec, title: `${spec} works`, class: cls, blocks: cls === 'regression', finding: cls === 'regression', baseDrift: 0, prSignature: 'expected <n> got <n>' });
const classification = (...tests: ClassifiedTest[]): Classification => ({ tests, massFailure: false, requestTemplateBuild: false });

const withSuite = (req: RuntimeRunRequested): RuntimeRunRequested => ({ ...req, suite: { mainSha: 'c'.repeat(40), repoToken: sealSecret('ghs_s0', devSealKey(), req.runId), moreRepoTokens: [sealSecret('ghs_s1', devSealKey(), req.runId)], changedFiles: ['src/a.ts'] } });

async function run(stage: SuiteStage | undefined, opts: { suite?: boolean; cancellationSignal?: () => AbortSignal | undefined; sleep?: (ms: number) => Promise<void> } = {}) {
    const h = inMemoryRunDeps({ env: shop() });
    if (stage) h.deps.suite = stage;
    if (opts.sleep) h.deps.sleep = opts.sleep;
    if (opts.cancellationSignal) h.deps.cancellationSignal = opts.cancellationSignal;
    const base = shopRunRequest();
    const req = opts.suite === false ? base : withSuite(base);
    await h.projection.upsert(req.runId, { attempt: req.attempt, correlationId: req.correlationId, organizationId: req.organizationId, teamId: req.teamId, repositoryId: req.repository.id, repositoryName: req.repository.name, prNumber: req.pullRequest.number, headSha: req.pullRequest.headSha, baseSha: req.pullRequest.baseSha, environmentId: req.environment.environmentId, imageId: req.environment.imageId, state: 'queued', requestedAt: req.requestedAt });
    const result = await runRuntimeRun(req, h.deps);
    const projection = (await h.projection.get(req.runId))!;
    const check = h.published.find((p) => p.kind === 'check' && p.check?.status === 'completed');
    return { result, projection, check, req, h };
}
const stageOf = (outcome: SuiteStageResult | (() => never)): SuiteStage & { calls: unknown[] } => {
    const calls: unknown[] = [];
    return { calls, run: async (req, step, opts) => (calls.push({ runId: req.runId, step, ...(opts ? { opts } : {}) }), typeof outcome === 'function' ? outcome() : outcome) };
};

describe('the suite as a stage of the Run', () => {
    it('without a suite section the stage never runs, and the Run is what its probes say', async () => {
        const stage = stageOf({ status: 'ran', state: 'failed', classification: classification(test('a.cy.ts', 'regression')) });
        const { result } = await run(stage, { suite: false });
        expect(stage.calls).toEqual([]);
        expect(result.state).toBe('no_regressions');
        // And a worker with no stage at all leaves a request that carries the section alone.
        expect((await run(undefined)).result.state).toBe('no_regressions');
    });

    it('a regression of the suite is no finding of the Run: the suite reports it in its own check', async () => {
        const { result, projection, check } = await run(stageOf({ status: 'ran', state: 'failed', classification: classification(test('cypress/e2e/a.cy.ts', 'regression')) }));
        expect(result.state).toBe('no_regressions');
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
            expect(result.state).toBe('no_regressions');
            expect(projection.findings ?? []).toEqual([]);
        }
        const thrown = await run(stageOf(() => { throw new Error('the broker is down'); }));
        expect(thrown.result.state).toBe('no_regressions');
    });

    it('a canary found in an artifact of the suite is the suite\'s own: it ends failed in its check, and the Run (its own probes) is not halted by it', async () => {
        const { result } = await run(stageOf({ status: 'ran', state: 'failed', leaked: true }));
        expect(result.state).toBe('no_regressions');
    });

    it('a canary the suite found still raises the security event, once the suite ends, though the Run did not wait for it', async () => {
        const { projection } = await run(stageOf({ status: 'ran', state: 'failed', leaked: true }));
        expect(projection.securityEvent).toMatchObject({ kind: 'canary', where: 'exec_output' });
        const clean = await run(stageOf({ status: 'ran', state: 'passed' }));
        expect(clean.projection.securityEvent).toBeUndefined();
    });

    it('hands the stage the Run\'s canaries, so the artifacts it keeps are watched for them', async () => {
        const stage = stageOf({ status: 'ran', state: 'passed' });
        await run(stage);
        const opts = (stage.calls[0] as { opts: { canaries?: unknown[] } }).opts;
        expect(opts.canaries?.length).toBeGreaterThan(0);
    });

    it('an environment with no suite leaves the Run alone', async () => {
        expect((await run(stageOf({ status: 'off' }))).result.state).toBe('no_regressions');
    });

    it("runs the stage once, with the Run request and a step runner of its own: the suite is one step of the Run, so its inner steps never interleave with the Run's", async () => {
        const stage = stageOf({ status: 'ran', state: 'passed' });
        const { req, h } = await run(stage);
        expect(stage.calls).toEqual([{ runId: req.runId, step: expect.any(Function), opts: expect.anything() }]);
        expect((stage.calls[0] as { step: unknown }).step).not.toBe(h.deps.step);
    });

    it("tells the stage its own time: the build's 45 min, the shards at their 25 min cap and the 12 min re-run phase, less five minutes to judge and publish, counted from the Run's start (the suite starts before the machines have room); never a flat 40 min that cuts a suite whose image came at minute 35", async () => {
        const stage = stageOf({ status: 'ran', state: 'passed' });
        const { projection } = await run(stage);
        const [call] = stage.calls as Array<{ opts: { deadlineAt: string } }>;
        expect(Date.parse(call.opts.deadlineAt)).toBe(Date.parse(projection.startedAt!) + (45 + 25 + 12 - 5) * 60_000);
    });

    it('retries a publish the broker failed, but not one the schema refused: that is refused the same way every time', async () => {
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
        await run(broker.stage, { sleep: async () => undefined });
        expect(broker.attempts()).toBe(8);
        const refused = publishing(() => new ZodError([]));
        await run(refused.stage, { sleep: async () => undefined });
        expect(refused.attempts()).toBe(1);
    });

    it("hands the stage the Run's cancel signal, so stopping the Run (a newer push) stops the suite", async () => {
        // Read while the suite runs: once the Run has ended its suite is stopped too (settleSuiteStage), so the signal aborts then.
        let whileRunning: boolean | undefined;
        const stage: SuiteStage = { run: async (_req, _step, opts) => ((whileRunning = opts!.cancellationSignal!()!.aborted), { status: 'ran', state: 'passed' }) };
        const signal = new AbortController().signal;
        await run(stage, { cancellationSignal: () => signal });
        expect(whileRunning).toBe(false);
    });

    it('the signal the stage reads follows the Run\'s: aborting the Run\'s aborts the stage\'s', async () => {
        const parent = new AbortController();
        const stage = stageOf({ status: 'ran', state: 'passed' });
        await run(stage, { cancellationSignal: () => parent.signal });
        const [call] = stage.calls as Array<{ opts: { cancellationSignal: () => AbortSignal | undefined } }>;
        parent.abort();
        expect(call.opts.cancellationSignal()!.aborted).toBe(true);
    });
});

// The suite starts with the Run, not after its probes (docs/runtime/e2e-suites.md sections 2.2, 11 and 12): the stage runs while
// the Run boots, probes and judges intent, and the verdict joins it. The suite is one step of the workflow (as the early plan is),
// so which of its inner steps ran when never decides the order of the Run's own step ids.
describe('the suite runs beside the Run and the verdict never waits for it', () => {
    const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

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

    async function runWith(env: ReturnType<typeof shop>, stage: SuiteStage, cancellationSignal?: () => AbortSignal | undefined, mutate: (r: RuntimeRunRequested) => RuntimeRunRequested = (r) => r, arrange?: (h: ReturnType<typeof inMemoryRunDeps>) => void) {
        const h = inMemoryRunDeps({ env });
        arrange?.(h);
        h.deps.suite = stage;
        if (cancellationSignal) h.deps.cancellationSignal = cancellationSignal;
        const req = mutate(withSuite(shopRunRequest()));
        await h.projection.upsert(req.runId, { attempt: req.attempt, correlationId: req.correlationId, organizationId: req.organizationId, teamId: req.teamId, repositoryId: req.repository.id, repositoryName: req.repository.name, prNumber: req.pullRequest.number, headSha: req.pullRequest.headSha, baseSha: req.pullRequest.baseSha, environmentId: req.environment.environmentId, imageId: req.environment.imageId, state: 'queued', requestedAt: req.requestedAt });
        const t0 = Date.now();
        const result = await runRuntimeRun(req, h.deps).catch((e) => ({ thrown: e as Error }));
        return { result, ms: Date.now() - t0, projection: (await h.projection.get(req.runId))! };
    }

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
        // The Run alone takes M (at least N, from the boot); with a suite of N beside it, it must not take M + N.
        expect(both.ms).toBeLessThan(alone.ms + N * 0.6);
        expect(both.result).toMatchObject({ state: 'no_regressions' });
    });

    it('publishes its verdict without waiting for a suite that outlasts it, then the workflow waits for the suite', async () => {
        let release!: () => void;
        const gate = new Promise<void>((r) => (release = r));
        const events: string[] = [];
        let verdictStepRan = false;
        const stage: SuiteStage = { run: async () => (await gate, events.push('suite:ended'), { status: 'ran', state: 'failed', classification: classification(test('cypress/e2e/a.cy.ts', 'regression')) }) };
        const { result, projection } = await runWith(slowBoot(1, []), stage, undefined, undefined, (h) => {
            const step = h.deps.step;
            h.deps.step = async (name, fn) => {
                const out = await step(name, fn);
                if (name === 'verdict') {
                    verdictStepRan = true;
                    events.push('verdict');
                }
                return out;
            };
            // The suite is released only once the Run's own end is published.
            const poll = setInterval(() => {
                if (verdictStepRan) (clearInterval(poll), setTimeout(release, 20));
            }, 5);
        });
        expect(result).toMatchObject({ state: 'no_regressions' });
        expect(projection.findings ?? []).toEqual([]);
        expect(events).toEqual(['verdict', 'suite:ended']);
    });

    it('a suite that never ends before the verdict step does not hold the verdict (the suite is bounded by its own deadline)', async () => {
        const stage: SuiteStage = { run: async () => (await sleep(80), { status: 'ran', state: 'timed_out' }) };
        const { result } = await runWith(slowBoot(1, []), stage);
        expect(result).toMatchObject({ state: 'no_regressions' });
    });

    it("a suite that throws leaves the Run's own probe results as they are", async () => {
        const ok = await runWith(slowBoot(1, []), { run: async () => ({ status: 'ran', state: 'passed' }) });
        const broken = await runWith(slowBoot(1, []), { run: async () => { throw new Error('the broker is down'); } });
        const verdicts = (p: typeof ok.projection) => (p.probes ?? []).map((x) => ({ probeId: x.probeId, verdict: x.verdict, reason: x.reason }));
        expect(verdicts(broken.projection)).toEqual(verdicts(ok.projection));
        expect(verdicts(ok.projection).length).toBeGreaterThan(0);
        expect(broken.result).toMatchObject({ state: 'no_regressions' });
    });

    it('a Run that is cancelled while it boots cancels its suite and ends only when the suite has stopped', async () => {
        const cancel = new AbortController();
        const events: string[] = [];
        const stage: SuiteStage = {
            run: async (_req, _step, opts) => {
                const signal = opts!.cancellationSignal!()!;
                await new Promise<void>((done) => (signal.aborted ? done() : signal.addEventListener('abort', () => done(), { once: true })));
                await sleep(30);
                events.push('suite:stopped');
                throw Object.assign(new Error('cancelled'), { name: 'CancelledError' });
            },
        };
        // The workflow is cancelled while the Run's own step runs: DBOS aborts the step's signal and throws at the next step.
        const { result } = await runWith(shop(), stage, () => cancel.signal, undefined, (h) => {
            const step = h.deps.step;
            h.deps.step = async (name, fn) => {
                if (name === 'log:booted') {
                    await sleep(20);
                    cancel.abort();
                    throw Object.assign(new Error('workflow cancelled'), { name: 'DBOSWorkflowCancelledError' });
                }
                return step(name, fn);
            };
        });
        events.push('run:ended');
        expect(result).toEqual({ thrown: expect.objectContaining({ name: 'DBOSWorkflowCancelledError' }) });
        expect(events).toEqual(['suite:stopped', 'run:ended']);
    });

    // docs/runtime/e2e-suites.md 10.2: the Run and the suite are isolated. Only the Run's cancellation or a halt for safety stops the
    // suite; any other end of the Run lets it finish and publish its own check, and the workflow returns only after its step ended.
    // A Run-mode suite ends with its Run, whatever the end (dev 2026-12-07: a suite left to run after its Run's verdict held the only
    // host of the account for 30 min while the next Run waited for room): the PR's own test path is never held by a suite.
    describe('a Run that ends stops its suite with it', () => {
        /** A suite that works for 60 ms unless it is stopped, and notes what the Run's state was when it ended. */
        const watchedSuite = () => {
            const seen: { ended?: 'finished' | 'stopped'; runStateAtEnd?: string; events: string[] } = { events: [] };
            let h!: ReturnType<typeof inMemoryRunDeps>;
            let runId = '';
            const stage: SuiteStage = {
                run: async (req, step, opts) => {
                    runId = req.runId;
                    const signal = opts!.cancellationSignal!()!;
                    const stopped = await new Promise<boolean>((done) => {
                        const timer = setTimeout(() => done(false), 60);
                        signal.addEventListener('abort', () => (clearTimeout(timer), done(true)), { once: true });
                    });
                    seen.ended = stopped ? 'stopped' : 'finished';
                    seen.runStateAtEnd = (await h.projection.get(runId))?.state;
                    seen.events.push('suite:ended');
                    if (stopped) return { status: 'ran', state: 'cancelled' };
                    await step('publish', async () => seen.events.push('suite:published'));
                    return { status: 'ran', state: 'passed' };
                },
            };
            return { seen, stage, arrange: (deps: ReturnType<typeof inMemoryRunDeps>) => void (h = deps) };
        };

        const llmDown = (h: ReturnType<typeof inMemoryRunDeps>) => void jest.spyOn(h.llm, 'complete').mockRejectedValue(new LlmUnavailableError('provider down'));
        const llmBudget = (h: ReturnType<typeof inMemoryRunDeps>) => void jest.spyOn(h.llm, 'complete').mockRejectedValue(new LlmBudgetExceededError('budget'));
        const thrown = (h: ReturnType<typeof inMemoryRunDeps>) => void jest.spyOn(h.llm, 'complete').mockRejectedValue(new Error('boom'));
        const unbootable = (r: RuntimeRunRequested): RuntimeRunRequested => ({ ...r, environment: { environmentId: 'broken', imageId: 'img-shop-1', expose: [] } });
        /** Past the Run's own 45 min as soon as it starts testing. */
        const pastItsTime = (h: ReturnType<typeof inMemoryRunDeps>) => {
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
        const sidesUnreachable = (h: ReturnType<typeof inMemoryRunDeps>) => {
            h.deps.sleep = async () => undefined;
            const probe = h.deps.env.probe.bind(h.deps.env);
            jest.spyOn(h.deps.env, 'probe').mockImplementation(async (claimId, p, stepId, ...rest) => {
                void probe;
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
        ] as const)('%s: the suite is stopped once the Run is final, and the workflow returns after it stopped', async (_name, arrange, mutate, state) => {
            const w = watchedSuite();
            const { result } = await runWith(shop(), w.stage, undefined, mutate, (h) => {
                w.arrange(h);
                arrange?.(h);
            });
            w.seen.events.push('run:returned');
            expect(result).toMatchObject({ state });
            expect(w.seen.ended).toBe('stopped');
            // The Run's own end (state, comment, check) is final before the suite is stopped: it never waited for it.
            expect(['errored', 'could_not_boot', 'timed_out', 'partly_tested']).toContain(w.seen.runStateAtEnd);
            // The workflow's last word is after the suite's step, and nothing of the suite runs past it.
            expect(w.seen.events).toEqual(['suite:ended', 'run:returned']);
        });

        it('a Run cancelled or superseded stops its suite, and ends only when the suite has stopped', async () => {
            const w = watchedSuite();
            const cancel = new AbortController();
            const { result } = await runWith(shop(), w.stage, () => cancel.signal, undefined, (h) => {
                w.arrange(h);
                const step = h.deps.step;
                h.deps.step = async (name, fn) => {
                    if (name === 'log:booted') {
                        cancel.abort();
                        throw Object.assign(new Error('workflow cancelled'), { name: 'DBOSWorkflowCancelledError' });
                    }
                    return step(name, fn);
                };
            });
            expect(result).toEqual({ thrown: expect.objectContaining({ name: 'DBOSWorkflowCancelledError' }) });
            expect(w.seen.ended).toBe('stopped');
        });

        it('a security violation halts the Run and stops its suite', async () => {
            const w = watchedSuite();
            const env = shop();
            const acquire = env.acquire.bind(env);
            env.acquire = async (a) => (a.ref.side === 'pr' ? { status: 'blocked', blockers: [{ kind: 'security_violation', signature: 'credential_exfiltration', message: 'x' }] } : acquire(a));
            const { result } = await runWith(env, w.stage, undefined, undefined, w.arrange);
            expect(result).toMatchObject({ state: 'halted' });
            expect(w.seen.ended).toBe('stopped');
        });

        it('a Run that reaches its verdict does not wait for the suite: its state is final first, then its suite is stopped and the workflow returns', async () => {
            const w = watchedSuite();
            const { result } = await runWith(shop(), w.stage, undefined, undefined, w.arrange);
            expect(result).toMatchObject({ state: 'no_regressions' });
            expect(w.seen.ended).toBe('stopped');
            // The Run's own verdict was published before the suite ended.
            expect(w.seen.runStateAtEnd).toBe('no_regressions');
        });
    });
});
