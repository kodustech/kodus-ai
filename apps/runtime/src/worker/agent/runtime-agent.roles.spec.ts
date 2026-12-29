import { RunPlanRequestSchema, type RunPlanResponse } from '@libs/runtime/contracts/run-plan';

import { runRolesOf } from '../run/probe-roles';
import type { RunPlanCall, RunPlanClient } from './http-run-plan';
import type { LlmGateway } from './llm-gateway';
import { RuntimeAgent } from './runtime-agent';

// docs/runtime/probe-roles.md: the planner is told the roles by name, header and variable NAME; the machine's
// answers are masked of the values before the model reads them; a role the recipe does not declare is refused.

const RUN_ID = '11111111-1111-4111-8111-111111111111';
const usage = { inputTokens: 10, outputTokens: 2 };
const SECRET = 'adm-9c41e7d05b2f';
const ROLES = { admin: { header: 'X-Admin-Token', service: 'app', env: 'ADMIN_TOKEN' } };
const noLlm: LlmGateway = { complete: async () => Promise.reject(new Error('the 2-turn loop must not run')) };
const input = {
    runId: RUN_ID,
    attempt: 1,
    organizationId: 'o',
    runToken: 'sealed-token',
    entryPoints: [{ id: 'GET /admin/orders', kind: 'http_route' as const, match: { file: 'src/admin.ts' } }],
    diffSummary: '--- src/admin.ts\n@@ -1 +1,2 @@\n+  list()',
    files: [{ path: 'src/admin.ts', content: 'export {}' }],
    baseClaimId: 'base',
    targets: [{ service: 'app', port: 3000, kind: 'http' }],
};

function planner(answers: RunPlanResponse[]) {
    const calls: RunPlanCall[] = [];
    const client: RunPlanClient = {
        plan: async (call) => {
            calls.push(JSON.parse(JSON.stringify(call)));
            const a = answers.shift();
            if (!a) throw new Error('no more rounds scripted');
            return a;
        },
    };
    return { client, calls };
}
/** A base machine whose app echoes the admin header it was sent, and whose shell prints SECRET when asked to. */
function machine(secret = SECRET) {
    const probes: any[] = [];
    const execs: Array<{ command: string; service?: string }> = [];
    return {
        probes,
        execs,
        probe: async (_c: string, p: any, stepId: string) => {
            probes.push(p.spec);
            return { stepId, executor: 'observer', imageId: 'img', transport: 'ok', vmHealth: 'ok', http: { status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sentHeader: p.spec.headers?.['X-Admin-Token'] ?? null }) } };
        },
        exec: async (_c: string, req: { stepId: string; command: string; service?: string }) => {
            execs.push({ command: req.command, service: req.service });
            const stdout = req.command.startsWith('printenv') ? `${secret}\n` : `{"sentHeader":"${secret}"}`;
            return { stepId: req.stepId, exitCode: 0, stdout, stderr: '', durationMs: 5, transport: 'ok' };
        },
    } as any;
}
const planned = (role?: string): RunPlanResponse => ({
    status: 'planned',
    plan: {
        probes: [
            {
                entryPoint: 'GET /admin/orders',
                assertions: { kind: 'http', status: 200 },
                probe: { id: 'admin-orders', purpose: 'the admin list', expected: '200', compare: ['status'], spec: { kind: 'http', target: { service: 'app', port: 3000 }, method: 'GET', path: '/admin/orders', ...(role ? { role } : {}), timeoutMs: 30_000 } },
            },
        ],
        tests: [],
        claims: [],
        cannotProve: [],
    },
    rejected: [],
    usage,
    steps: 2,
});

describe('RuntimeAgent and probe roles', () => {
    it('tells the planner the roles by name, header and variable name, and never a value', async () => {
        const p = planner([planned('admin')]);
        await new RuntimeAgent(noLlm, machine(), p.client).plan({ ...input, roles: runRolesOf({ ...ROLES, user: { header: 'Authorization', scheme: 'Bearer', service: 'app', env: 'API_TOKEN' } }) });
        const body = RunPlanRequestSchema.parse(p.calls[0].body);
        expect(body.roles).toEqual([
            { name: 'admin', header: 'X-Admin-Token', env: 'ADMIN_TOKEN' },
            { name: 'user', header: 'Authorization', scheme: 'Bearer', env: 'API_TOKEN' },
        ]);
        expect(JSON.stringify(p.calls)).not.toContain(SECRET);
    });

    it('a full recipe and a full set of test accounts still make a plan request the product accepts', async () => {
        const { RunRoles } = await import('../run/probe-roles');
        const { ROLE_LIMITS } = await import('@libs/runtime/protocol/recipe');
        const { MAX_ENVIRONMENT_ACCOUNTS } = await import('@libs/runtime/contracts/environment-bindings');
        const recipe = Object.fromEntries(Array.from({ length: ROLE_LIMITS.roles }, (_, i) => [`r${i}`, { header: 'X-Token', service: 'app', env: `TOKEN_${i}` }]));
        const logins = Object.fromEntries(Array.from({ length: MAX_ENVIRONMENT_ACCOUNTS }, (_, i) => [`a${i}`, { reference: 'sealed', emailReference: 'sealed-email' }])) as never;
        const p = planner([planned()]);
        await new RuntimeAgent(noLlm, machine(), p.client).plan({ ...input, roles: new RunRoles(recipe as never, {}, undefined, logins) });
        const body = RunPlanRequestSchema.parse(p.calls[0].body);
        expect(body.roles).toHaveLength(ROLE_LIMITS.roles + MAX_ENVIRONMENT_ACCOUNTS);
    });

    // docs/runtime/environment-login.md: the planner plans a screen behind the login as signed in, told only where the
    // login is and what shows once signed in; the selectors it fills and the credential never reach it.
    it('tells the planner the recipe declares a login by its path and signed-in selector, and nothing else of it', async () => {
        const login = { path: '/login', email: { value: 'qa-user@example.test' }, password: { service: 'app', env: 'E2E_PASSWORD' }, emailSelector: 'input[name=email]', passwordSelector: 'input[type=password]', submitSelector: 'button[type=submit]', signedInSelector: '[data-testid=user-menu]' };
        const p = planner([planned('admin')]);
        await new RuntimeAgent(noLlm, machine(), p.client).plan({ ...input, roles: runRolesOf(ROLES, undefined, login as any) });
        const body = RunPlanRequestSchema.parse(p.calls[0].body);
        expect(body.browserLogin).toEqual({ path: '/login', signedInSelector: '[data-testid=user-menu]' });
        expect(JSON.stringify(p.calls)).not.toContain('qa-user@example.test');
        expect(JSON.stringify(p.calls)).not.toContain('E2E_PASSWORD');
        const without = planner([planned('admin')]);
        await new RuntimeAgent(noLlm, machine(), without.client).plan({ ...input, roles: runRolesOf(ROLES) });
        expect(RunPlanRequestSchema.parse(without.calls[0].body).browserLogin).toBeUndefined();
    });

    it('masks the value out of what an exploration command printed before the model reads it', async () => {
        const p = planner([{ status: 'explore', commands: ['curl -s -H "X-Admin-Token: $ADMIN_TOKEN" http://app:3000/admin/orders'], usage, steps: 1 } as any, planned('admin')]);
        const m = machine();
        await new RuntimeAgent(noLlm, m, p.client).plan({ ...input, roles: runRolesOf(ROLES) });
        // the value was read from the service the role names, so the output could be masked
        expect(m.execs[0]).toEqual({ command: 'printenv ADMIN_TOKEN', service: 'app' });
        const second = JSON.stringify(p.calls[1].body);
        expect(second).toContain('[redacted:role]');
        expect(JSON.stringify(p.calls)).not.toContain(SECRET);
        // the command itself holds the variable, never the value
        expect(second).toContain('$ADMIN_TOKEN');
    });

    describe('a role value the model wrote', () => {
        const b64 = Buffer.from(SECRET).toString('base64');
        const refused = async (command: string) => {
            const p = planner([{ status: 'explore', commands: [command], usage, steps: 1 } as any, planned('admin')]);
            const m = machine();
            const plan = await new RuntimeAgent(noLlm, m, p.client).plan({ ...input, roles: runRolesOf(ROLES) });
            return { p, m, plan };
        };
        const ran = (m: ReturnType<typeof machine>) => m.execs.filter((e: any) => !e.command.startsWith('printenv'));

        it.each([
            ['raw', `curl -H "X-Admin-Token: ${SECRET}" http://app:3000/admin/orders`],
            ['base64', `echo ${b64} | base64 -d`],
        ])('refuses a command holding the value (%s): it does not run, the model is told to use the variable, and nothing keeps the value', async (_n, command) => {
            const { p, m, plan } = await refused(command);
            expect(ran(m)).toHaveLength(0);
            const second = JSON.stringify(p.calls[1].body);
            expect(second).toContain('$ADMIN_TOKEN');
            expect(second).toContain('refused');
            expect(JSON.stringify(p.calls)).not.toContain(SECRET);
            expect(JSON.stringify(p.calls)).not.toContain(b64);
            expect(JSON.stringify(plan)).not.toContain(SECRET);
            expect(JSON.stringify(plan)).not.toContain(b64);
            expect(JSON.stringify(plan.exploration)).toContain('[redacted:role]');
        });

        it('runs the same command written with the variable', async () => {
            const { m } = await refused('curl -s -H "X-Admin-Token: $ADMIN_TOKEN" http://app:3000/admin/orders');
            expect(ran(m)).toHaveLength(1);
        });

        it('rejects a probe or a given request that holds the value, naming the variable and not the value', async () => {
            const plan = planned('admin') as any;
            plan.plan.probes[0].given = [{ method: 'POST', path: '/x', headers: { 'X-Admin-Token': SECRET } }];
            const out = await new RuntimeAgent(noLlm, machine(), planner([plan]).client).plan({ ...input, roles: runRolesOf(ROLES) });
            expect(out.probes).toHaveLength(0);
            const reasons = out.rejected.map((r) => r.reason).join('\n');
            expect(reasons).toContain('$ADMIN_TOKEN');
            expect(reasons).not.toContain(SECRET);
            expect(JSON.stringify(out)).not.toContain(SECRET);
        });
        it('drops a test whose command holds the value and masks it in claims and cannotProve', async () => {
            const plan = planned('admin') as any;
            plan.plan.tests = [{ id: 't1', path: 'src/admin.spec.ts', command: `npx jest src/admin.spec.ts --testNamePattern ${SECRET}`, entryPoint: 'GET /admin/orders' }];
            plan.plan.claims = [{ text: `the header ${SECRET} is accepted`, probeId: 'admin-orders' }];
            plan.plan.cannotProve = [`GET /other: needs ${b64}`];
            const out = await new RuntimeAgent(noLlm, machine(), planner([plan]).client).plan({ ...input, roles: runRolesOf(ROLES) });
            expect(out.tests).toHaveLength(0);
            expect(out.rejected.map((r) => r.reason).join('\n')).toContain('$ADMIN_TOKEN');
            expect(JSON.stringify(out)).not.toContain(SECRET);
            expect(JSON.stringify(out)).not.toContain(b64);
            expect(out.claims[0].text).toContain('[redacted:role]');
        });

        it('refuses a value that JSON escapes (a quote and a backslash in it)', async () => {
            const odd = 'ab"cd\\ef-1234';
            const plan = planned('admin') as any;
            plan.plan.probes[0].given = [{ method: 'POST', path: '/x', headers: { 'X-Admin-Token': odd } }];
            const out = await new RuntimeAgent(noLlm, machine(odd), planner([plan]).client).plan({ ...input, roles: runRolesOf(ROLES) });
            expect(out.probes).toHaveLength(0);
            expect(JSON.stringify(out.rejected)).toContain('$ADMIN_TOKEN');
        });
    });

    it('keeps a probe whose role is declared and refuses one whose role is not', async () => {
        const ok = await new RuntimeAgent(noLlm, machine(), planner([planned('admin')]).client).plan({ ...input, roles: runRolesOf(ROLES) });
        expect(ok.probes).toHaveLength(1);
        const bad = await new RuntimeAgent(noLlm, machine(), planner([planned('root')]).client).plan({ ...input, roles: runRolesOf(ROLES) });
        expect(bad.probes).toHaveLength(0);
        expect(bad.rejected.map((r) => r.reason).join('\n')).toContain('role "root" is not declared in the recipe');
        const none = await new RuntimeAgent(noLlm, machine(), planner([planned('admin')]).client).plan(input);
        expect(none.probes).toHaveLength(0);
    });

    it('sends the reconnaissance probe with its header and masks the answer the planner reads', async () => {
        const p = planner([planned('admin')]);
        const m = machine();
        const plan = await new RuntimeAgent(noLlm, m, p.client).plan({ ...input, roles: runRolesOf(ROLES) });
        const sent = m.probes.filter((s: any) => s.path === '/admin/orders');
        expect(sent.length).toBeGreaterThan(0);
        for (const s of sent) {
            expect(s).not.toHaveProperty('role');
            expect(s.headers['X-Admin-Token']).toBe(SECRET);
        }
        // the plan keeps the role, never the value
        expect(JSON.stringify(plan)).not.toContain(SECRET);
        expect((plan.probes[0].probe.spec as any).role).toBe('admin');
        expect(JSON.stringify(p.calls)).not.toContain(SECRET);
    });
});

describe('what the planner is told beside the diff', () => {
    it("gives the live planner the recipe's notes, which never go in the request the product checks", async () => {
        const p = planner([planned()]);
        const client = Object.assign(p.client, { live: true });
        await new RuntimeAgent(noLlm, machine(), client).plan({ ...input, howItRuns: { recipePath: 'compose.yml', recipe: 'version: 1', notes: 'POST /__stubs' } } as any);
        expect((p.calls[0] as any).live.recipeNotes).toBe('POST /__stubs');
        expect(() => RunPlanRequestSchema.parse(p.calls[0].body)).not.toThrow();
    });

    it("sends the author's words and the recipe, cut to what the product accepts", async () => {
        const p = planner([planned()]);
        await new RuntimeAgent(noLlm, machine(), p.client).plan({ ...input, pullRequest: { title: 't'.repeat(5_000), description: 'd'.repeat(60_000) }, howItRuns: { recipePath: 'compose.yml', recipe: 'r'.repeat(60_000) } } as any);
        const body = RunPlanRequestSchema.parse(p.calls[0].body);
        expect([body.pullRequest!.title!.length, body.pullRequest!.description!.length, body.howItRuns!.recipe.length]).toEqual([1_024, 4_000, 4_000]);
    });
});
