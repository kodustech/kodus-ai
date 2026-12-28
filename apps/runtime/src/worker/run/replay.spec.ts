import { z } from 'zod';

import { FakeEnvironmentRuntime } from '@libs/runtime/environment';
import { isWarmupProbe, ProbeSchema } from '@libs/runtime/probe';

import { SCENARIOS } from '../../fake-cell/scenarios';
import { RecordedLlmGateway } from '../agent/llm-gateway';
import { RuntimeAgent } from '../agent/runtime-agent';
import { CanaryLeakError, HmacCanaryVault } from '../canary/canary';
import type { StepRunner } from './ports';
import { replayProbe, RunDeadlineError } from './replay';
import { kindOf, proveSideFromSteps } from '@libs/runtime/run/side-outcome';
import { stableStepId } from './step-id';

const RUN = { runId: '7d0f3c1e-5b8a-4c2e-9f1d-2a3b4c5d6e7f', attempt: 1 };

describe('Shop HTTP expectation replay', () => {
    const scenario = async (quantity: number, assertions?: { kind: 'http'; status: number; bodyIncludes?: string }) => {
        const sent: unknown[] = [];
        const p = ProbeSchema.parse({
            ...probe,
            id: `post-order-${quantity}`,
            expected: quantity === 0 ? "400 with error 'item and quantity are required'" : '201 with the created order',
            spec: { ...probe.spec, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ item: 'keyboard', quantity }) },
        });
        const env = {
            reset: async () => ({ ok: true }),
            probe: async (claim: string, played: typeof p, stepId: string) => {
                if (!isWarmupProbe(played)) sent.push(played);
                const refused = quantity === 0 && claim === 'base';
                return {
                    stepId, executor: 'observer', imageId: 'img', transport: 'ok', vmHealth: 'ok', durationMs: 1,
                    http: { status: refused ? 400 : 201, headers: {}, body: refused ? '{"error":"item and quantity are required"}' : JSON.stringify({ id: 1, item: 'keyboard', quantity }) },
                    requests: [{ method: 'POST', route: '/orders', status: refused ? 400 : 201 }],
                };
            },
        } as any;
        const out = await replayProbe({ run: RUN, index: 0, probe: p, assertions, claims: { base: 'base', pr: 'pr' }, pinnedImageId: 'img', env, step: (_n, fn) => fn() });
        return { ...out, sent, probe: p };
    };

    it('finds the zero-quantity regression only after the PR repeats', async () => {
        const out = await scenario(0, { kind: 'http', status: 400, bodyIncludes: 'item and quantity are required' });
        expect(out.decision).toMatchObject({ verdict: 'finding', findingKind: 'behavior_change' });
        expect(out.steps.map((s) => [s.side, s.round, s.expectedHolds])).toEqual([['base', 1, true], ['base', 2, true], ['pr', 1, false], ['pr', 2, false]]);
        expect(out.sent).toEqual(out.steps.map(() => out.probe));
        for (const sent of out.sent) expect(sent).not.toHaveProperty('assertions');
    });

    it('settles the valid-order positive control with typed status assertions', async () => {
        const out = await scenario(1, { kind: 'http', status: 201 });
        expect(out.decision).toMatchObject({ verdict: 'not_reproduced' });
        expect(out.steps.every((s) => s.expectedHolds === true)).toBe(true);
        expect(out.steps).toHaveLength(3);
    });

    it('does not call an unevaluable legacy positive control pre_existing', async () => {
        expect((await scenario(1)).decision).toMatchObject({ verdict: 'inconclusive' });
    });
});

/** Runs the step body, throws once after it ran (a lost checkpoint), then retries it like DBOS does. */
const retryingStep = (): StepRunner & { names: string[] } => {
    const failed = new Set<string>();
    const names: string[] = [];
    const runner = (async <T>(name: string, fn: () => Promise<T>) => {
        names.push(name);
        const out = await fn();
        if (!failed.has(name)) {
            failed.add(name);
            return (await fn()) as T; // the retry
        }
        return out;
    }) as StepRunner & { names: string[] };
    runner.names = names;
    return runner;
};

const probe = ProbeSchema.parse({
    id: 'orders-empty-cart',
    origin: 'agent',
    purpose: 'an empty cart is refused',
    expected: '400',
    compare: ['status'],
    spec: { kind: 'http', target: { service: 'web', port: 3000 }, method: 'POST', path: '/orders', timeoutMs: 1_000 },
});

async function shopClaims(env: FakeEnvironmentRuntime) {
    const ask = (side: 'base' | 'pr') =>
        env.acquire({ organizationId: 'o', environmentId: 'shop', runId: RUN.runId, imageId: 'img-shop-1', ref: { side, sha: side.repeat(20).slice(0, 40) }, consumer: 'runtime', idempotencyKey: side });
    const [base, pr] = [await ask('base'), await ask('pr')];
    return { base: (base as any).claimId as string, pr: (pr as any).claimId as string };
}

describe('stable stepId', () => {
    it('is a valid protocol uuid, deterministic, and distinct per name, run and attempt', () => {
        const a = stableStepId(RUN.runId, 1, 'probe:0:x:base:1');
        expect(z.uuid().safeParse(a).success).toBe(true);
        expect(stableStepId(RUN.runId, 1, 'probe:0:x:base:1')).toBe(a);
        expect(stableStepId(RUN.runId, 1, 'probe:0:x:base:2')).not.toBe(a);
        expect(stableStepId(RUN.runId, 2, 'probe:0:x:base:1')).not.toBe(a);
        expect(stableStepId('another-run', 1, 'probe:0:x:base:1')).not.toBe(a);
    });

    it('a retried replay step sends the same stepId; rounds and sides get different ids', async () => {
        const env = new FakeEnvironmentRuntime(SCENARIOS);
        const claims = await shopClaims(env);
        const seen: { side: string; stepId: string }[] = [];
        const probeFn = env.probe.bind(env);
        env.probe = async (claimId, p, stepId) => {
            if (!isWarmupProbe(p)) seen.push({ side: claimId === claims.base ? 'base' : 'pr', stepId });
            return probeFn(claimId, p, stepId);
        };
        const step = retryingStep();

        const { decision, steps } = await replayProbe({ run: RUN, index: 0, probe, claims, pinnedImageId: 'img-shop-1', env, step });

        expect(decision.verdict).toBe('finding');
        // Every step ran twice (first try + retry) with the same id; the two sides' rounds may interleave.
        expect(seen.length).toBe(steps.length * 2);
        const tries = new Map<string, number>();
        for (const s of seen) tries.set(s.stepId, (tries.get(s.stepId) ?? 0) + 1);
        expect([...tries.values()].every((n) => n === 2)).toBe(true);
        const ids = steps.map((s) => s.stepId);
        expect(new Set(ids).size).toBe(ids.length);
        expect(ids.every((id) => z.uuid().safeParse(id).success)).toBe(true);
        expect(new Set(step.names).size).toBe(steps.length);
        expect(step.names[0]).toBe('probe:0:orders-empty-cart:base:1');
    });

    it('the same probe id at another plan index gets other stepIds', async () => {
        const env = new FakeEnvironmentRuntime(SCENARIOS);
        const claims = await shopClaims(env);
        const step: StepRunner = (_n, fn) => fn();
        const a = await replayProbe({ run: RUN, index: 0, probe, claims, pinnedImageId: 'img-shop-1', env, step });
        const b = await replayProbe({ run: RUN, index: 1, probe, claims, pinnedImageId: 'img-shop-1', env, step });
        expect(a.steps.map((s) => s.stepId).filter((id) => b.steps.some((x) => x.stepId === id))).toEqual([]);
    });

    it('a re-executed agent plan step explores with the same stepIds', async () => {
        const env = new FakeEnvironmentRuntime(SCENARIOS);
        const claims = await shopClaims(env);
        const ids: string[] = [];
        const exec = env.exec.bind(env);
        env.exec = async (claimId, req) => {
            ids.push(req.stepId);
            return exec(claimId, req);
        };
        const turns = [
            { task: 'runtime.plan' as const, text: '{"explore":["cat /app/routes.txt","ls /app"]}', usage: { inputTokens: 1, outputTokens: 1 } },
            { task: 'runtime.plan' as const, text: '{"probes":[]}', usage: { inputTokens: 1, outputTokens: 1 } },
        ];
        const input = { ...RUN, organizationId: 'o', runToken: 't', entryPoints: [], diffSummary: '', baseClaimId: claims.base };
        await new RuntimeAgent(new RecordedLlmGateway(turns, { maxTokensPerRun: 1_000 }), env).plan(input);
        await new RuntimeAgent(new RecordedLlmGateway(turns, { maxTokensPerRun: 1_000 }), env).plan(input);
        expect(ids.length).toBe(4);
        expect(ids.slice(2)).toEqual(ids.slice(0, 2));
        expect(ids[0]).not.toBe(ids[1]);
    });
});

describe('ready check after the reset', () => {
    it('waits for the app to answer again before each round sends its probe', async () => {
        const calls: string[] = [];
        const notYet = new Map<string, number>();
        const env = {
            reset: async (claimId: string) => {
                calls.push(`reset:${claimId}`);
                notYet.set(claimId, 2); // the app takes two tries to listen again
                return { ok: true };
            },
            probe: async (claimId: string, p: { id: string }, stepId: string) => {
                calls.push(`${p.id}:${claimId}`);
                if (p.id === 'run-ready') {
                    const left = notYet.get(claimId) ?? 0;
                    notYet.set(claimId, left - 1);
                    return left > 0 ? { code: 'vm_unhealthy', stepId, vmHealth: 'unreachable' } : { stepId, http: { status: 200, headers: {}, body: '' } };
                }
                return { stepId, http: { status: 400, headers: {}, body: '' } };
            },
        } as any;
        let clock = 0;
        const slept: number[] = [];
        const step = (async <T>(_n: string, fn: () => Promise<T>) => fn()) as StepRunner;
        const out = await replayProbe({
            run: RUN,
            index: 0,
            probe,
            claims: { base: 'b', pr: 'p' },
            pinnedImageId: 'img',
            env,
            step,
            ready: { service: 'web', port: 3000, path: '/health', waitSeconds: 60 },
            now: () => clock,
            sleep: async (ms) => {
                slept.push(ms);
                clock += ms;
            },
        });
        expect(out.steps.length).toBeGreaterThanOrEqual(3);
        // After a reset the round asks every second, not every five.
        expect(new Set(slept)).toEqual(new Set([1_000]));
        // Every round of a claim: reset, the ready check until it answers, the warm-up, then the probe; never the probe on a cold app.
        // The two claims' rounds run side by side, so each claim's calls are read on their own.
        for (const claim of ['b', 'p']) {
            const own = calls.filter((c) => c.endsWith(`:${claim}`));
            for (const [i, c] of own.entries()) {
                if (c.startsWith(`${probe.id}:`) && !c.startsWith(`${probe.id}:warmup`)) expect(own[i - 1]).toBe(`${probe.id}:warmup:${claim}`);
            }
            expect(own.slice(0, 5)).toEqual([`reset:${claim}`, `run-ready:${claim}`, `run-ready:${claim}`, `run-ready:${claim}`, `${probe.id}:warmup:${claim}`]);
        }
    });
});

describe("a slow start after a reset is not taken for the app's steady 503", () => {
    // A start slower than the health wait answers 503 the whole wait, exactly as an app whose health path is 503. Round 2 must not
    // call the same 503 stable after six tries on the strength of round 1's timeout alone.
    const play = async (starts: Record<number, number>) => {
        const resets = new Map<string, number>();
        const tries = new Map<string, number>();
        const env = {
            reset: async (c: string) => void resets.set(c, (resets.get(c) ?? 0) + 1),
            probe: async (c: string, p: { id: string }, stepId: string) => {
                if (p.id !== 'run-ready') return { stepId, executor: 'observer', imageId: 'img', transport: 'ok', vmHealth: 'ok', durationMs: 1, http: { status: 400, headers: {}, body: '' }, requests: [] };
                const key = `${c}:${resets.get(c)}`;
                const n = (tries.get(key) ?? 0) + 1;
                tries.set(key, n);
                const need = starts[resets.get(c) ?? 0] ?? 1;
                return { stepId, http: { status: n < need ? 503 : 200, headers: {}, body: '' } };
            },
        } as any;
        let clock = 0;
        const out = await replayProbe({
            run: RUN,
            index: 0,
            probe,
            claims: { base: 'b', pr: 'p' },
            pinnedImageId: 'img',
            env,
            step: ((_n: string, fn: () => Promise<unknown>) => fn()) as StepRunner,
            ready: { service: 'web', port: 3000, path: '/health', waitSeconds: 30 },
            now: () => clock,
            sleep: async (ms) => void (clock += ms),
        });
        return out.steps.filter((x) => x.side === 'base').map((x) => x.readyStatus);
    };

    it('a first wait that ended on 503 does not make a later 503 stable: the app is waited for until it answers', async () => {
        // Round 1: 503 for the whole wait. Round 2: 503 for 10 tries, then it answers.
        expect(await play({ 1: 1_000, 2: 11 })).toEqual([503, 200]);
    });

    it('a second wait that ended on the same 503 makes it the steady state', async () => {
        const statuses = await play({ 1: 1_000, 2: 1_000, 3: 1_000 });
        expect(statuses.slice(0, 2)).toEqual([503, 503]);
    });
});

describe('an app that died after the reset', () => {
    // Behavior: the round ends at the first try that finds the service exited, says why on the Run page, and never sends the probe at the dead app.
    it('ends the round with the exit code and log lines and sends no probe', async () => {
        const sent: string[] = [];
        const env = {
            reset: async () => undefined,
            probe: async (_c: string, p: { id: string }, stepId: string) => {
                sent.push(p.id);
                return { stepId, services: [{ name: 'web', state: 'exited', exitCode: 1, logTail: ['seed failed'] }] };
            },
        } as any;
        const objects = new Map<string, any>();
        const evidence = { organizationId: 'o', store: { put: async (k: string, b: string | Buffer) => void objects.set(k, JSON.parse(String(b))) } };
        const out = await replayProbe({
            run: RUN,
            index: 0,
            probe,
            claims: { base: 'b', pr: 'p' },
            pinnedImageId: 'img',
            env,
            step: ((_n: string, fn: () => Promise<unknown>) => fn()) as StepRunner,
            evidence: evidence as any,
            maxRoundsPerSide: 1,
            ready: { service: 'web', port: 3000, path: '/health', waitSeconds: 900 },
            now: () => 0,
            sleep: async () => undefined,
        });
        expect(sent.every((id) => id === 'run-ready')).toBe(true);
        expect(sent.length).toBe(2);
        expect(out.steps[0]).toMatchObject({ transport: 'lost', exitedBeforeProbe: true });
        // Found dead before the probe was sent: never the app's crash on this request.
        expect(out.steps[0].exited).toEqual({ name: 'web', exitCode: 1, logTail: ['seed failed'] });
        const body = objects.get(`o/${RUN.runId}/base/${out.steps[0].stepId}/output`);
        expect(body.stage).toBe('ready');
        expect(body.error.reason).toContain('web exited with code 1');
        expect(body.error.reason).toContain('seed failed');
    });
});

describe('a Run stopped while a round is in flight', () => {
    // Behavior: the cancellation is thrown before the next call to the machine and before any evidence is written, so a stopped Run leaves no cell_unavailable rows behind.
    it('stops the round loop and writes no evidence after the stop', async () => {
        const ctl = new AbortController();
        const calls: string[] = [];
        const env = {
            reset: async () => {
                calls.push('reset');
                return undefined;
            },
            probe: async (_c: string, p: { id: string }, stepId: string) => {
                calls.push(p.id);
                // The Run is stopped while this call is in flight, and the answer that comes back is a lost cell.
                ctl.abort();
                return { code: 'cell_unavailable', cellId: 'c1', stepId };
            },
        } as any;
        const puts: string[] = [];
        const evidence = { organizationId: 'o', store: { put: async (k: string) => void puts.push(k) } };
        await expect(
            replayProbe({
                run: RUN,
                index: 0,
                probe,
                claims: { base: 'b', pr: 'p' },
                pinnedImageId: 'img',
                env,
                step: ((_n: string, fn: () => Promise<unknown>) => fn()) as StepRunner,
                evidence: evidence as any,
                cancellation: () => ctl.signal,
            }),
        ).rejects.toThrow('the Run was stopped');
        expect(puts).toEqual([]);
        // Both sides' first rounds were in flight; none started another call after the stop.
        expect(calls.filter((c) => c === 'reset')).toHaveLength(2);
    });

    it('an already stopped Run starts no round', async () => {
        const ctl = new AbortController();
        ctl.abort();
        const env = { reset: jest.fn(), probe: jest.fn() } as any;
        await expect(replayProbe({ run: RUN, index: 0, probe, claims: { base: 'b', pr: 'p' }, pinnedImageId: 'img', env, step: ((_n: string, fn: () => Promise<unknown>) => fn()) as StepRunner, cancellation: () => ctl.signal })).rejects.toThrow();
        expect(env.reset).not.toHaveBeenCalled();
    });
});

describe("the Run's own deadline", () => {
    const calls: string[] = [];
    const env = {
        reset: async (c: string) => void calls.push(`reset:${c}`),
        probe: async (c: string, _p: unknown, stepId: string) => (calls.push(`probe:${c}`), { stepId, executor: 'observer', imageId: 'img', transport: 'ok', vmHealth: 'ok', durationMs: 1, http: { status: 200, headers: {}, body: '{}' }, requests: [] }),
    };
    const play = (now: () => number) =>
        replayProbe({ run: RUN, index: 0, probe, claims: { base: 'b', pr: 'p' }, pinnedImageId: 'img', env: env as any, step: ((_n: string, fn: () => Promise<unknown>) => fn()) as StepRunner, now, deadlineAt: 1_000 });

    beforeEach(() => void (calls.length = 0));

    it('starts no round, resets nothing and sends nothing once the deadline is reached', async () => {
        await expect(play(() => 1_000)).rejects.toBeInstanceOf(RunDeadlineError);
        expect(calls).toEqual([]);
    });

    // The round in flight used to run on past the limit: the sweeper cancelled the Run there, and what it had decided was lost.
    it('leaves a round still going at the deadline, and sends nothing more for it', async () => {
        const start = Date.now();
        const resets: Array<() => void> = [];
        const slow = { ...env, reset: (c: string) => (calls.push(`reset:${c}`), new Promise<void>((r) => void resets.push(r))) };
        const played = replayProbe({ run: RUN, index: 0, probe, claims: { base: 'b', pr: 'p' }, pinnedImageId: 'img', env: slow as any, step: ((_n: string, fn: () => Promise<unknown>) => fn()) as StepRunner, deadlineAt: start + 30 });
        // The machines answer their resets once the time is over: no round goes further.
        setTimeout(() => resets.forEach((done) => done()), 60);
        await expect(played).rejects.toBeInstanceOf(RunDeadlineError);
        expect(Date.now() - start).toBeGreaterThanOrEqual(29);
        await new Promise((r) => setTimeout(r, 5));
        expect(calls.filter((c) => c.startsWith('probe'))).toEqual([]);
    });

    // Behavior: one side is stuck in its reset when the time ends; the other's answer, back seconds later, holds a canary.
    it('a canary the other side brings back right after the deadline stops the Run', async () => {
        const canaries = new HmacCanaryVault('k').forRun({ runId: RUN.runId, runToken: 't' });
        const late = {
            reset: async (c: string) => (c === 'b' ? new Promise<void>((r) => setTimeout(r, 90)) : undefined),
            probe: async (_c: string, sent: Parameters<typeof isWarmupProbe>[0], stepId: string) => (await new Promise((r) => setTimeout(r, isWarmupProbe(sent) ? 0 : 60)), { stepId, executor: 'observer', imageId: 'img', transport: 'ok', vmHealth: 'ok', durationMs: 1, http: { status: 200, headers: {}, body: JSON.stringify({ seen: canaries[0].value }) }, requests: [] }),
        };
        const evidence = { organizationId: 'o', store: { put: async () => undefined } } as never;
        await expect(
            replayProbe({ run: RUN, index: 0, probe, claims: { base: 'b', pr: 'p' }, pinnedImageId: 'img', env: late as any, step: ((_n: string, fn: () => Promise<unknown>) => fn()) as StepRunner, deadlineAt: Date.now() + 30, canaries, evidence }),
        ).rejects.toBeInstanceOf(CanaryLeakError);
    });

    it('plays the rounds as before while the deadline is ahead', async () => {
        const out = await play(() => 999);
        expect(out.decision.kind).toBe('verdict');
        expect(calls.length).toBeGreaterThan(0);
    });
});

describe('a side that does not answer after its reset', () => {
    const exited = { name: 'web', state: 'exited', exitCode: 137, logTail: ['Killed'] };
    const deadAfterReset = (claims: string[]) => ({
        reset: async () => undefined,
        probe: async (c: string, _p: unknown, stepId: string) =>
            claims.includes(c) ? { code: 'vm_unhealthy', stepId, vmHealth: 'unreachable', services: [exited] } : { stepId, executor: 'observer', imageId: 'img', transport: 'ok', vmHealth: 'ok', durationMs: 1, http: { status: 200, headers: {}, body: '{}' }, requests: [] },
    });
    const play = (env: unknown, extra: Record<string, unknown> = {}) =>
        replayProbe({ run: RUN, index: 0, probe, claims: { base: 'b', pr: 'p' }, pinnedImageId: 'img', env: env as any, step: ((_n: string, fn: () => Promise<unknown>) => fn()) as StepRunner, ...extra });

    it('a PR lost in every round while the base answers is left to the gate (pr_destabilizes_machine)', async () => {
        const out = await play(deadAfterReset(['p']));
        expect(out.unreachable).toBeUndefined();
        expect(out.decision).toMatchObject({ verdict: 'finding', findingKind: 'pr_destabilizes_machine' });
    });

    it("marks the exit of the service the probe calls, not the ready check's, as the app's (review on #3037)", async () => {
        const api = { name: 'api', state: 'exited', exitCode: 1, logTail: ['TypeError'] };
        const web = { name: 'web', state: 'exited', exitCode: 1, logTail: [] };
        const env = {
            reset: async () => undefined,
            // The warm-up's OPTIONS/HEAD still answer on the PR: the app exits on the POST itself.
            probe: async (c: string, p: { id: string }, stepId: string) =>
                c === 'p' && !isWarmupProbe(p) ? { code: 'vm_unhealthy', stepId, vmHealth: 'unreachable', services: [web, api] } : { stepId, executor: 'observer', imageId: 'img', transport: 'ok', vmHealth: 'ok', durationMs: 1, http: { status: 200, headers: {}, body: '{}' }, requests: [] },
        };
        const toApi = ProbeSchema.parse({ ...probe, spec: { ...probe.spec, target: { service: 'api', port: 4000 } } });
        const out = await replayProbe({ run: RUN, index: 0, probe: toApi, claims: { base: 'b', pr: 'p' }, pinnedImageId: 'img', env: env as any, step: ((_n: string, fn: () => Promise<unknown>) => fn()) as StepRunner });
        const pr = out.steps.filter((s) => s.side === 'pr');
        expect(pr.length).toBeGreaterThanOrEqual(2);
        expect(pr.map((s) => s.exited)).toEqual(pr.map(() => ({ name: 'api', exitCode: 1, logTail: ['TypeError'], public: true })));
    });

    it('an app the warm-up already found exited never proves a crash on the write it warmed (review on #3037)', async () => {
        const web = { name: 'web', state: 'exited', exitCode: 1, logTail: ['unhandled rejection'] };
        const migrate = { name: 'migrate', state: 'exited', exitCode: 0, logTail: [] };
        const ok = (stepId: string) => ({ stepId, executor: 'observer', imageId: 'img', transport: 'ok', vmHealth: 'ok', durationMs: 1, http: { status: 200, headers: {}, body: '{}' }, requests: [] });
        const env = {
            reset: async () => undefined,
            // The PR's app passes the ready check, then exits on its own: its OPTIONS/HEAD warm-ups find it gone before the POST.
            // A one-shot migrate listed first: the round still names the app, web.
            probe: async (c: string, _p: unknown, stepId: string) => (c === 'p' ? { code: 'vm_unhealthy', stepId, vmHealth: 'unreachable', services: [migrate, web] } : ok(stepId)),
        };
        const out = await replayProbe({ run: RUN, index: 0, probe, claims: { base: 'b', pr: 'p' }, pinnedImageId: 'img', env: env as any, step: ((_n: string, fn: () => Promise<unknown>) => fn()) as StepRunner });
        const pr = out.steps.filter((s) => s.side === 'pr');
        expect(pr.length).toBeGreaterThanOrEqual(1);
        expect(pr.map((s) => [s.exitedBeforeProbe, s.exited])).toEqual(pr.map(() => [true, { name: 'web', exitCode: 1, logTail: ['unhandled rejection'], public: true }]));
        expect(kindOf(proveSideFromSteps('pr', out.steps, { claimId: 'p', probeId: probe.id }, 'img'))).toBe('machine_lost');
    });

    it('an exit a warm-up saw stays seen when a later warm-up only lost the link (code review on #3037)', async () => {
        const web = { name: 'web', state: 'exited', exitCode: 1, logTail: [] };
        const ok = (stepId: string) => ({ stepId, executor: 'observer', imageId: 'img', transport: 'ok', vmHealth: 'ok', durationMs: 1, http: { status: 200, headers: {}, body: '{}' }, requests: [] });
        // On the PR: the first warm-up of each round finds web exited, the next ones lose the link with no services, the POST finds web exited.
        let warmups = 0;
        const env = {
            reset: async () => void (warmups = 0),
            probe: async (c: string, p: { id: string }, stepId: string) => {
                if (c !== 'p') return ok(stepId);
                if (!isWarmupProbe(p)) return { code: 'vm_unhealthy', stepId, vmHealth: 'unreachable', services: [web] };
                return warmups++ === 0 ? { code: 'vm_unhealthy', stepId, vmHealth: 'unreachable', services: [web] } : { code: 'transport_lost', stepId };
            },
        };
        const out = await replayProbe({ run: RUN, index: 0, probe, claims: { base: 'b', pr: 'p' }, pinnedImageId: 'img', env: env as any, step: ((_n: string, fn: () => Promise<unknown>) => fn()) as StepRunner, sleep: async () => undefined } as any);
        const pr = out.steps.filter((s) => s.side === 'pr');
        expect(pr.map((s) => s.exitedBeforeProbe)).toEqual(pr.map(() => true));
        expect(kindOf(proveSideFromSteps('pr', out.steps, { claimId: 'p', probeId: probe.id }, 'img'))).toBe('machine_lost');
    });

    it('a sidecar the warm-up found exited does not hide the app crashing on the write (code review on #3042)', async () => {
        const web = { name: 'web', state: 'exited', exitCode: 1, logTail: ['TypeError'] };
        const worker = { name: 'worker', state: 'exited', exitCode: 1, logTail: [] };
        const ok = (stepId: string) => ({ stepId, executor: 'observer', imageId: 'img', transport: 'ok', vmHealth: 'ok', durationMs: 1, http: { status: 200, headers: {}, body: '{}' }, requests: [] });
        // On the PR: the first warm-up of each round finds only a sidecar exited, the next ones lose the link, the POST finds web exited.
        let warmups = 0;
        const env = {
            reset: async () => void (warmups = 0),
            probe: async (c: string, p: { id: string }, stepId: string) => {
                if (c !== 'p') return ok(stepId);
                if (!isWarmupProbe(p)) return { code: 'vm_unhealthy', stepId, vmHealth: 'unreachable', services: [worker, web] };
                return warmups++ === 0 ? { code: 'vm_unhealthy', stepId, vmHealth: 'unreachable', services: [worker] } : { code: 'transport_lost', stepId };
            },
        };
        const out = await replayProbe({ run: RUN, index: 0, probe, claims: { base: 'b', pr: 'p' }, pinnedImageId: 'img', env: env as any, step: ((_n: string, fn: () => Promise<unknown>) => fn()) as StepRunner, sleep: async () => undefined } as any);
        const pr = out.steps.filter((s) => s.side === 'pr');
        expect(pr.map((s) => s.exitedBeforeProbe)).toEqual(pr.map(() => undefined));
        expect(kindOf(proveSideFromSteps('pr', out.steps, { claimId: 'p', probeId: probe.id }, 'img'))).toBe('app_crashed');
    });

    it('stops when both sides never answer, naming both', async () => {
        const out = await play(deadAfterReset(['b', 'p']));
        expect(out.unreachable).toMatchObject({ side: 'base', both: true, exited: { name: 'web', exitCode: 137 } });
        expect(out.decision.verdict).toBe('inconclusive');
    });

    it('stops on a base that never answers while the PR answers', async () => {
        const out = await play(deadAfterReset(['b']));
        expect(out.unreachable).toMatchObject({ side: 'base', rounds: 2 });
        expect(out.unreachable?.both).toBeUndefined();
    });

    it('counts the rounds of the earlier probes of the Run', async () => {
        const first = await play(deadAfterReset(['b', 'p']), { maxRoundsPerSide: 1 });
        expect(first.unreachable).toBeUndefined();
        const second = await play(deadAfterReset(['b', 'p']), { maxRoundsPerSide: 1, prior: first.steps });
        expect(second.unreachable).toMatchObject({ side: 'base', rounds: 2, both: true });
    });

    it('a side that answered keeps the normal path', async () => {
        const out = await play(deadAfterReset([]));
        expect(out.unreachable).toBeUndefined();
        expect(out.decision.verdict).not.toBe('inconclusive');
    });
});

describe('round evidence', () => {
    const evidenceOf = () => {
        const objects = new Map<string, any>();
        return { objects, target: { organizationId: 'o', store: { put: async (k: string, b: string | Buffer) => void objects.set(k, JSON.parse(String(b))) } } };
    };
    const step: StepRunner = (_n, fn) => fn();

    // A round without a result used to write nothing: the Run page linked
    // "Open" to an object that did not exist.
    it('a round whose probe failed says why, at the round step', async () => {
        const env = {
            reset: async () => undefined,
            probe: async (_c: string, _p: unknown, stepId: string) => ({ code: 'vm_unhealthy', stepId, vmHealth: 'unreachable' }),
        } as any;
        const { objects, target } = evidenceOf();
        const out = await replayProbe({ run: RUN, index: 0, probe, claims: { base: 'b', pr: 'p' }, pinnedImageId: 'img', env, step, evidence: target, maxRoundsPerSide: 1 });
        const first = out.steps[0];
        expect(objects.get(`o/${RUN.runId}/base/${first.stepId}/output`)).toEqual({
            probeId: probe.id,
            side: 'base',
            round: 1,
            stepId: first.stepId,
            stage: 'probe',
            error: { code: 'vm_unhealthy', reason: 'the machine did not answer (unreachable)', vmHealth: 'unreachable' },
        });
        expect(objects.size).toBe(out.steps.length);
    });

    it('an unhealthy round keeps the exit code and the log tail of the service the cell found exited', async () => {
        const services = [{ name: 'web', state: 'exited', exitCode: 137, logTail: ['a', 'Killed'] }];
        const env = { reset: async () => undefined, probe: async (_c: string, _p: unknown, stepId: string) => ({ code: 'vm_unhealthy', stepId, vmHealth: 'unreachable', services }) } as any;
        const { objects, target } = evidenceOf();
        const out = await replayProbe({ run: RUN, index: 0, probe, claims: { base: 'b', pr: 'p' }, pinnedImageId: 'img', env, step, evidence: target, maxRoundsPerSide: 1 });
        expect(objects.get(`o/${RUN.runId}/base/${out.steps[0].stepId}/output`).error).toMatchObject({ code: 'vm_unhealthy', services });
    });

    it('a round whose reset failed says so', async () => {
        const env = { reset: async () => ({ code: 'timeout', afterMs: 60_000 }), probe: jest.fn() } as any;
        const { objects, target } = evidenceOf();
        const out = await replayProbe({ run: RUN, index: 0, probe, claims: { base: 'b', pr: 'p' }, pinnedImageId: 'img', env, step, evidence: target, maxRoundsPerSide: 1 });
        expect(env.probe).not.toHaveBeenCalled();
        expect(objects.get(`o/${RUN.runId}/base/${out.steps[0].stepId}/output`)).toMatchObject({
            stage: 'reset',
            error: { code: 'timeout', reason: 'no answer after 60000 ms', afterMs: 60_000 },
        });
    });

    it('a write that fails reaches onError and the round still counts', async () => {
        const env = new FakeEnvironmentRuntime(SCENARIOS);
        const claims = await shopClaims(env);
        const errors: unknown[] = [];
        const evidence = { organizationId: 'o', store: { put: async () => Promise.reject(new Error('disk full')) }, onError: (e: unknown) => void errors.push(e) };
        const out = await replayProbe({ run: RUN, index: 0, probe, claims, pinnedImageId: 'img-shop-1', env, step, evidence });
        expect(out.decision.verdict).toBe('finding');
        expect(errors).toHaveLength(out.steps.length);
    });

    it('a key the evidence store refuses goes to onError instead of failing the round', async () => {
        const env = new FakeEnvironmentRuntime(SCENARIOS);
        const claims = await shopClaims(env);
        const errors: unknown[] = [];
        const put = jest.fn();
        const evidence = { organizationId: 'not/an/org', store: { put }, onError: (e: unknown) => void errors.push(e) };
        const out = await replayProbe({ run: RUN, index: 0, probe, claims, pinnedImageId: 'img-shop-1', env, step, evidence });
        expect(out.decision.verdict).toBe('finding');
        expect(put).not.toHaveBeenCalled();
        expect(errors.length).toBe(out.steps.length);
    });
});


describe('Replay canonical reset image (#2505)', () => {
    it('forwards the durable image pin before every probe round', async () => {
        const env = new FakeEnvironmentRuntime(SCENARIOS);
        const claims = await shopClaims(env);
        const reset = jest.spyOn(env, 'reset');
        const result = await replayProbe({ run: RUN, index: 0, probe, claims, pinnedImageId: 'img-shop-1', env, step: (_name, fn) => fn() });
        expect(reset.mock.calls).toHaveLength(result.steps.length);
        // One reset per round, each with the pin; the two sides' rounds run side by side, so in any order.
        const sorted = (calls: unknown[][]) => calls.map((c) => c.join(' ')).sort();
        expect(sorted(reset.mock.calls)).toEqual(sorted(result.steps.map((s) => [claims[s.side], 'img-shop-1'])));
    });
});

describe('base and PR rounds side by side', () => {
    /** A probe whose base answers 400 and PR 201: a finding after two base rounds and two PR rounds. */
    const differing = () => ({
        reset: jest.fn(async () => ({ ok: true })),
        probe: async (claim: string, _p: unknown, stepId: string) => ({
            stepId, executor: 'observer', imageId: 'img', transport: 'ok', vmHealth: 'ok', durationMs: 1,
            http: { status: claim === 'base' ? 400 : 201, headers: {}, body: '{}' },
            requests: [{ method: 'POST', route: '/orders', status: claim === 'base' ? 400 : 201 }],
        }),
    });

    it("starts the PR side's round while the base side's round is still running", async () => {
        const env = differing() as any;
        let releaseBase!: () => void;
        const baseHeld = new Promise<void>((r) => (releaseBase = r));
        const started: string[] = [];
        env.reset = jest.fn(async (claim: string) => {
            started.push(claim);
            if (claim === 'base' && started.length === 1) await baseHeld;
            return { ok: true };
        });
        const out = replayProbe({ run: RUN, index: 0, probe, claims: { base: 'base', pr: 'pr' }, pinnedImageId: 'img', env, step: (_n, fn) => fn() });
        await new Promise((r) => setImmediate(r));
        // The base round is held in its reset, and the PR round has started anyway.
        expect(started).toEqual(['base', 'pr']);
        releaseBase();
        const done = await out;
        expect(done.decision).toMatchObject({ verdict: 'finding' });
        // Kept as one round after the other kept them: the batch's base rounds, then its PR round.
        expect(done.steps.map((s) => [s.side, s.round])).toEqual([['base', 1], ['base', 2], ['pr', 1], ['pr', 2]]);
    });

    it('starts the steps in the same order whichever side ends first, so a resumed workflow numbers them the same', async () => {
        const order = async (slow: 'base' | 'pr') => {
            const env = differing() as any;
            env.reset = async (claim: string) => {
                await new Promise((r) => setTimeout(r, claim === slow ? 20 : 0));
                return { ok: true };
            };
            const names: string[] = [];
            const step: StepRunner = (name, fn) => {
                names.push(name);
                return fn();
            };
            await replayProbe({ run: RUN, index: 0, probe, claims: { base: 'base', pr: 'pr' }, pinnedImageId: 'img', env, step });
            return names;
        };
        const whenBaseIsSlow = await order('base');
        expect(whenBaseIsSlow).toEqual(await order('pr'));
        expect(whenBaseIsSlow).toEqual([
            'probe:0:orders-empty-cart:base:1',
            'probe:0:orders-empty-cart:pr:1',
            'probe:0:orders-empty-cart:base:2',
            'probe:0:orders-empty-cart:pr:2',
        ]);
    });

    it('a security violation on the base round halts only once the PR round beside it has ended', async () => {
        let prEnded = false;
        const env = {
            reset: async (claim: string) => {
                if (claim === 'base') return { code: 'security_violation', signature: 'egress:exfil' };
                await new Promise((r) => setTimeout(r, 20));
                prEnded = true;
                return { ok: true };
            },
            probe: async (_c: string, _p: unknown, stepId: string) => ({ stepId, executor: 'observer', imageId: 'img', transport: 'ok', vmHealth: 'ok', durationMs: 1, http: { status: 200, headers: {}, body: '{}' }, requests: [] }),
        } as any;
        await expect(
            replayProbe({ run: RUN, index: 0, probe, claims: { base: 'base', pr: 'pr' }, pinnedImageId: 'img', env, step: (_n, fn) => fn() }),
        ).rejects.toMatchObject({ side: 'base' });
        // No step is left running when the halt is thrown.
        expect(prEnded).toBe(true);
    });
});

describe('stability history (ADR-050)', () => {
    const plain: StepRunner = (_name, fn) => fn();

    it('a probe known unstable on the base starts with three base rounds; without history, two', async () => {
        const rounds = async (stability?: { baseRounds: number; knownUnstableFields: string[] }) => {
            const env = new FakeEnvironmentRuntime(SCENARIOS);
            const claims = await shopClaims(env);
            const { steps } = await replayProbe({ run: RUN, index: 0, probe, claims, pinnedImageId: 'img-shop-1', env, step: plain, ...(stability ? { stability } : {}) });
            return steps.filter((s) => s.side === 'base').length;
        };
        expect(await rounds()).toBe(2);
        expect(await rounds({ baseRounds: 3, knownUnstableFields: [] })).toBe(3);
    });

    it('never starts below the two base rounds the table needs, nor above the ceiling', async () => {
        const env = new FakeEnvironmentRuntime(SCENARIOS);
        const claims = await shopClaims(env);
        const { steps } = await replayProbe({ run: RUN, index: 0, probe, claims, pinnedImageId: 'img-shop-1', env, step: plain, stability: { baseRounds: 0, knownUnstableFields: [] } });
        expect(steps.filter((s) => s.side === 'base').length).toBe(2);
    });
});

describe('warm-up after the reset', () => {
    const getProbe = ProbeSchema.parse({
        id: 'list-items',
        origin: 'agent',
        purpose: 'the list answers',
        expected: '200',
        compare: ['status'],
        spec: { kind: 'http', target: { service: 'web', port: 3000 }, method: 'GET', path: '/items', timeoutMs: 1_000 },
    });
    const step = ((_n: string, fn: () => Promise<unknown>) => fn()) as StepRunner;
    const http = (stepId: string, status: number) => ({ stepId, executor: 'observer', imageId: 'img', transport: 'ok', vmHealth: 'ok', durationMs: 1, http: { status, headers: {}, body: '{"items":[{"id":1}]}' }, requests: [{ method: 'GET', route: '/items', status }] });
    /** An env whose app answers `cold` 5xx after each reset, then `healthy(claim)`. Records every send with whether it asked for evidence. */
    const envOf = (cold: number, healthy: (claim: string) => number) => {
        const left = new Map<string, number>();
        const sends: { claim: string; evidence: boolean }[] = [];
        const env = {
            reset: async (claim: string) => {
                left.set(claim, cold);
                return { ok: true };
            },
            probe: async (claim: string, _p: unknown, stepId: string, evidence?: unknown) => {
                sends.push({ claim, evidence: evidence !== undefined });
                const n = left.get(claim) ?? 0;
                left.set(claim, n - 1);
                return http(stepId, n > 0 ? 500 : healthy(claim));
            },
        } as any;
        return { env, sends };
    };
    const play = (env: any) => replayProbe({ run: RUN, index: 0, probe: getProbe, claims: { base: 'b', pr: 'p' }, pinnedImageId: 'img', env, step, now: () => 0, sleep: async () => undefined });

    // Behavior: a service still cold after the reset answers the warm-up, so the round that is recorded is the warm one.
    it('does not record the cold answers of a service that is still starting', async () => {
        const { env } = envOf(2, () => 200);
        const out = await play(env);
        expect(out.steps.map((s) => s.fields.status)).not.toContain('500');
        expect(out.decision).toMatchObject({ verdict: 'not_reproduced' });
    });

    // Behavior: the warm-up is not evidence; only the round's own send asks the cell to capture it.
    it('sends the warm-up without evidence capture and the round with it', async () => {
        const { env, sends } = envOf(1, () => 200);
        const objects = new Map<string, unknown>();
        await replayProbe({ run: RUN, index: 0, probe: getProbe, claims: { base: 'b', pr: 'p' }, pinnedImageId: 'img', env, step, maxRoundsPerSide: 1, evidence: { organizationId: 'o', store: { put: async (k: string) => void objects.set(k, 1) } } as any, now: () => 0, sleep: async () => undefined });
        const own = sends.filter((s) => s.claim === 'b');
        expect(own).toEqual([{ claim: 'b', evidence: false }, { claim: 'b', evidence: false }, { claim: 'b', evidence: true }]);
    });

    // Behavior: a PR that answers 500 after the warm-up is still a regression.
    it('still reports a PR that fails after the warm-up', async () => {
        const { env } = envOf(1, (claim) => (claim === 'p' ? 500 : 200));
        const out = await play(env);
        expect(out.steps.filter((s) => s.side === 'pr').every((s) => s.fields.status === '500')).toBe(true);
        expect(out.decision).toMatchObject({ verdict: 'finding' });
    });

    // Behavior: a write is never sent twice; its URL is warmed with OPTIONS (then HEAD) and the write itself is sent once per round.
    it('warms a write with OPTIONS on its URL and sends the write once per round', async () => {
        const left = new Map<string, number>();
        const sent: { claim: string; method: string; body?: string }[] = [];
        const env = {
            reset: async (claim: string) => {
                left.set(claim, 2);
                return { ok: true };
            },
            probe: async (claim: string, p: any, stepId: string) => {
                sent.push({ claim, method: p.spec.method, body: p.spec.body });
                const n = left.get(claim) ?? 0;
                left.set(claim, n - 1);
                // The cold function answers 502 twice; then OPTIONS answers 404 (loaded) and the order is created.
                const status = p.spec.method === 'POST' ? 200 : n > 0 ? 502 : 404;
                return http(stepId, status);
            },
        } as any;
        const post = ProbeSchema.parse({ ...probe, spec: { ...probe.spec, method: 'POST', path: '/v1/order', body: '{"a":1}' } });
        const out = await replayProbe({ run: RUN, index: 0, probe: post, claims: { base: 'b', pr: 'p' }, pinnedImageId: 'img', env, step, maxRoundsPerSide: 2, now: () => 0, sleep: async () => undefined });
        for (const claim of ['b', 'p']) {
            const own = sent.filter((s) => s.claim === claim);
            // The write goes once per recorded round of the side, never as a warm-up.
            expect(own.filter((s) => s.method === 'POST')).toHaveLength(out.steps.filter((s) => s.side === (claim === 'b' ? 'base' : 'pr')).length);
            // Each POST is preceded by its warm-up: two cold sends (OPTIONS, HEAD) and the OPTIONS that answered.
            expect(own.slice(0, 4).map((s) => s.method)).toEqual(['OPTIONS', 'HEAD', 'OPTIONS', 'POST']);
            expect(own.filter((s) => s.method !== 'POST').every((s) => s.body === undefined)).toBe(true);
        }
        expect(out.steps.every((s) => s.fields.status === '200')).toBe(true);
    });
});

describe('given requests before the probe (contracts/probe-given.ts)', () => {
    const stockCheck = ProbeSchema.parse({
        id: 'stock-check-no-description',
        origin: 'agent',
        purpose: 'a stock check for a product without a description',
        expected: '200',
        compare: ['status'],
        spec: { kind: 'http', target: { service: 'api', port: 3000 }, method: 'POST', path: '/api/stock-checks', headers: { 'Content-Type': 'application/json' }, body: '{"productIds":["{{product_id}}"]}', timeoutMs: 1_000 },
    });
    const given = [{ method: 'POST' as const, path: '/api/products', headers: { 'Content-Type': 'application/json' }, body: '{"name":"Mug"}', capture: { product_id: '$.id' } }];
    const step = ((_n: string, fn: () => Promise<unknown>) => fn()) as StepRunner;
    const answer = (stepId: string, method: string, route: string, status: number, body: unknown) => ({
        stepId, executor: 'observer', imageId: 'img', transport: 'ok', vmHealth: 'ok', durationMs: 1,
        http: { status, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) },
        requests: [{ method, route, status }],
    });
    /**
     * A shop whose catalog is empty after every reset. On the PR, a stock check
     * of a product with no description crashes (the change under test); `createStatus`
     * is what creating a product answers on each side.
     */
    const shopOf = (createStatus: { b: number; p: number } = { b: 201, p: 201 }) => {
        const catalog = new Map<string, Map<string, { name: string; description?: string }>>();
        const log: string[] = [];
        const env = {
            reset: async (claim: string) => {
                catalog.set(claim, new Map());
                log.push(`${claim} reset`);
                return { ok: true };
            },
            probe: async (claim: string, p: any, stepId: string, evidence?: unknown) => {
                const spec = p.spec;
                log.push(`${claim} ${spec.method} ${spec.path}${evidence ? ' +evidence' : ''}`);
                const products = catalog.get(claim)!;
                if (spec.path === '/api/products' && spec.method === 'POST') {
                    const status = createStatus[claim as 'b' | 'p'];
                    if (status !== 201) return answer(stepId, 'POST', '/api/products', status, { error: 'boom' });
                    const id = `prod-${products.size + 1}`;
                    products.set(id, JSON.parse(spec.body));
                    return answer(stepId, 'POST', '/api/products', 201, { id });
                }
                if (spec.path === '/api/stock-checks') {
                    if (spec.method !== 'POST') return answer(stepId, spec.method, '/api/stock-checks', 405, {});
                    const ids: string[] = JSON.parse(spec.body).productIds;
                    const found = ids.map((id) => products.get(id));
                    if (found.some((x) => !x)) return answer(stepId, 'POST', '/api/stock-checks', 404, { error: 'product not found' });
                    if (claim === 'p' && found.some((x) => x!.description === undefined)) return answer(stepId, 'POST', '/api/stock-checks', 500, { error: "Cannot read properties of undefined (reading 'trim')" });
                    return answer(stepId, 'POST', '/api/stock-checks', 200, { ok: true });
                }
                return answer(stepId, spec.method, spec.path, 404, {});
            },
        } as any;
        return { env, log };
    };
    const play = (env: any, withGiven = true) =>
        replayProbe({ run: RUN, index: 0, probe: stockCheck, ...(withGiven ? { given } : {}), claims: { base: 'b', pr: 'p' }, pinnedImageId: 'img', env, step, now: () => 0, sleep: async () => undefined });

    // Behavior: the data the route needs is made on each side after its reset, so the PR's crash on a product without a description is found.
    it('makes the product first on both sides and finds the crash the PR adds', async () => {
        const { env } = shopOf();
        const out = await play(env);
        expect(out.decision).toMatchObject({ verdict: 'finding', findingKind: 'behavior_change' });
        expect(out.steps.filter((s) => s.side === 'pr').every((s) => s.fields.status === '500')).toBe(true);
    });

    // Behavior: without the given requests the probe only ever reaches the empty catalog, and both sides agree.
    it('without them the same probe only reaches the empty catalog', async () => {
        const plain = ProbeSchema.parse({ ...stockCheck, spec: { ...stockCheck.spec, body: '{"productIds":["prod-1"]}' } });
        const { env } = shopOf();
        const out = await replayProbe({ run: RUN, index: 0, probe: plain, claims: { base: 'b', pr: 'p' }, pinnedImageId: 'img', env, step, now: () => 0, sleep: async () => undefined });
        expect(out.decision.verdict).not.toBe('finding');
        expect(out.steps.every((s) => s.fields.status === '404')).toBe(true);
    });

    // Behavior: each round is reset, then the given requests, then the warm-up and the probe; only the probe asks for evidence.
    it('plays reset, given requests, warm-up and probe in that order, with evidence on the probe only', async () => {
        const { env, log } = shopOf();
        await replayProbe({ run: RUN, index: 0, probe: stockCheck, given, claims: { base: 'b', pr: 'p' }, pinnedImageId: 'img', env, step, maxRoundsPerSide: 1, evidence: { organizationId: 'o', store: { put: async () => undefined } } as any, now: () => 0, sleep: async () => undefined });
        expect(log.filter((l) => l.startsWith('b ')).slice(0, 4)).toEqual(['b reset', 'b POST /api/products', 'b OPTIONS /api/stock-checks', 'b POST /api/stock-checks +evidence']);
    });

    // Behavior: a route sent only as a given request never covers its entry point.
    it('keeps the given requests out of the request log the coverage reads', async () => {
        const { env } = shopOf();
        const out = await play(env);
        for (const s of out.steps) expect(s.requests?.map((r) => r.route)).not.toContain('/api/products');
    });

    // Behavior: when making the data fails on both sides, the probe is never sent and nothing is called equal.
    it('ends inconclusive, never not_reproduced, when the given requests fail on both sides', async () => {
        const { env, log } = shopOf({ b: 500, p: 500 });
        const out = await play(env);
        expect(out.decision).toMatchObject({ verdict: 'inconclusive' });
        expect(log.some((l) => l.includes('/api/stock-checks'))).toBe(false);
    });

    // Behavior: a lost link while making the data is an unhealthy round, never a finding on the given requests.
    it('reads a lost link during a given request as an unhealthy round, not as a given failure', async () => {
        const { env } = shopOf();
        const probe = env.probe;
        env.probe = async (claim: string, p: any, stepId: string, evidence?: unknown) => {
            const out = await probe(claim, p, stepId, evidence);
            return claim === 'p' && p.spec.path === '/api/products' ? { ...out, transport: 'lost', http: undefined } : out;
        };
        const out = await play(env);
        expect(out.decision.verdict).not.toBe('finding');
        expect(out.steps.filter((s) => s.side === 'pr').every((s) => s.transport === 'lost' && s.given === undefined)).toBe(true);
    });

    // Behavior: a write that answered 502 may already be applied, so it is not sent again.
    it('never sends a given write again after a 502', async () => {
        const { env, log } = shopOf({ b: 502, p: 502 });
        await replayProbe({ run: RUN, index: 0, probe: stockCheck, given, claims: { base: 'b', pr: 'p' }, pinnedImageId: 'img', env, step, maxRoundsPerSide: 1, now: () => 0, sleep: async () => undefined });
        expect(log.filter((l) => l === 'b POST /api/products')).toHaveLength(1);
    });

    // Behavior: the PR breaking the data the probe needs is a finding that names the given request.
    it('is a finding naming the given request when it fails only on the PR', async () => {
        const { env } = shopOf({ b: 201, p: 500 });
        const out = await play(env);
        expect(out.decision).toMatchObject({ verdict: 'finding', differingFields: ['given'] });
        expect(out.decision.reason).toContain('POST /api/products');
    });
});
