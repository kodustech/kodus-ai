import { ProbeSchema } from '@libs/runtime/probe';
import type { RecipeLogin } from '@libs/runtime/protocol/recipe';

import { z } from 'zod';

import { prepareRole, runRolesOf } from './probe-roles';
import { stableStepId } from './step-id';

// docs/runtime/environment-login.md: a browser probe signs in as the environment's test user. The worker reads the
// email and password from the service's environment on the claim the probe goes to and puts them in a copy of the probe
// (`login`); the planner never sees them and every form of them is masked in what comes back.
// Synthetic values, never a real credential.
const VALUES: Record<string, Record<string, string>> = {
    b: { E2E_EMAIL: 'qa@example.test', E2E_PASSWORD: 'base-pass-5f3a91c0' },
    p: { E2E_EMAIL: 'qa@example.test', E2E_PASSWORD: 'pr-pass-77d0e2b4' },
};
const LOGIN: RecipeLogin = {
    path: '/login',
    email: { service: 'app', env: 'E2E_EMAIL' },
    password: { service: 'app', env: 'E2E_PASSWORD' },
    emailSelector: 'input[name=email]',
    passwordSelector: 'input[type=password]',
    submitSelector: 'button[type=submit]',
    signedInSelector: '[data-testid=user-menu]',
};
const browserProbe = (extra: Record<string, unknown> = {}) =>
    ProbeSchema.parse({
        id: 'orders-screen',
        origin: 'agent',
        purpose: 'the orders screen',
        expected: 'renders',
        compare: ['dom'],
        spec: { kind: 'browser', steps: [{ goto: '/orders' }, { screenshot: 'orders' }], viewport: { width: 1280, height: 720 }, timeoutMs: 30_000, ...extra },
    });
const httpProbe = ProbeSchema.parse({ id: 'h', origin: 'agent', purpose: 'p', expected: 'e', compare: ['status'], spec: { kind: 'http', target: { service: 'app', port: 3000 }, method: 'GET', path: '/x', timeoutMs: 1_000 } });

function machine(opts: { stdout?: (claim: string, command: string) => string; fail?: 'exit' | 'masked' } = {}) {
    const execs: Array<{ claim: string; req: any }> = [];
    const env = {
        exec: async (claim: string, req: any) => {
            execs.push({ claim, req });
            const name = String(req.command).replace('printenv ', '');
            if (opts.fail === 'exit') return { stepId: req.stepId, exitCode: 1, stdout: '', stderr: '', truncated: false, durationMs: 1, transport: 'ok' };
            if (opts.fail === 'masked') return { stepId: req.stepId, exitCode: 0, stdout: '[redacted:secret]\n', stderr: '', truncated: false, durationMs: 1, transport: 'ok' };
            return { stepId: req.stepId, exitCode: 0, stdout: `${opts.stdout?.(claim, req.command) ?? VALUES[claim][name]}\n`, stderr: '', truncated: false, durationMs: 1, transport: 'ok' };
        },
    } as any;
    return { env, execs };
}

describe('browser probe login', () => {
    it('adds the login read on the claim the probe goes to, and keeps the planned probe as it is', async () => {
        const { env, execs } = machine();
        const roles = runRolesOf(undefined, undefined, LOGIN);
        const probe = browserProbe();
        const base = await prepareRole(roles, { env, claimId: 'b', probe, stepId: 'step-1' });
        const pr = await prepareRole(roles, { env, claimId: 'p', probe, stepId: 'step-2' });
        expect((base as any).probe.spec.login).toEqual({ path: '/login', emailSelector: 'input[name=email]', passwordSelector: 'input[type=password]', submitSelector: 'button[type=submit]', signedInSelector: '[data-testid=user-menu]', email: 'qa@example.test', password: 'base-pass-5f3a91c0' });
        expect((pr as any).probe.spec.login.password).toBe('pr-pass-77d0e2b4');
        expect((base as any).probe.spec.steps).toEqual(probe.spec.kind === 'browser' ? probe.spec.steps : []);
        expect(probe.spec).not.toHaveProperty('login');
        expect(execs.map((e) => [e.claim, e.req.service, e.req.command])).toEqual(expect.arrayContaining([['b', 'app', 'printenv E2E_EMAIL'], ['b', 'app', 'printenv E2E_PASSWORD'], ['p', 'app', 'printenv E2E_PASSWORD']]));
        expect(new Set(execs.map((e) => e.req.stepId)).size).toBe(execs.length);
    });

    it('sends every login read with a step id the hub takes: a uuid, one per field, the same when the step is re-run', async () => {
        const stepId = stableStepId('run-1', 1, 'orders-screen:role');
        const reads = async () => {
            const { env, execs } = machine();
            await prepareRole(runRolesOf(undefined, undefined, LOGIN), { env, claimId: 'b', probe: browserProbe(), stepId });
            const primed = machine();
            await runRolesOf(undefined, undefined, LOGIN)!.prime(primed.env, 'b', (n) => stableStepId('run-1', 1, `agent:plan:roles:${n}`));
            return [...execs, ...primed.execs].map((e) => e.req.stepId as string);
        };
        const first = await reads();
        expect(first).toHaveLength(4);
        for (const id of first) expect(z.uuid().safeParse(id).success).toBe(true);
        expect(new Set(first).size).toBe(first.length);
        expect(await reads()).toEqual(first);
    });

    it('takes a literal email without reading it, and masks it', async () => {
        const { env, execs } = machine();
        const roles = runRolesOf(undefined, undefined, { ...LOGIN, email: { value: 'literal-qa@example.test' } })!;
        const out = await prepareRole(roles, { env, claimId: 'b', probe: browserProbe(), stepId: 's' });
        expect((out as any).probe.spec.login.email).toBe('literal-qa@example.test');
        expect(execs.map((e) => e.req.command)).toEqual(['printenv E2E_PASSWORD']);
        expect(JSON.stringify(roles.redact({ text: 'hi literal-qa@example.test' }))).not.toContain('literal-qa@example.test');
    });

    it('masks both values, in every form, in what comes back, and refuses model text that holds them', async () => {
        const { env } = machine();
        const roles = runRolesOf(undefined, undefined, LOGIN)!;
        await prepareRole(roles, { env, claimId: 'b', probe: browserProbe(), stepId: 's' });
        const b64 = Buffer.from('base-pass-5f3a91c0').toString('base64');
        const out = JSON.stringify(roles.redact({ console: [`typed base-pass-5f3a91c0 for qa@example.test`, b64] }));
        for (const v of ['base-pass-5f3a91c0', 'qa@example.test', b64]) expect(out).not.toContain(v);
        expect(roles.refusal('fill the field with base-pass-5f3a91c0')).toMatch(/refused/);
    });

    it('leaves an http probe and a Run without login as they were', async () => {
        const { env, execs } = machine();
        expect(await prepareRole(runRolesOf(undefined, undefined, LOGIN), { env, claimId: 'b', probe: httpProbe, stepId: 's' })).toEqual({ probe: httpProbe });
        const probe = browserProbe();
        expect(await prepareRole(undefined, { env, claimId: 'b', probe, stepId: 's' })).toEqual({ probe });
        expect(execs).toEqual([]);
    });

    it.each([
        ['an unset variable', { fail: 'exit' as const }, /is not set/],
        ['a value the cell masked', { fail: 'masked' as const }, /masked/],
        ['a short password', { stdout: () => 'short' }, /shorter than 8/],
    ])('does not send the probe for %s, and the failure never names a value', async (_n, opts, text) => {
        const { env } = machine(opts);
        const out = await prepareRole(runRolesOf(undefined, undefined, LOGIN), { env, claimId: 'b', probe: browserProbe(), stepId: 's' });
        expect(out).toEqual({ failure: expect.stringMatching(text) });
        expect(JSON.stringify(out)).toContain('login');
        expect(JSON.stringify(out)).not.toContain('base-pass');
    });

    it('refuses a probe the planner wrote with a login of its own', async () => {
        const { env } = machine();
        const own = browserProbe({ login: { path: '/login', emailSelector: '#e', passwordSelector: '#p', submitSelector: 'b', signedInSelector: '#m', email: 'planner@example.test', password: 'planner-wrote-this' } });
        const out = await prepareRole(runRolesOf(undefined, undefined, LOGIN), { env, claimId: 'b', probe: own, stepId: 's' });
        expect(out).toEqual({ failure: expect.stringMatching(/login is the environment's/) });
    });

    it('leaves a browser probe\'s own role alone (the cell refuses it) and still attaches the login', async () => {
        const { env } = machine();
        const probe = browserProbe({ role: 'admin' });
        const out = await prepareRole(runRolesOf(undefined, undefined, LOGIN), { env, claimId: 'b', probe, stepId: 's' });
        expect((out as any).probe.spec.role).toBe('admin');
        expect((out as any).probe.spec.login).toBeDefined();
    });
});
