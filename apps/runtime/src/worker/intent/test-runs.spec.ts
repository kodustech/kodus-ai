import { evidenceKey, verifyUploadGrant } from '@libs/runtime/contracts/evidence';
import { FakeEnvironmentRuntime, type ExecRequest } from '@libs/runtime/environment';

import { SCENARIOS } from '../../fake-cell/scenarios';
import { HmacCanaryVault } from '../canary/canary';
import type { StepRunner } from '../run/ports';
import { LATE_HALT_MS } from '../run/run-deadline';
import { stableStepId } from '../run/step-id';
import { runPlannedTests, TEST_END_MARGIN_MS } from './test-runs';
import { InMemoryEvidenceStore } from '../../shared/evidence/testing';

const RUN = { runId: '7d0f3c1e-5b8a-4c2e-9f1d-2a3b4c5d6e7f', attempt: 1 };
const SECRET = 'dev-only-runtime-evidence-signing-secret-000000';
const step: StepRunner = (async <T>(_name: string, fn: () => Promise<T>) => fn()) as StepRunner;
const tests = [{ id: 'orders-spec', path: 'test/orders.e2e-spec.ts', entryPoint: 'POST /orders', command: 'npx jest test/orders.e2e-spec.ts' }];

async function shopClaims(env: FakeEnvironmentRuntime) {
    const ask = (side: 'base' | 'pr') =>
        env.acquire({ organizationId: 'o', environmentId: 'shop', runId: RUN.runId, imageId: 'img-shop-1', ref: { side, sha: side.repeat(20).slice(0, 40) }, consumer: 'runtime', idempotencyKey: side });
    const [base, pr] = [await ask('base'), await ask('pr')];
    return { base: (base as any).claimId as string, pr: (pr as any).claimId as string };
}

/** A cell with execCast: it uploads the cast with the step's grant and reports its ref. */
function castingCell(env: FakeEnvironmentRuntime, store: InMemoryEvidenceStore, castOf: (side: 'base' | 'pr') => string, claims: { base: string; pr: string }) {
    const asked: Array<{ side: 'base' | 'pr'; req: ExecRequest }> = [];
    const inner = env.exec.bind(env);
    env.exec = async (claimId, req) => {
        const side = claimId === claims.base ? 'base' : 'pr';
        asked.push({ side, req });
        const r = await inner(claimId, req);
        if ('code' in r || !req.evidence?.uploads?.length) return r;
        await store.put(evidenceKey({ organizationId: 'o', runId: RUN.runId, side, stepId: req.stepId, type: 'cast' }), castOf(side), 'text/plain');
        return { ...r, refs: [{ type: 'cast' as const, bytes: 40, sha256: 'a'.repeat(64), truncated: false, redactions: 0 }] };
    };
    return asked;
}

describe("runPlannedTests at the end of the Run's time", () => {
    afterEach(() => jest.useRealTimers());

    it('a test still running then is not_run, and no other one reaches the machines', async () => {
        const env = new FakeEnvironmentRuntime(SCENARIOS);
        const claims = await shopClaims(env);
        const exec = jest.spyOn(env, 'exec').mockImplementation(() => new Promise(() => undefined));
        jest.useFakeTimers();
        const runs = runPlannedTests({ run: RUN, tests, claims, env, step, deadlineAt: Date.now() + 20_000 });
        await jest.advanceTimersByTimeAsync(20_000 + LATE_HALT_MS);
        expect((await runs)[0]).toMatchObject({ base: 'not_run', pr: 'not_run' });
        expect(exec).toHaveBeenCalledTimes(1);
    });

    // Behavior: the machine ends the test before the Run stops waiting, so what it printed is still read.
    it('a test is given the time that is left and no more, and one cut by it did not fail', async () => {
        const env = new FakeEnvironmentRuntime(SCENARIOS);
        const claims = await shopClaims(env);
        const now = () => 1_000_000;
        const result = (over: object) => ({ stepId: 's', exitCode: 1, stdout: '', stderr: '', truncated: false, durationMs: 5, transport: 'ok', ...over }) as never;
        const exec = jest.spyOn(env, 'exec').mockImplementation(async (_c, req) => result({ durationMs: req.timeoutMs }));
        const args = { run: RUN, tests, claims, env, step, now };
        expect((await runPlannedTests({ ...args, deadlineAt: now() + 60_000 }))[0]).toMatchObject({ base: 'not_run', pr: 'not_run' });
        expect(exec.mock.calls[0][1].timeoutMs).toBe(60_000 - TEST_END_MARGIN_MS);
        exec.mockImplementation(async () => result({}));
        expect((await runPlannedTests({ ...args, deadlineAt: now() + 60_000 }))[0]).toMatchObject({ base: 'fail', pr: 'fail' });
        exec.mockClear();
        expect((await runPlannedTests({ ...args, deadlineAt: now() + TEST_END_MARGIN_MS }))[0]).toMatchObject({ base: 'not_run', pr: 'not_run' });
        expect(exec).not.toHaveBeenCalled();
    });
});

describe('runPlannedTests evidence', () => {
    it('signs one cast grant per side, bound to that exec step, and keeps the cast refs it read back', async () => {
        const env = new FakeEnvironmentRuntime(SCENARIOS);
        const claims = await shopClaims(env);
        const store = new InMemoryEvidenceStore();
        const asked = castingCell(env, store, () => 'PASS orders', claims);
        const [run] = await runPlannedTests({
            run: RUN,
            tests,
            claims,
            env,
            step,
            evidence: { organizationId: 'o', store, uploads: { baseUrl: 'https://evidence.kodus.test', secret: SECRET } },
        });
        expect(asked.map((a) => a.side)).toEqual(['base', 'pr']);
        for (const a of asked) {
            expect(a.req.stepId).toBe(run.stepIds![a.side]);
            expect(a.req.evidence!.capture).toEqual(['cast']);
            const [g] = a.req.evidence!.uploads!;
            expect(g.type).toBe('cast');
            const key = evidenceKey({ organizationId: 'o', runId: RUN.runId, side: a.side, stepId: a.req.stepId, type: 'cast' });
            const url = new URL(g.url);
            expect(url.pathname).toBe(`/${key}`);
            const q = (k: string) => url.searchParams.get(k)!;
            expect(verifyUploadGrant({ key, contentType: g.contentType, maxBytes: g.maxBytes, exp: Number(q('exp')), nonce: q('nonce'), sig: q('sig'), secret: SECRET })).toBe(true);
        }
        expect(run).toMatchObject({ base: 'pass', pr: 'pass', casts: { base: { type: 'cast' }, pr: { type: 'cast' } } });
    });

    it('a canary in an uploaded cast is redacted in the store and halts the Run (ADR-043)', async () => {
        const env = new FakeEnvironmentRuntime(SCENARIOS);
        const claims = await shopClaims(env);
        const canaries = new HmacCanaryVault('k').forRun({ runId: RUN.runId, runToken: 't' });
        const store = new InMemoryEvidenceStore();
        castingCell(env, store, (side) => (side === 'pr' ? `env: ${canaries[1].value}` : 'PASS'), claims);
        await expect(
            runPlannedTests({ run: RUN, tests, claims, env, step, canaries, evidence: { organizationId: 'o', store, uploads: { baseUrl: 'https://evidence.kodus.test', secret: SECRET } } }),
        ).rejects.toMatchObject({ name: 'CanaryLeakError', where: 'exec_output' });
        const cast = [...store.objects.entries()].find(([k]) => k.includes('/pr/'))!;
        expect(cast[1].body.toString()).toBe('env: [redacted]');
    });

    it('asks for nothing without an evidence store', async () => {
        const env = new FakeEnvironmentRuntime(SCENARIOS);
        const claims = await shopClaims(env);
        const asked = castingCell(env, new InMemoryEvidenceStore(), () => 'x', claims);
        const [run] = await runPlannedTests({ run: RUN, tests, claims, env, step });
        expect(asked.every((a) => a.req.evidence === undefined)).toBe(true);
        expect(run.casts).toBeUndefined();
    });
});


describe('Intent tests canonical reset image (#2505)', () => {
    it('passes the same acquired image pin to both internal-test resets', async () => {
        const env = new FakeEnvironmentRuntime(SCENARIOS);
        const claims = await shopClaims(env);
        const reset = jest.spyOn(env, 'reset');
        const args = { run: RUN, tests, claims, env, step, pinnedImageId: 'img-shop-1' };
        await runPlannedTests(args);
        expect(reset.mock.calls).toEqual([[claims.base, 'img-shop-1'], [claims.pr, 'img-shop-1']]);
    });
});

describe('runPlannedTests refuses a command outside the planned-test shape', () => {
    // A plan reused from an earlier Run was checked by an older planner: the shape is held here too (S1-02).
    it('never runs `true <file>` or a package script, and still runs a well-formed test at its own index', async () => {
        const env = new FakeEnvironmentRuntime(SCENARIOS);
        const claims = await shopClaims(env);
        const commands: string[] = [];
        const inner = env.exec.bind(env);
        env.exec = async (claimId, req) => (commands.push(req.command), inner(claimId, req));
        const out = await runPlannedTests({
            run: RUN,
            tests: [
                { id: 'fake', path: 'test/orders.e2e-spec.ts', entryPoint: 'POST /orders', command: 'true test/orders.e2e-spec.ts' },
                { id: 'script', path: 'test/orders.e2e-spec.ts', entryPoint: 'POST /orders', command: 'npm test -- test/orders.e2e-spec.ts' },
                { id: 'real', path: 'test/orders.e2e-spec.ts', entryPoint: 'POST /orders', command: 'npx jest test/orders.e2e-spec.ts' },
            ],
            claims,
            env,
            step,
        });
        expect(commands).toEqual(['npx jest test/orders.e2e-spec.ts', 'npx jest test/orders.e2e-spec.ts']);
        expect(out.map((t) => t.testId)).toEqual(['real']);
        // The step keeps the index the plan gave it, so a recovered workflow asks for the same step.
        expect(out[0].stepIds).toEqual({ base: stableStepId(RUN.runId, RUN.attempt, 'test:2:real:base'), pr: stableStepId(RUN.runId, RUN.attempt, 'test:2:real:pr') });
    });
});

describe('runPlannedTests on a PR nobody in the org wrote or reviewed', () => {
    // A fork's or a bot's diff steers the planner, and the base machine holds the org's secrets and approved egress:
    // no PR-planned command runs there (runtime-agent.ts AgentPlanInput.unreviewed).
    it("an unreviewed fork PR's planned tests never run on the base claim", async () => {
        const env = new FakeEnvironmentRuntime(SCENARIOS);
        const claims = await shopClaims(env);
        const touched: string[] = [];
        const exec = env.exec.bind(env);
        const reset = env.reset.bind(env);
        env.exec = async (claimId, req) => (touched.push(`exec:${claimId}`), exec(claimId, req));
        env.reset = (async (claimId: string, ...rest: unknown[]) => (touched.push(`reset:${claimId}`), (reset as any)(claimId, ...rest))) as typeof env.reset;
        const [run] = await runPlannedTests({ run: RUN, tests, claims, env, step, unreviewed: true });
        expect(touched.filter((t) => t.endsWith(claims.base))).toEqual([]);
        expect(touched).toEqual([`reset:${claims.pr}`, `exec:${claims.pr}`]);
        expect(run).toMatchObject({ base: 'not_run', pr: 'pass' });
    });

    it("a reviewed PR's planned tests still run on both claims", async () => {
        const env = new FakeEnvironmentRuntime(SCENARIOS);
        const claims = await shopClaims(env);
        const [run] = await runPlannedTests({ run: RUN, tests, claims, env, step, unreviewed: false });
        expect(run).toMatchObject({ base: 'pass', pr: 'pass' });
    });
});

describe('runPlannedTests and login sessions', () => {
    it('drops the worker cache of a claim\'s login sessions before the test resets it', async () => {
        const env = new FakeEnvironmentRuntime(SCENARIOS);
        const claims = await shopClaims(env);
        const order: string[] = [];
        const reset = env.reset.bind(env);
        env.reset = async (...a: Parameters<typeof env.reset>) => {
            order.push('reset:' + (a[0] === claims.base ? 'base' : 'pr'));
            return reset(...a);
        };
        await runPlannedTests({
            run: RUN,
            tests,
            claims,
            env,
            step,
            roles: { invalidateSessions: (claimId) => void order.push('invalidate:' + (claimId === claims.base ? 'base' : 'pr')) },
        });
        expect(order).toEqual(['invalidate:base', 'reset:base', 'invalidate:pr', 'reset:pr']);
    });
});
