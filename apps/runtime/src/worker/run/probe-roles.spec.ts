import { ProbeSchema } from '@libs/runtime/probe';

import type { StepRunner } from './ports';
import { prepareRole, RunRoles, runRolesOf } from './probe-roles';
import { replayProbe } from './replay';

// docs/runtime/probe-roles.md: a probe's `role` is resolved by the worker on the claim it goes to, and the value
// it reads never leaves the worker: the cell gets a header, the model, the report and the evidence get nothing.
const RUN = { runId: '7d0f3c1e-5b8a-4c2e-9f1d-2a3b4c5d6e7f', attempt: 1 };
const step = ((_n: string, fn: () => Promise<unknown>) => fn()) as StepRunner;
const SECRET = { b: 'base-admin-5f3a91c0', p: 'pr-admin-77d0e2b4' };
const ROLES = {
    admin: { header: 'X-Admin-Token', service: 'app', env: 'ADMIN_TOKEN' },
    user: { header: 'Authorization', scheme: 'Bearer', service: 'app', env: 'API_TOKEN' },
};
const adminProbe = ProbeSchema.parse({
    id: 'admin-orders',
    origin: 'agent',
    purpose: 'the admin orders list',
    expected: '200',
    compare: ['status'],
    spec: { kind: 'http', target: { service: 'app', port: 3000 }, method: 'GET', path: '/admin/orders', role: 'admin', timeoutMs: 1_000 },
});
const answer = (stepId: string, status: number, body: string) => ({
    stepId, executor: 'observer', imageId: 'img', transport: 'ok', vmHealth: 'ok', durationMs: 1,
    http: { status, headers: { 'content-type': 'application/json' }, body },
    requests: [{ method: 'GET', route: '/admin/orders', status }],
});

/** A machine per claim whose app reads its admin header from ADMIN_TOKEN; `exec` is what the worker reads it with. */
function machines(opts: { exec?: (claim: string, req: any) => any; echo?: (claim: string, value: string) => string } = {}) {
    const sent: Array<{ claim: string; spec: any }> = [];
    const execs: Array<{ claim: string; req: any }> = [];
    const env = {
        reset: async () => ({ ok: true }),
        exec: async (claim: string, req: any) => {
            execs.push({ claim, req });
            if (opts.exec) return opts.exec(claim, req);
            return { stepId: req.stepId, exitCode: 0, stdout: `${SECRET[claim as 'b' | 'p']}\n`, stderr: '', truncated: false, durationMs: 1, transport: 'ok' };
        },
        probe: async (claim: string, p: any, stepId: string) => {
            sent.push({ claim, spec: p.spec });
            const given = p.spec.headers?.['X-Admin-Token'];
            if (given !== SECRET[claim as 'b' | 'p']) return answer(stepId, 401, '{"error":"unauthorized"}');
            return answer(stepId, 200, opts.echo?.(claim, given) ?? '{"orders":[]}');
        },
    } as any;
    return { env, sent, execs };
}
const play = (env: any, extra: Record<string, unknown> = {}, roles: ReturnType<typeof runRolesOf> | null = runRolesOf(ROLES)) =>
    replayProbe({ run: RUN, index: 0, probe: adminProbe, claims: { base: 'b', pr: 'p' }, pinnedImageId: 'img', env, step, maxRoundsPerSide: 1, now: () => 0, sleep: async () => undefined, ...(roles ? { roles } : {}), ...extra });

describe('probe roles resolved by the worker', () => {
    it('reads the value on the claim and the service the probe goes to, and sends the header without `role`', async () => {
        const { env, sent, execs } = machines();
        const out = await play(env);
        expect(out.steps.every((s) => s.fields.status === '200')).toBe(true);
        // each side read its own machine's value, in the service the role names, with a printenv of the variable name only
        expect(execs.map((e) => [e.claim, e.req.service, e.req.command])).toEqual(expect.arrayContaining([['b', 'app', 'printenv ADMIN_TOKEN'], ['p', 'app', 'printenv ADMIN_TOKEN']]));
        const own = sent.filter((s) => s.spec.path === '/admin/orders' && s.spec.method === 'GET');
        expect(own.length).toBeGreaterThan(0);
        for (const s of own) {
            expect(s.spec).not.toHaveProperty('role');
            expect(s.spec.headers['X-Admin-Token']).toBe(SECRET[s.claim as 'b' | 'p']);
        }
    });

    it('puts the scheme before the value with one space', async () => {
        const { env, execs } = machines({ exec: (_c, req) => ({ stepId: req.stepId, exitCode: 0, stdout: 'tok-12345678\n', stderr: '', truncated: false, durationMs: 1, transport: 'ok' }) });
        const probe = ProbeSchema.parse({ ...adminProbe, spec: { ...adminProbe.spec, role: 'user', headers: { Accept: 'application/json', authorization: 'stale' } } });
        const out = await prepareRole(runRolesOf(ROLES), { env, claimId: 'b', probe, stepId: 'step-1' });
        expect(out).toEqual({ probe: { ...probe, spec: expect.not.objectContaining({ role: expect.anything() }) } });
        expect((out as any).probe.spec.headers).toEqual({ Accept: 'application/json', Authorization: 'Bearer tok-12345678' });
        expect(execs[0].req.command).toBe('printenv API_TOKEN');
    });

    it('uses a step id derived from the round, the same on a retried round, and reads each claim once', async () => {
        const first = machines();
        await play(first.env, { maxRoundsPerSide: 1 });
        const second = machines();
        await play(second.env, { maxRoundsPerSide: 1 });
        expect(second.execs.map((e) => e.req.stepId)).toEqual(first.execs.map((e) => e.req.stepId));
        const roles = runRolesOf(ROLES)!;
        const m = machines();
        for (let i = 0; i < 3; i++) await prepareRole(roles, { env: m.env, claimId: 'b', probe: adminProbe, stepId: `s-${i}` });
        expect(m.execs).toHaveLength(1);
    });

    it('resolves the role of a given request on that side as well', async () => {
        const { env, sent } = machines();
        const given = [{ method: 'POST' as const, path: '/admin/seed', role: 'admin' }];
        await play(env, { given });
        const seeds = sent.filter((s) => s.spec.path === '/admin/seed');
        expect(seeds.length).toBeGreaterThan(0);
        for (const s of seeds) {
            expect(s.spec).not.toHaveProperty('role');
            expect(s.spec.headers['X-Admin-Token']).toBe(SECRET[s.claim as 'b' | 'p']);
        }
    });

    it.each([
        ['a variable that is not set', { exitCode: 1, stdout: '' }, 'is not set'],
        ['an empty variable', { exitCode: 0, stdout: '\n' }, 'is empty'],
        ['a value the cell masked', { exitCode: 0, stdout: '[redacted:secret]\n' }, 'masked'],
        ['a value too short to mask safely', { exitCode: 0, stdout: 'admin\n' }, 'shorter than 8 characters'],
    ])('sends nothing and says why when it reads %s', async (_n, out, why) => {
        const { env, sent } = machines({ exec: (_c, req) => ({ stepId: req.stepId, stderr: '', truncated: false, durationMs: 1, transport: 'ok', ...out }) });
        const evidence: any[] = [];
        const played = await play(env, { evidence: { organizationId: 'o', store: { put: async (_k: string, body: string) => void evidence.push(JSON.parse(body)) } } });
        expect(sent.filter((s) => s.spec.path === '/admin/orders')).toHaveLength(0);
        expect(played.decision.verdict).toBe('inconclusive');
        const failure = played.steps[0].fields.given ?? '';
        expect(failure).toContain('role "admin"');
        expect(failure).toContain('X-Admin-Token');
        expect(failure).toContain('ADMIN_TOKEN');
        expect(failure).toContain(why);
        expect(evidence.some((e) => e.stage === 'role' && e.error.reason === failure)).toBe(true);
    });

    it('sends nothing when the exec itself fails', async () => {
        const { env, sent } = machines({ exec: () => ({ code: 'exec_service_unavailable', stepId: 's' }) });
        const played = await play(env);
        expect(sent.filter((s) => s.spec.path === '/admin/orders')).toHaveLength(0);
        expect(played.steps[0].fields.given).toContain('exec_service_unavailable');
    });

    it('sends nothing for a role the recipe does not declare, and for any role when it declares none', async () => {
        const { env, sent } = machines();
        const stranger = ProbeSchema.parse({ ...adminProbe, spec: { ...adminProbe.spec, role: 'root' } });
        const a = await play(env, { probe: stranger });
        expect(a.steps[0].fields.given).toContain('role "root" is not declared');
        const b = await play(env, {}, null);
        expect(b.steps[0].fields.given).toContain('role "admin" is not declared');
        expect(sent.filter((s) => s.spec.path === '/admin/orders')).toHaveLength(0);
    });
});

describe('the role value never leaves the worker', () => {
    const b64 = (v: string) => Buffer.from(v).toString('base64');
    const b64url = (v: string) => Buffer.from(v).toString('base64url');
    const forms = (v: string) => [v, b64(v), b64(v).replace(/=+$/, ''), b64url(v)];

    describe('a value that cannot be read', () => {
        const primed = async (exec: (n: number, req: any) => any, times = 3) => {
            const { env, execs } = machines({ exec: (_c, req) => exec(execs.length, req) });
            const roles = runRolesOf({ admin: ROLES.admin })!;
            for (let i = 0; i < times; i++) await roles.prime(env, 'b', (n) => `prime-${n}`);
            return { execs, roles, env };
        };
        const ok = (req: any, stdout: string, exitCode = 0) => ({ stepId: req.stepId, exitCode, stdout, stderr: '', truncated: false, durationMs: 1, transport: 'ok' });

        it.each([
            ['masked by the cell', '[redacted:jwt]\n', 0, 'could not be read: the cell masked the value, so it cannot be sent'],
            ['not set', '', 1, 'is not set in that service (printenv exited 1)'],
            ['too short', 'abc\n', 0, 'is shorter than 8 characters: too short to mask in an answer without damaging it'],
        ])('is asked once when it is %s, and its probe is refused with the reason', async (_name, stdout, exitCode, reason) => {
            const { execs, roles, env } = await primed((_n, req) => ok(req, stdout, exitCode));
            expect(await prepareRole(roles, { env, claimId: 'b', probe: adminProbe, stepId: 'round-1' })).toEqual({ failure: `role "admin" (X-Admin-Token from ADMIN_TOKEN of app) ${reason}` });
            expect(execs).toHaveLength(1);
        });

        it('is asked again under another step id when the machine did not answer', async () => {
            const { execs } = await primed((n, req) => (n < 3 ? { ...ok(req, ''), transport: 'lost' } : ok(req, 'base-admin-5f3a91c0\n')), 5);
            expect(execs).toHaveLength(3);
            expect(new Set(execs.map((e) => e.req.stepId)).size).toBe(3);
            expect(execs[0].req.stepId).toBe('prime-0');
        });

        it('two reads that overlap take two step ids', async () => {
            const { env, execs } = machines({ exec: (_c, req) => ({ ...ok(req, ''), transport: 'lost' }) });
            const roles = runRolesOf({ admin: ROLES.admin })!;
            await Promise.all([roles.prime(env, 'b', () => 'prime'), roles.prime(env, 'b', () => 'prime')]);
            expect(new Set(execs.map((e) => e.req.stepId)).size).toBe(2);
        });
    });

    it('masks every form of the value in the answer before the report, the gate steps or the evidence read it', async () => {
        // an app that echoes the credential it was given: raw, base64 and inside a nested value
        const { env } = machines({ echo: (_c, v) => JSON.stringify({ you: v, basic: b64(v), url: b64url(v), nested: { list: [`token=${v}`] } }) });
        const kept: string[] = [];
        const out = await play(env, { evidence: { organizationId: 'o', store: { put: async (_k: string, body: string) => void kept.push(body) } } });
        const everything = JSON.stringify(out) + kept.join('\n');
        for (const s of Object.values(SECRET)) for (const f of forms(s)) expect(everything).not.toContain(f);
        expect(kept.join('\n')).toContain('[redacted:role]');
        // the round itself still compares: the masked answers are equal in shape
        expect(out.steps.every((s) => s.fields.status === '200')).toBe(true);
    });

    it('masks a value in a text artifact the cell uploaded and in a warm-up answer', async () => {
        const roles = runRolesOf(ROLES)!;
        const { env } = machines();
        await prepareRole(roles, { env, claimId: 'b', probe: adminProbe, stepId: 's' });
        expect(roles.redactText(`log: header ${SECRET.b} seen`)).toBe('log: header [redacted:role] seen');
        expect(roles.redact({ a: [{ b: `x${SECRET.b}` }], n: 1 })).toEqual({ a: [{ b: 'x[redacted:role]' }], n: 1 });
    });

    it('masks nothing before a value is read', () => {
        const roles = new RunRoles(ROLES);
        const value = { a: 'plain' };
        expect(roles.redact(value)).toBe(value);
    });
});

it('sends only a cell-managed role name and keeps the sealed pointer out of planner descriptors', async () => {
    const reference = 'sealed:v1:opaque-reference';
    const roles = new RunRoles(ROLES, { admin: { service:'app', header:'Authorization', scheme:'Bearer', reference } });
    const {env,execs} = machines();
    expect(await prepareRole(roles,{env,claimId:'b',probe:adminProbe,stepId:'step'})).toEqual({probe:adminProbe});
    expect(execs).toHaveLength(0);
    expect(JSON.stringify(roles.roles)).not.toContain(reference);
});
