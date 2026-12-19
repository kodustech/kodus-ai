import { loginPlaceholder } from '@libs/runtime/contracts/login-session';
import { shopRunRequest } from '../../e2e/fixtures';
import type { LoginModelLoop } from '../agent/login-learner';
import { runRuntimeRun } from './run-orchestrator';
import type { LoginScripts } from './pg-login-scripts';
import { inMemoryRunDeps } from './testing';

const script = {
    steps: [{ goto: '/login' }, { fill: ['#e', loginPlaceholder('admin', 'email')] }, { fill: ['#p', loginPlaceholder('admin', 'password')] }, { click: 'button' }],
    signedIn: '#avatar',
};
const logins = { admin: { email: 'a@example.test', reference: 'sealed-ref-xxxxxxxx', loginPath: '/login' } };

async function planWithRole() {
    const first = inMemoryRunDeps();
    const asked: any[] = [];
    first.deps.pastPlans = { find: async (q: any) => void asked.push(q) } as never;
    const made = jest.spyOn(first.deps.agent, 'plan');
    const a = shopRunRequest();
    await first.projection.upsert(a.runId, { runId: a.runId } as never).catch(() => undefined);
    await runRuntimeRun(a, first.deps);
    const plan = (await made.mock.results[0].value) as any;
    plan.probes = plan.probes.map((p: any) => (p.probe.spec.kind === 'http' ? { ...p, probe: { ...p.probe, spec: { ...p.probe.spec, role: 'admin' } } } : p));
    return { plan, key: asked[0]?.key as string };
}

async function run(loop: LoginModelLoop, openResults: Array<'open' | 'fail'>) {
    const { plan, key } = await planWithRole();
    const h = inMemoryRunDeps();
    h.deps.pastPlans = { find: async () => ({ runId: 'x', plan: { ...plan, reuseKey: key } }) } as never;
    const store = new Map<string, unknown>();
    const marked: unknown[] = [];
    h.deps.loginScripts = { get: async (s) => store.get(s.role) as never, saveLearned: async (s, _d, sc) => void store.set(s.role, sc), markFailed: async (_s, _d, f) => void marked.push(f) } as LoginScripts;
    h.deps.loginLoop = () => loop;
    const sides: string[] = [];
    h.deps.env.exploreBrowser = async () => ({ status: 'observed', snapshot: 'login form', candidates: [], actionsCompleted: 1, durationMs: 1, cliCalls: 1, truncated: false }) as never;
    h.deps.env.openSession = async (claimId: string) => {
        sides.push(claimId);
        return (openResults.shift() === 'open' ? { status: 'open', durationMs: 1 } : { status: 'failed', code: 'not_signed_in', step: 2, durationMs: 1 }) as never;
    };
    const req = shopRunRequest({ configuredLogins: logins } as never);
    await h.projection.upsert(req.runId, { runId: req.runId } as never).catch(() => undefined);
    const result = await runRuntimeRun(req, h.deps);
    return { result, store, marked, sides, h, req };
}

describe('learned login in a Run', () => {
    it('learns a role with no script on base, stores it, then opens it on both sides', async () => {
        const out = await run(async (_p, handle) => void (await handle('save_login', script)), ['open', 'open', 'open']);
        expect(out.store.get('admin')).toEqual(script);
        expect(out.sides.length).toBeGreaterThanOrEqual(3);
        expect(new Set(out.sides).size).toBe(2);
    });
    it('a failed learning withholds the role on both sides; the Run still finishes', async () => {
        const out = await run(async (_p, handle) => { await handle('save_login', script); await handle('save_login', script); }, ['fail', 'fail']);
        expect(out.store.has('admin')).toBe(false);
        expect(out.marked.length).toBeGreaterThan(0);
        const report = JSON.stringify([out.result, await out.h.projection.get(out.req.runId)]);
        expect(report).toContain('login of role');
        expect(out.result).toBeDefined();
    });
});
