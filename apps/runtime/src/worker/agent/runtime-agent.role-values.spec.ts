import type { RunPlanResponse } from '@libs/runtime/contracts/run-plan';

import { runRolesOf } from '../run/probe-roles';
import type { RunPlanCall, RunPlanClient } from './http-run-plan';
import type { LlmGateway } from './llm-gateway';
import { RuntimeAgent } from './runtime-agent';

// A request the model wrote with a role's value in it is refused wherever a plan is played, as it is in the final plan
// (docs/runtime/probe-roles.md): it is not sent, it is not kept as a way in, and the model is told which variable to use.

const VALUE = 'adm-9c41e7d05b2f';
const ROLES = { admin: { header: 'X-Admin-Token', service: 'app', env: 'ADMIN_TOKEN' } };
const JSON_TYPE = { 'Content-Type': 'application/json' };
const noLlm: LlmGateway = { complete: async () => Promise.reject(new Error('the 2-turn loop must not run')) };
const usage = { inputTokens: 1, outputTokens: 1 };
const input = { runId: '11111111-1111-4111-8111-111111111111', attempt: 1, organizationId: 'o', runToken: 't', entryPoints: [{ id: 'GET /me', kind: 'http_route' as const, match: { file: 'a.ts' } }], diffSummary: '', baseClaimId: 'base', targets: [{ service: 'app', port: 3000, kind: 'http' }] };

/** Signs up, then reads /me with the token; `signUp` and `spec` are what the model put in each request. */
const item = (id: string, over: { signUp?: object; spec?: object } = {}) =>
    ({
        entryPoint: 'GET /me',
        assertions: { kind: 'http', status: 200 },
        probe: { id, purpose: 'x', expected: '200', compare: ['status'], spec: { kind: 'http', target: { service: 'app', port: 3000 }, method: 'GET', path: '/me', headers: { Authorization: 'Bearer {{token}}' }, timeoutMs: 1_000, ...over.spec } },
        given: [{ method: 'POST', path: '/signup', headers: JSON_TYPE, body: '{"name":"a","password":"Made-up-1!"}', capture: { token: '$.t' }, ...over.signUp }],
    }) as any;

function machine() {
    const sent: any[] = [];
    const browsed: any[] = [];
    return {
        sent,
        browsed,
        exec: async (_c: string, r: any) => ({ stepId: r.stepId, exitCode: 0, stdout: `${VALUE}\n`, stderr: '', durationMs: 1, transport: 'ok' }),
        probe: async (_c: string, p: any, stepId: string) => {
            sent.push(p.spec);
            return { stepId, imageId: 'img', transport: 'ok', vmHealth: 'ok', durationMs: 1, requests: [], http: { status: 200, headers: { 'content-type': 'application/json' }, body: '{"t":"answered"}' } };
        },
        exploreBrowser: async (_c: string, request: any) => {
            browsed.push(request);
            return { status: 'observed', snapshot: `the page shows ${VALUE}`, candidates: [], actionsCompleted: 0, durationMs: 1, cliCalls: 1, truncated: false };
        },
    } as any;
}

async function live(play: (planner: any) => Promise<unknown>) {
    const env = machine();
    const saved: unknown[] = [];
    let seen: any;
    const client = {
        live: true,
        plan: async (call: RunPlanCall): Promise<RunPlanResponse> => {
            seen = await play(call.live);
            return { status: 'no_plan', reason: 'done', rejected: [], usage, steps: 1 };
        },
    } as RunPlanClient;
    await new RuntimeAgent(noLlm, env, client).plan({ ...input, baseCapabilities: { browserExplore: 'v1' }, roles: runRolesOf(ROLES), access: { known: async () => undefined, proved: async (a: unknown) => void saved.push(a) } } as any);
    return { env, saved, seen };
}

describe('a role value the model wrote in a rehearsal', () => {
    it.each([
        ['a given header', { signUp: { headers: { ...JSON_TYPE, 'X-Admin-Token': VALUE } } }],
        ['a given body', { signUp: { body: JSON.stringify({ key: VALUE }) } }],
        ['a given body, encoded', { signUp: { body: JSON.stringify({ key: Buffer.from(VALUE).toString('base64') }) } }],
        ['the probe', { spec: { headers: { 'Authorization': 'Bearer {{token}}', 'X-Admin-Token': VALUE } } }],
        ['the path of the probe', { spec: { path: `/me?key=${VALUE}` } }],
    ])('in %s: nothing of the probe is sent or kept, and the answer names the variable', async (_where, over) => {
        const r = await live((planner) => planner.rehearse([item('literal', over)]));
        expect(r.env.sent).toEqual([]);
        expect(r.saved).toEqual([]);
        expect(r.seen).toHaveLength(1);
        expect(r.seen[0]).toMatchObject({ probeId: 'literal' });
        expect(r.seen[0].doubts.join()).toContain('$ADMIN_TOKEN');
        expect(JSON.stringify(r.seen)).not.toContain(VALUE);
    });

    it('the other probes of the same plan are played and answered in the order of the plan', async () => {
        const r = await live((planner) => planner.rehearse([item('literal', { spec: { path: `/me?key=${VALUE}` } }), item('clean')]));
        expect(r.seen.map((a: any) => [a.probeId, a.status])).toEqual([['literal', undefined], ['clean', 200]]);
        expect(r.env.sent.map((s: any) => s.path)).toEqual(['/signup', '/me', '/me']);
        expect(r.saved).toHaveLength(1);
    });
});

const exploration = (path: string) => ({ steps: [{ goto: path }], viewport: { width: 1_280, height: 720 }, timeoutMs: 5_000 });

describe('a role value in an exploration of the base application', () => {
    it('is masked in what the page showed', async () => {
        const r = await live((planner) => planner.browse(exploration('/')));
        expect(r.env.browsed).toHaveLength(1);
        expect(r.seen.snapshot).toBe('the page shows [redacted:role]');
    });

    it('is not sent when the model wrote it', async () => {
        const r = await live((planner) => planner.browse(exploration(`/?key=${VALUE}`)));
        expect(r.env.browsed).toEqual([]);
        expect(r.seen).toBeUndefined();
    });
});

describe('a role value in a plan sent back for a revision', () => {
    it('is not in the next round', async () => {
        const calls: string[] = [];
        const plan = { probes: [item('literal', { spec: { path: `/me?key=${VALUE}` } }), item('clean')], tests: [], claims: [], cannotProve: [] };
        const env = machine();
        env.probe = async (_c: string, p: any, stepId: string) => ({ stepId, imageId: 'img', transport: 'ok', vmHealth: 'ok', durationMs: 1, requests: [], http: { status: p.spec.path === '/me' ? 404 : 200, headers: { 'content-type': 'application/json' }, body: '{"t":"answered"}' } });
        const client: RunPlanClient = { plan: async (call) => (calls.push(JSON.stringify(call.body)), { status: 'planned', plan, rejected: [], usage, steps: 1 }) };
        await new RuntimeAgent(noLlm, env, client).plan({ ...input, roles: runRolesOf(ROLES) } as any);
        expect(calls).toHaveLength(2);
        expect(calls[1]).toContain('"clean"');
        expect(calls[1]).not.toContain(VALUE);
    });
});
