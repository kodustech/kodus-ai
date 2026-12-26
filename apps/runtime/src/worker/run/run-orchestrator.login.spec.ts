import { ConfiguredLoginsSchema, type ConfiguredLogins } from '@libs/runtime/contracts/environment-bindings';
import { loginPlaceholder, signedInWithoutForm } from '@libs/runtime/contracts/login-session';
import { shopRunRequest } from '../../e2e/fixtures';
import type { LoginModelLoop } from '../agent/login-learner';
import { runRuntimeRun } from './run-orchestrator';
import type { LoginScripts } from './pg-login-scripts';
import { inMemoryRunDeps } from './testing';

const script = {
    steps: [{ goto: '/login' }, { fill: ['#e', loginPlaceholder('admin', 'email')] }, { fill: ['#p', loginPlaceholder('admin', 'password')] }, { click: 'button' }],
    signedIn: '#avatar',
};
// The real shape: parsed by the contract's own schema (sealed pointers, no email).
const logins: ConfiguredLogins = ConfiguredLoginsSchema.parse({ admin: { reference: 'sealed:v1:ref-xxxxxxxx', emailReference: 'sealed:v1:email-xxxxxxxx', loginPath: '/login' } });

async function planWithRole(roleOn: 'probe' | 'given' = 'probe') {
    const first = inMemoryRunDeps();
    const asked: any[] = [];
    first.deps.pastPlans = { find: async (q: any) => void asked.push(q) } as never;
    const made = jest.spyOn(first.deps.agent, 'plan');
    const a = shopRunRequest();
    await first.projection.upsert(a.runId, { runId: a.runId } as never).catch(() => undefined);
    await runRuntimeRun(a, first.deps);
    const plan = (await made.mock.results[0].value) as any;
    plan.probes = plan.probes.map((p: any) => {
        if (p.probe.spec.kind !== 'http') return p;
        if (roleOn === 'given') return { ...p, given: [{ method: 'GET', path: '/seed', role: 'admin' }] };
        return { ...p, probe: { ...p.probe, spec: { ...p.probe.spec, role: 'admin' } } };
    });
    return { plan, key: asked[0]?.key as string };
}

async function run(loop: LoginModelLoop, openResults: Array<'open' | 'fail'>, snapshotOf: (canary: string) => string = () => 'login form', pullRequest: Record<string, unknown> = {}, seeded = false, roleOn: 'probe' | 'given' = 'probe', tweak?: (h: ReturnType<typeof inMemoryRunDeps>) => void) {
    const { plan, key } = await planWithRole(roleOn);
    const h = inMemoryRunDeps();
    h.deps.pastPlans = { find: async () => ({ runId: 'x', plan: { ...plan, reuseKey: key } }) } as never;
    const store = new Map<string, unknown>();
    if (seeded) store.set('admin', script);
    const marked: unknown[] = [];
    const recorded: string[] = [];
    h.deps.loginScripts = { get: async (s) => store.get(s.role) as never, saveLearned: async (s, _d, sc) => void store.set(s.role, sc), markUnavailable: async () => undefined, clearUnavailable: async () => undefined, markFailed: async (_s, _d, f) => void marked.push(f), noteOpened: async (s) => void recorded.push(s.role) } as LoginScripts;
    h.deps.loginLoop = () => loop;
    const sides: string[] = [];
    const base = shopRunRequest({ configuredLogins: logins });
    const req = { ...base, pullRequest: { ...base.pullRequest, ...pullRequest } };
    const canary = h.deps.canaries.forRun(req)[0].value;
    const exploreClaims: string[] = [];
    h.deps.env.exploreBrowser = async (claimId: string) => (exploreClaims.push(claimId), { status: 'observed', snapshot: snapshotOf(canary), candidates: [], actionsCompleted: 1, durationMs: 1, cliCalls: 1, truncated: false }) as never;
    h.deps.env.openSession = async (claimId: string) => {
        sides.push(claimId);
        return (openResults.shift() === 'open' ? { status: 'open', durationMs: 1 } : { status: 'failed', code: 'not_signed_in', step: 2, durationMs: 1 }) as never;
    };
    // The cells name loginSessions (the hub reports it on the claim), as every Kodus cell of this release does.
    const acquire = h.deps.env.acquire.bind(h.deps.env);
    h.deps.env.acquire = async (...a: Parameters<typeof acquire>) => {
        const c = await acquire(...a);
        return 'claimId' in c ? { ...c, capabilities: { ...c.capabilities, environmentBindings: 'v1' as const, loginSessions: 'v1' as const } } : c;
    };
    tweak?.(h);
    await h.projection.upsert(req.runId, { runId: req.runId } as never).catch(() => undefined);
    const result = await runRuntimeRun(req, h.deps).catch((e) => ({ error: e }));
    return { result, store, marked, recorded, sides, h, req, exploreClaims };
}

describe('learned login in a Run', () => {
    it('learns a role with no script on base, stores it, then opens it on both sides', async () => {
        const out = await run(async (_p, handle) => void (await handle('save_login', script)), ['open', 'open', 'open']);
        expect(out.store.get('admin')).toEqual(script);
        expect(out.sides.length).toBeGreaterThanOrEqual(3);
        expect(new Set(out.sides).size).toBe(2);
    });
    // Regression: an environment with a secret for the app never learned a sign-in, though its machine opens sessions.
    it('learns on a machine whose app holds a secret, where no page can be looked at', async () => {
        const said: string[] = [];
        const { signedIn, ...draft } = script;
        const out = await run(async (_p, handle) => {
            said.push(await handle('explore', { steps: [{ goto: '/login' }] }), await handle('save_login', draft), await handle('save_login', { ...draft, signedIn }));
        }, ['open', 'open', 'open', 'open'], undefined, {}, false, 'probe', (h) => {
            h.deps.env.exploreBrowser = async () => ({ code: 'credential_scope' }) as never;
            const acquire = h.deps.env.acquire.bind(h.deps.env);
            h.deps.env.acquire = async (...a: Parameters<typeof acquire>) => ({ ...(await acquire(...a)), holdsAppSecret: true }) as never;
        });
        expect(said[0]).toContain('could not run');
        expect(said[2]).toBe('Signed in. Done.');
        expect(out.store.get('admin')).toEqual({ ...draft, signedIn: signedInWithoutForm(draft.steps as never, signedIn) });
        expect(out.marked).toEqual([]);
        expect(new Set(out.sides).size).toBe(2);
    });
    // Regression: the model guessed a selector on a page it could not see, and the account screen said its sign-in failed.
    it('marks nothing on the account when a sign-in written on a machine that refuses looks does not open', async () => {
        const looked: unknown[] = [];
        const out = await run(async (_p, handle) => void (await handle('save_login', script), await handle('save_login', script)), ['fail', 'fail', 'fail', 'fail'], undefined, {}, false, 'probe', (h) => {
            h.deps.env.exploreBrowser = async (_c: string, r: unknown) => (looked.push(r), { code: 'transport_lost', stepId: 's' }) as never;
            const acquire = h.deps.env.acquire.bind(h.deps.env);
            h.deps.env.acquire = async (...a: Parameters<typeof acquire>) => ({ ...(await acquire(...a)), refusesLooks: true }) as never;
        });
        expect(out.sides.length).toBeGreaterThan(0);
        expect(looked).toEqual([]);
        expect(out.marked).toEqual([]);
        expect(out.store.size).toBe(0);
    });
    it.each([['an ordinary machine', {}, true], ['a machine whose app holds a secret', { holdsAppSecret: true }, true], ['a worker with no model to learn with', {}, false]])('tells the planner whether a role with no script is still learned: %s', async (_what, claim, learns) => {
        const seen: boolean[] = [];
        await run(async () => undefined, [], undefined, {}, false, 'probe', (h) => {
            h.deps.pastPlans = undefined;
            if (!learns) h.deps.loginLoop = undefined;
            const plan = h.deps.agent.plan.bind(h.deps.agent);
            h.deps.agent.plan = async (input: any) => (seen.push(input.roles.stillLearned('admin')), plan(input));
            const acquire = h.deps.env.acquire.bind(h.deps.env);
            h.deps.env.acquire = async (...a: Parameters<typeof acquire>) => ({ ...(await acquire(...a)), ...claim }) as never;
        });
        expect(seen[0]).toBe(learns);
    });
    describe('a stored script while the Run is planned', () => {
        const planning = async (pullRequest: Record<string, unknown>, claim: Record<string, unknown>) => {
            let opened: unknown = 'no roles';
            await run(async () => undefined, ['open', 'open', 'open', 'open'], undefined, pullRequest, true, 'probe', (h) => {
                h.deps.pastPlans = undefined;
                const plan = h.deps.agent.plan.bind(h.deps.agent);
                h.deps.agent.plan = async (input: any) => {
                    if (input.roles?.sessionRoleNames().includes('admin')) opened = await input.roles.ensureSession(h.deps.env, input.baseClaimId, 'admin', 'plan');
                    return plan(input);
                };
                const acquire = h.deps.env.acquire.bind(h.deps.env);
                h.deps.env.acquire = async (...a: Parameters<typeof acquire>) => ({ ...(await acquire(...a)), ...claim }) as never;
            });
            return opened;
        };
        it.each([[true], [false]])('is recorded as working when the planner signs in with it, also on a machine whose app holds a secret (%s)', async (holdsAppSecret) => {
            let whilePlanning: number | undefined;
            const out = await run(async () => undefined, ['open', 'open', 'open', 'open'], undefined, {}, true, 'probe', (h) => {
                h.deps.pastPlans = undefined;
                const noted: string[] = [];
                h.deps.loginScripts!.noteOpened = async (s) => void noted.push(s.role);
                const plan = h.deps.agent.plan.bind(h.deps.agent);
                h.deps.agent.plan = async (input: any) => {
                    if (input.signIn) await input.signIn(['admin']);
                    else await input.roles.ensureSession(h.deps.env, input.baseClaimId, 'admin', 'plan');
                    whilePlanning = noted.length;
                    return plan(input);
                };
                const acquire = h.deps.env.acquire.bind(h.deps.env);
                h.deps.env.acquire = async (...a: Parameters<typeof acquire>) => ({ ...(await acquire(...a)), ...(holdsAppSecret ? { holdsAppSecret } : {}) }) as never;
            });
            expect(out.sides.length).toBeGreaterThan(0);
            expect(whilePlanning).toBe(1);
        });
        it('opens on a machine whose app holds a secret', async () => {
            expect(await planning({}, { holdsAppSecret: true })).toEqual({ ok: true });
        });
        it.each([{ fork: true }, { authorIsBot: true }])('is not even known to the planner of a pull request nobody in the organization reviewed (%j)', async (pr) => {
            expect(await planning(pr, {})).toBe('no roles');
        });
    });
    describe('a stored script that failed while the Run was planned', () => {
        const dropped = async (failure: { code: string; step?: number }) => {
            const unreadable: string[] = [];
            const out = await run(async () => undefined, [], undefined, {}, true, 'probe', (h) => {
                h.deps.pastPlans = undefined;
                h.deps.loginScripts!.markUnavailable = async (s) => void unreadable.push(s.role);
                const plan = h.deps.agent.plan.bind(h.deps.agent);
                // The plan was told not to name the account again, and names it nowhere.
                h.deps.agent.plan = async (input: any) => (input.roles.withholdSession('admin', { ...failure, at: new Date() }), plan(input));
            });
            return { marked: out.marked, unreadable };
        };
        it('is learned again by the next Run, though the plan dropped the account', async () => {
            expect(await dropped({ code: 'not_signed_in', step: 2 })).toEqual({ marked: [{ code: 'not_signed_in', step: 2 }], unreadable: [] });
        });
        it('never counts against a script another Run verified after the sign-in was tried', async () => {
            let clock = 0;
            let verified = Infinity;
            const since: Array<number | undefined> = [];
            await run(async () => undefined, ['fail'], undefined, {}, true, 'probe', (h) => {
                h.deps.pastPlans = undefined;
                h.deps.loginScripts!.databaseTime = async () => new Date(++clock);
                h.deps.loginScripts!.markFailed = async (_s, _d, _f, at) => void since.push(at?.getTime());
                const plan = h.deps.agent.plan.bind(h.deps.agent);
                h.deps.agent.plan = async (input: any) => {
                    const opened = await input.roles.ensureSession(h.deps.env, input.baseClaimId, 'admin', 'plan');
                    input.roles.withholdSession('admin', opened);
                    // The other Run learns while this one is still planning.
                    verified = ++clock;
                    return plan(input);
                };
            });
            expect(since).toHaveLength(1);
            expect(since[0]).toBeLessThan(verified);
        });
        it('notes a credential that could not be read', async () => {
            expect(await dropped({ code: 'credential_unavailable' })).toEqual({ marked: [], unreadable: ['admin'] });
        });
        it.each(['timeout', 'runner_failed', 'unavailable'])('marks nothing for what says nothing about the account (%s)', async (code) => {
            expect(await dropped({ code })).toEqual({ marked: [], unreadable: [] });
        });
    });
    it('a role only a given request names is learned and opened on both sides too', async () => {
        const out = await run(async (_p, handle) => void (await handle('save_login', script)), ['open', 'open', 'open'], undefined, {}, false, 'given');
        expect(out.store.get('admin')).toEqual(script);
        expect(new Set(out.sides).size).toBe(2);
    });
    it('the PR side never learns: exploration and the learning open run on the base claim only', async () => {
        const out = await run(async (_p, handle) => { await handle('explore', { steps: [{ goto: '/login' }], viewport: { width: 1280, height: 800 }, timeoutMs: 20_000 }); await handle('save_login', script); }, ['open', 'open', 'open']);
        const base = out.sides[0];
        expect(out.exploreClaims.length).toBeGreaterThan(0);
        expect(new Set(out.exploreClaims)).toEqual(new Set([base]));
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
    it.each([['the page Kody opens first', 0, []], ['a page the model asks for', 1, ['Stopped: the login cannot go on.']]])('a canary in %s stops the learning: nothing is stored as learned', async (_where, clean, reads) => {
        const seen: string[] = [];
        let pages = 0;
        const out = await run(async (_p, handle) => { seen.push(await handle('explore', { steps: [{ goto: '/login' }], viewport: { width: 1280, height: 800 }, timeoutMs: 20_000 })); await handle('save_login', script); }, ['open', 'open', 'open'], (c) => (pages++ < clean ? 'a sign-in page' : `page ${c}`));
        expect(out.store.has('admin')).toBe(false);
        // The model reads a fixed stop, never the canary nor the error: the SDK would hand a thrown error back to the model.
        expect(seen).toEqual(reads);
        // The Run halts on it as on a canary anywhere else: a security event, no probe after it.
        expect(out.result).toMatchObject({ state: 'halted' });
        expect(await out.h.projection.get(out.req.runId)).toMatchObject({ state: 'halted', securityEvent: { kind: 'canary', where: 'llm_prompt' } });
    });
    it('the learning runs under the Run\'s stop and deadline: its loop gets a signal, and a stopped Run learns nothing', async () => {
        const signals: Array<AbortSignal | undefined> = [];
        const out = await run(async (_p, handle) => void (await handle('save_login', script)), ['open', 'open', 'open'], undefined, {}, false, 'probe', (h) => {
            const loop = h.deps.loginLoop!;
            h.deps.loginLoop = (a) => (signals.push(a.signal), loop(a));
        });
        expect(out.store.get('admin')).toEqual(script);
        expect(signals).toHaveLength(1);
        expect(signals[0]).toBeInstanceOf(AbortSignal);
        expect(signals[0]!.aborted).toBe(false);

        let called = false;
        const stop = new AbortController();
        const stopped = await run(async () => void (called = true), ['open', 'open', 'open'], undefined, {}, false, 'probe', (h) => {
            const step = h.deps.step;
            // The Run is stopped once testing starts: learning comes after planning, so it reads the signal stopped.
            h.deps.cancellationSignal = () => stop.signal;
            h.deps.step = (async (name: string, fn: () => Promise<unknown>) => {
                if (name === 'testing:at') stop.abort();
                return step(name as never, fn as never);
            }) as never;
        });
        expect(called).toBe(false);
        expect(stopped.store.has('admin')).toBe(false);
    });
    it('the Run\'s stop is read inside a step, where the engine sets it: a Run stopped before learning learns nothing', async () => {
        let called = false;
        let stop = new AbortController();
        const stopped = await run(async () => void (called = true), ['open', 'open', 'open'], undefined, {}, false, 'probe', (h) => {
            const step = h.deps.step;
            let depth = 0;
            // As DBOS: the workflow's cancel signal exists only while a step runs (DBOS.stepStatus), never between steps.
            h.deps.cancellationSignal = () => (depth > 0 ? stop.signal : undefined);
            // The stop covers the learning only: the first script read after it (the learner's, or the precheck's) lets the
            // replay go on, so this case looks at the learning alone.
            const get = h.deps.loginScripts!.get;
            h.deps.loginScripts!.get = async (...a) => {
                if (stop.signal.aborted) stop = new AbortController();
                return get(...a);
            };
            h.deps.step = (async (name: string, fn: () => Promise<unknown>) => {
                if (name === 'testing:at') stop.abort();
                depth += 1;
                try {
                    return await step(name as never, fn as never);
                } finally {
                    depth -= 1;
                }
            }) as never;
        });
        expect(called).toBe(false);
        expect(stopped.store.has('admin')).toBe(false);
    });
    // Regression: an account whose login failed was learned again after the plan, at minutes a time.
    it('an account the planner already tried is not learned again after the plan', async () => {
        let learned = 0;
        const out = await run(async (_p, handle) => { learned += 1; await handle('save_login', script); await handle('save_login', script); }, ['fail', 'fail'], undefined, {}, false, 'probe', (h) => {
            const pastPlan = h.deps.pastPlans!.find;
            h.deps.pastPlans = undefined as never;
            h.deps.agent.plan = (async (input: any) => {
                await input.signIn(['admin']);
                await input.signIn(['admin']);
                expect(input.roles.sessionFailureOf('admin')).toBeDefined();
                return ((await pastPlan({} as never)) as any).plan;
            }) as never;
        });
        expect(learned).toBe(1);
        expect(out.store.has('admin')).toBe(false);
        expect(JSON.stringify([out.result, await out.h.projection.get(out.req.runId)])).toContain('login of role');
    });
    it('a Run resumed after its plan asks for the same steps, though only the first process saw the planner sign in', async () => {
        const recorded = new Map<string, unknown>();
        let asked: string[] = [];
        let planned = 0;
        const out = await run(async (_p, handle) => void (await handle('save_login', script)), ['open', 'open', 'open'], undefined, {}, false, 'probe', (h) => {
            const reused = h.deps.pastPlans!.find;
            delete (h.deps as { pastPlans?: unknown }).pastPlans;
            h.deps.agent.plan = (async (input: any) => {
                planned++;
                await input.signIn(['admin']);
                return ((await reused({} as never)) as any).plan;
            }) as never;
            const step = h.deps.step;
            h.deps.step = (async (name: string, fn: () => Promise<unknown>) => {
                asked.push(name);
                if (recorded.has(name)) return structuredClone(recorded.get(name));
                const done = await step(name as never, fn as never);
                recorded.set(name, structuredClone(done));
                return done;
            }) as never;
        });
        const first = asked;
        expect(planned).toBe(1);
        expect(out.store.get('admin')).toEqual(script);
        asked = [];
        // Another process: nothing but the recorded steps is left of the first one.
        await runRuntimeRun(out.req, out.h.deps);
        expect(planned).toBe(1);
        expect(asked).toEqual(first);
    });
    it('a base cell that does not name loginSessions learns nothing: no exploration, no model turn, nothing marked', async () => {
        let called = false;
        const out = await run(async () => void (called = true), ['open', 'open', 'open'], undefined, {}, false, 'probe', (h) => {
            const acquire = h.deps.env.acquire.bind(h.deps.env);
            h.deps.env.acquire = async (...a: Parameters<typeof acquire>) => {
                const c = await acquire(...a);
                return 'claimId' in c ? { ...c, capabilities: { browserExplore: 'v1' as const } } : c;
            };
        });
        expect(called).toBe(false);
        expect(out.exploreClaims).toEqual([]);
        expect(out.store.has('admin')).toBe(false);
        expect(out.marked).toEqual([]);
    });
    it.each(['base', 'pr'] as const)('an account the %s machine cannot receive is withheld on both sides: no sign-in, nothing marked, the Run ends and says so', async (side) => {
        const out = await run(async () => undefined, ['open', 'open', 'open'], undefined, {}, true, 'probe', (h) => {
            const acquire = h.deps.env.acquire.bind(h.deps.env);
            h.deps.env.acquire = async (...a: Parameters<typeof acquire>) => {
                const c = await acquire(...a);
                return 'claimId' in c && (a[0] as { ref: { side: string } }).ref.side === side ? { ...c, capabilities: { browserExplore: 'v1' as const } } : c;
            };
        });
        expect(out.sides).toEqual([]);
        expect(out.marked).toEqual([]);
        expect(out.result).not.toHaveProperty('error');
        const current = await out.h.projection.get(out.req.runId);
        expect(current).toMatchObject({ undeliveredAccounts: ['admin'] });
        expect(JSON.stringify(current)).toContain('could not reach the test machines');
    });
    it.each([['a fork', { fork: true }], ['a bot author', { authorIsBot: true }]])('%s: no session open on either side, even with a login configured and a script stored', async (_n, pr) => {
        const out = await run(async (_p, handle) => void (await handle('save_login', script)), ['open', 'open', 'open'], undefined, pr, true);
        expect(out.exploreClaims).toEqual([]);
        expect(out.sides).toEqual([]);
    });
});

describe('what a planning knows of the accounts used on its base machine', () => {
    it('nothing was used where this process started the machine; a resumed Run cannot tell', async () => {
        const h = inMemoryRunDeps();
        const req = shopRunRequest({ configuredLogins: logins });
        const acquire = h.deps.env.acquire.bind(h.deps.env);
        h.deps.env.acquire = async (...a: Parameters<typeof acquire>) => {
            const c = await acquire(...a);
            return 'claimId' in c ? { ...c, capabilities: { ...c.capabilities, environmentBindings: 'v1' as const, loginSessions: 'v1' as const } } : c;
        };
        const seen: unknown[] = [];
        h.deps.agent = { plan: async (input: any) => (seen.push(input.roles.mayBeInUse(input.baseClaimId)), Promise.reject(new Error('stop here'))) } as never;
        const record = new Map<string, unknown>();
        const play = async (resumed: boolean) => {
            // As DBOS: a recorded step answers from its record, and one that threw or never ended runs again.
            h.deps.step = (async (name: string, fn: () => Promise<unknown>) => {
                if (resumed && name.startsWith('acquire:') && record.has(name)) return structuredClone(record.get(name));
                const out = await fn();
                record.set(name, structuredClone(out));
                return out;
            }) as never;
            await h.projection.upsert(req.runId, { runId: req.runId } as never).catch(() => undefined);
            await runRuntimeRun(structuredClone(req), h.deps).catch(() => undefined);
        };
        await play(false);
        const fresh = seen.splice(0);
        await play(true);
        expect(fresh.length).toBeGreaterThan(0);
        expect(fresh.every((v) => v === false)).toBe(true);
        expect(seen.length).toBeGreaterThan(0);
        expect(seen.every((v) => v === true)).toBe(true);
    });
});
