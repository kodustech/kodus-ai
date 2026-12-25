import { LoginScriptSchema, formGoneSelector, loginPlaceholder, signedInWithoutForm, type SessionOpenResult } from '@libs/runtime/contracts/login-session';

import type { LoginScripts } from '../run/pg-login-scripts';
import { explorePlaceholderProblem, learnLogin, loginPrompt, LOGIN_LEARNER_LIMITS, type LoginModelLoop } from './login-learner';

const PASSWORD = 'CANARY-pw-7f3a91';
const EMAIL = 'canary.user+7f3a91@example.test';
const steps = [
    { goto: '/login' },
    { fill: ['#email', loginPlaceholder('admin', 'email')] },
    { fill: ['#password', loginPlaceholder('admin', 'password')] },
    { click: 'button[type=submit]' },
];
const script = { steps, signedIn: '[data-testid=avatar]' };

function harness(open: SessionOpenResult[]) {
    const saved: unknown[] = [];
    const failed: unknown[] = [];
    const unavailable: boolean[] = [];
    const store: LoginScripts = {
        get: async () => undefined,
        saveLearned: async (_s, _d, sc) => void saved.push(sc),
        markUnavailable: async () => void unavailable.push(true),
        clearUnavailable: async () => undefined, noteOpened: async () => undefined,
        markFailed: async (_s, _d, f) => void failed.push(f),
    };
    const wire: string[] = [];
    const env = {
        exploreBrowser: async (_c: string, req: unknown) => {
            wire.push(JSON.stringify(req));
            return { status: 'observed', snapshot: `page with ${PASSWORD} typed`, candidates: [], actionsCompleted: 1, durationMs: 1, cliCalls: 1, truncated: false };
        },
        openSession: async (_c: string, req: unknown) => {
            wire.push(JSON.stringify(req));
            return open.shift() ?? { status: 'failed', code: 'step_failed', durationMs: 1 };
        },
    } as never;
    const modelSaw: string[] = [];
    const guard = (t: string) => {
        const out = t.split(PASSWORD).join('[masked]').split(EMAIL).join('[masked]');
        return out;
    };
    const run = (loop: LoginModelLoop) =>
        learnLogin({ env, loop, store, scope: { organizationId: 'o', environmentId: 'e', role: 'admin' }, recipeDigest: 'd', baseClaimId: 'c', runId: 'r', attempt: 1, loginPath: '/login', guard, log: { info: () => undefined } }).then((r) => ({ r, saved, failed, unavailable, wire, modelSaw }));
    return { run, modelSaw };
}

describe('login learner', () => {
    it('stores only a script that opened, and the model reads no value', async () => {
        const h = harness([{ status: 'open', carries: ['cookies'], durationMs: 5 }]);
        const { r, saved, wire, modelSaw } = await h.run(async (prompt, handle) => {
            h.modelSaw.push(prompt);
            h.modelSaw.push(await handle('explore', { steps: [{ goto: '/login' }], viewport: { width: 1280, height: 800 }, timeoutMs: 20_000 }));
            h.modelSaw.push(await handle('save_login', script));
        });
        expect(r).toEqual({ status: 'learned' });
        expect(saved).toHaveLength(1);
        const everything = [...modelSaw, ...wire, JSON.stringify(saved)].join('\n');
        expect(everything).not.toContain(PASSWORD);
        expect(everything).not.toContain(EMAIL);
        expect(modelSaw.join('\n')).toContain('[masked]');
        expect(modelSaw[0]).toContain('{{kody:admin.password}}');
    });
    it('does not store a script that failed to open; feeds the closed code back once, then marks failed', async () => {
        const h = harness([{ status: 'failed', code: 'not_signed_in', durationMs: 1 }, { status: 'failed', code: 'not_signed_in', step: 3, durationMs: 1 }]);
        const seen: string[] = [];
        const { r, saved, failed } = await h.run(async (_p, handle) => {
            seen.push(await handle('save_login', script));
            seen.push(await handle('save_login', script));
            seen.push(await handle('save_login', script));
        });
        expect(r).toMatchObject({ status: 'failed', code: 'not_signed_in', step: 3 });
        expect(saved).toHaveLength(0);
        expect(failed).toEqual([{ code: 'not_signed_in', step: 3 }]);
        expect(seen[0]).toContain('not_signed_in');
        expect(seen[2]).toBe('No save attempts left.');
    });
    it('caps exploration rounds and refuses a placeholder anywhere in an exploration', async () => {
        const h = harness([]);
        const out: string[] = [];
        await h.run(async (_p, handle) => {
            out.push(await handle('explore', { steps: [{ goto: `/x?p=${loginPlaceholder('admin', 'password')}` }], viewport: { width: 1280, height: 800 }, timeoutMs: 20_000 }));
            out.push(await handle('explore', { steps: [{ fill: ['#a', loginPlaceholder('other', 'email')] }], viewport: { width: 1280, height: 800 }, timeoutMs: 20_000 }));
            out.push(await handle('explore', { steps: [{ fill: ['#a', `x ${loginPlaceholder('admin', 'email')}`] }], viewport: { width: 1280, height: 800 }, timeoutMs: 20_000 }));
            out.push(await handle('explore', { steps: [{ fill: ['#a', loginPlaceholder('admin', 'email')] }], viewport: { width: 1280, height: 800 }, timeoutMs: 20_000 }));
            for (let i = 0; i < LOGIN_LEARNER_LIMITS.exploreRounds; i++) out.push(await handle('explore', { steps: [{ goto: '/login' }], viewport: { width: 1280, height: 800 }, timeoutMs: 20_000 }));
        });
        expect(out.slice(0, 4).every((t) => t.startsWith('Refused'))).toBe(true);
        expect(out.at(-1)).toContain('No exploration rounds left');
    });
    it('a Run stopped while the session opened saves nothing', async () => {
        const saved: unknown[] = [];
        const failed: unknown[] = [];
        const stop = new AbortController();
        const store: LoginScripts = { get: async () => undefined, saveLearned: async (_s, _d, s) => void saved.push(s), markUnavailable: async () => undefined, clearUnavailable: async () => undefined, noteOpened: async () => undefined, markFailed: async (_s, _d, f) => void failed.push(f) };
        const r = await learnLogin({
            env: { openSession: async () => (stop.abort(), { status: 'open', durationMs: 1 }), exploreBrowser: async () => ({}) } as never,
            loop: async (_p, handle) => void (await handle('save_login', script)),
            store, scope: { organizationId: 'o', environmentId: 'e', role: 'admin' }, recipeDigest: 'd', baseClaimId: 'c', runId: 'r', attempt: 1, loginPath: '/login',
            guard: (t) => t, signal: stop.signal,
        });
        expect(r.status).toBe('failed');
        expect(saved).toHaveLength(0);
        expect(failed).toHaveLength(0);
    });
    it('a canary thrown by the guard aborts with nothing stored as learned', async () => {
        const saved: unknown[] = [];
        const store: LoginScripts = { get: async () => undefined, saveLearned: async (_s, _d, s) => void saved.push(s), markUnavailable: async () => undefined, clearUnavailable: async () => undefined, noteOpened: async () => undefined, markFailed: async () => undefined };
        const r = await learnLogin({
            env: { exploreBrowser: async () => ({ status: 'observed', snapshot: 'x', candidates: [], actionsCompleted: 1, durationMs: 1, cliCalls: 1, truncated: false }), openSession: async () => ({ status: 'open', durationMs: 1 }) } as never,
            loop: async (_p, handle) => void (await handle('explore', { steps: [{ goto: '/login' }], viewport: { width: 1280, height: 800 }, timeoutMs: 20_000 })),
            store, scope: { organizationId: 'o', environmentId: 'e', role: 'admin' }, recipeDigest: 'd', baseClaimId: 'c', runId: 'r', attempt: 1, loginPath: '/login',
            guard: () => { throw new Error('canary'); },
        });
        expect(r.status).toBe('failed');
        expect(saved).toHaveLength(0);
    });
    it('the prompt and the tool texts tell the model to explore signed out and use placeholders only in save_login', () => {
        const p = loginPrompt('admin', '/login');
        expect(p).toContain('explore runs signed out');
        expect(p).toContain('only ever the whole value of a fill step of save_login');
    });
    it('explores and opens only on the base claim', async () => {
        const h = harness([{ status: 'open', durationMs: 1 }]);
        const claims = new Set<string>();
        const env = { exploreBrowser: async (c: string) => (claims.add(c), { status: 'observed', snapshot: 'x', candidates: [], actionsCompleted: 1, durationMs: 1, cliCalls: 1, truncated: false }), openSession: async (c: string) => (claims.add(c), { status: 'open', durationMs: 1 }) } as never;
        await learnLogin({ env, loop: async (_p, handle) => { await handle('explore', { steps: [{ goto: '/login' }], viewport: { width: 1280, height: 800 }, timeoutMs: 20_000 }); await handle('save_login', script); }, store: { get: async () => undefined, saveLearned: async () => undefined, markUnavailable: async () => undefined, clearUnavailable: async () => undefined, noteOpened: async () => undefined, markFailed: async () => undefined }, scope: { organizationId: 'o', environmentId: 'e', role: 'admin' }, recipeDigest: 'd', baseClaimId: 'the-base', runId: 'r', attempt: 1, loginPath: '/login', guard: (t) => t });
        expect([...claims]).toEqual(['the-base']);
        void h;
    });
    it('skips silently when the cell cannot explore or open sessions', async () => {
        const r = await learnLogin({ env: {} as never, loop: async () => undefined, store: {} as never, scope: { organizationId: 'o', environmentId: 'e', role: 'admin' }, recipeDigest: 'd', baseClaimId: 'c', runId: 'r', attempt: 1, loginPath: '/login', guard: (t) => t });
        expect(r.status).toBe('skipped');
        expect(explorePlaceholderProblem('admin', { steps: [{ fill: ['#p', loginPlaceholder('admin', 'password')] }] })).toBeDefined();
        expect(explorePlaceholderProblem('admin', { steps: [{ goto: '/login' }] })).toBeUndefined();
    });
    it('an unreadable credential is the account\'s to fix: no script is marked failed and the model is not asked again', async () => {
        const h = harness([{ status: 'failed', code: 'credential_unavailable', durationMs: 1 }, { status: 'open', durationMs: 1 }]);
        const texts: string[] = [];
        const { r, failed, unavailable, saved } = await h.run(async (_p, handle) => {
            texts.push(await handle('save_login', script));
            texts.push(await handle('save_login', script));
        });
        expect(r).toMatchObject({ status: 'failed', code: 'credential_unavailable' });
        expect(failed).toEqual([]);
        expect(unavailable).toEqual([true]);
        expect(saved).toEqual([]);
        expect(texts[1]).toBe('The login is already settled.');
    });
    it.each(['timeout', 'unavailable', 'runner_failed'] as const)('a transient failure (%s) does not mark a script failed', async (code) => {
        const h = harness([{ status: 'failed', code, durationMs: 1 }, { status: 'failed', code, durationMs: 1 }]);
        const { failed, unavailable } = await h.run(async (_p, handle) => {
            await handle('save_login', script);
            await handle('save_login', script);
        });
        expect(failed).toEqual([]);
        expect(unavailable).toEqual([]);
    });
    it('a sign-in that fails on its own path marks the script failed', async () => {
        const h = harness([{ status: 'failed', code: 'not_signed_in', step: 3, durationMs: 1 }, { status: 'failed', code: 'not_signed_in', step: 3, durationMs: 1 }]);
        const { failed } = await h.run(async (_p, handle) => {
            await handle('save_login', script);
            await handle('save_login', script);
        });
        expect(failed).toEqual([{ code: 'not_signed_in', step: 3 }]);
    });
    it('a save passes when the learning began, so a newer script from another Run is not overwritten', async () => {
        let since: Date | undefined;
        const store: LoginScripts = { get: async () => undefined, saveLearned: async (_s, _d, _sc, at) => void (since = at), markUnavailable: async () => undefined, clearUnavailable: async () => undefined, noteOpened: async () => undefined, markFailed: async () => undefined };
        const before = Date.now();
        const env = { exploreBrowser: async () => ({}), openSession: async () => ({ status: 'open', durationMs: 1 }) } as never;
        await learnLogin({ env, loop: async (_p, handle) => void (await handle('save_login', script)), store, scope: { organizationId: 'o', environmentId: 'e', role: 'admin' }, recipeDigest: 'd', baseClaimId: 'c', runId: 'r', attempt: 1, loginPath: '/login', guard: (t) => t });
        expect(since!.getTime()).toBeGreaterThanOrEqual(before);
    });
    it('takes the learning start from the database clock when the store has one, and passes it to the save and to the failure', async () => {
        const dbNow = new Date('2030-01-01T00:00:00Z');
        const seen: { saved?: Date; failedAt?: Date; unreadableAt?: Date } = {};
        const store: LoginScripts = {
            get: async () => undefined,
            databaseTime: async () => dbNow,
            saveLearned: async (_s, _d, _sc, at) => void (seen.saved = at),
            markUnavailable: async (_s, _d, at) => void (seen.unreadableAt = at),
            clearUnavailable: async () => undefined, noteOpened: async () => undefined,
            markFailed: async (_s, _d, _f, at) => void (seen.failedAt = at),
        };
        const args = (open: boolean, code = 'not_signed_in') => ({ env: { exploreBrowser: async () => ({}), openSession: async () => (open ? { status: 'open', durationMs: 1 } : { status: 'failed', code, step: 1, durationMs: 1 }) } as never, loop: async (_p: string, handle: (t: string, i: unknown) => Promise<string>) => void (await handle('save_login', script)), store, scope: { organizationId: 'o', environmentId: 'e', role: 'admin' }, recipeDigest: 'd', baseClaimId: 'c', runId: 'r', attempt: 1, loginPath: '/login', guard: (t: string) => t });
        await learnLogin(args(true) as never);
        expect(seen.saved).toBe(dbNow);
        await learnLogin(args(false) as never);
        expect(seen.failedAt).toBe(dbNow);
        await learnLogin(args(false, 'credential_unavailable') as never);
        expect(seen.unreadableAt).toBe(dbNow);
    });
});

describe('the sign-in page of an app with several services', () => {
    // Behavior: an API exposed before the frontend answered 404, the model took it for the frontend, spent its rounds on the
    // other services and never opened the sign-in page where it is. Kody opens it on each service and says which one answered.
    const targets = [{ service: 'api', port: 3001 }, { service: 'web', port: 3000 }];
    const learn = (over: { explore?: (req: any) => any; signal?: AbortSignal; guard?: (t: string) => string; saveOn?: { service: string; port: number } } = {}) => {
        const asked: any[] = [];
        const prompts: string[] = [];
        const saved: unknown[] = [];
        const answers: string[] = [];
        const env = {
            exploreBrowser: async (_c: string, req: any) => (asked.push(req), over.explore ? over.explore(req) : { status: 'observed', snapshot: req.target?.service === 'web' ? 'textbox Email' : 'Cannot GET /login', candidates: [] }),
            openSession: async () => ({ status: 'open', durationMs: 1 }),
        };
        const store = { get: async () => undefined, saveLearned: async (_s: any, _d: any, x: any) => void saved.push(x), markFailed: async () => undefined, markUnavailable: async () => undefined };
        const loop: LoginModelLoop = async (prompt, handle) => {
            prompts.push(prompt);
            for (let i = 0; i < LOGIN_LEARNER_LIMITS.exploreRounds; i++) answers.push(await handle('explore', { steps: [{ goto: '/' }] }));
            await handle('save_login', { target: over.saveOn ?? targets[1], ...script });
        };
        const run = learnLogin({ env, loop, store, scope: { organizationId: 'o', environmentId: 'e', role: 'admin' }, recipeDigest: 'd', baseClaimId: 'c', runId: 'r', attempt: 1, loginPath: '/login', targets, guard: over.guard ?? ((t) => t), ...(over.signal ? { signal: over.signal } : {}) } as never);
        return { run, asked, prompts, saved, answers };
    };

    it('opens the path on each service first, names the one that answered, and leaves the model all its rounds', async () => {
        const h = learn();
        expect(await h.run).toEqual({ status: 'learned' });
        expect(h.asked.slice(0, 2)).toMatchObject(targets.map((target) => ({ target, steps: [{ goto: '/login' }] })));
        expect(h.prompts[0]).toMatch(/Service api:3001\. .*Cannot GET[\s\S]*Service web:3000\. .*textbox Email/);
        expect(h.asked).toHaveLength(2 + LOGIN_LEARNER_LIMITS.exploreRounds);
        // A call with no target opens the first service: the answer says so.
        expect(h.answers[0]).toContain('Service api:3001.');
        expect(h.saved).toMatchObject([{ target: targets[1] }]);
    });

    // Regression: the release before reads only a script with no target, learned the sign-in again and could mark the row failed.
    it('stores no target for the first service, which a script with none opens', async () => {
        const h = learn({ saveOn: { ...targets[0] } });
        expect(await h.run).toEqual({ status: 'learned' });
        expect(h.saved).toEqual([script]);
        expect(LoginScriptSchema.safeParse(h.saved[0]).success).toBe(true);
    });

    it('says what a blocked page most often means', async () => {
        const h = learn({ explore: () => ({ status: 'blocked', snapshot: '', candidates: [] }) });
        await h.run;
        expect(h.answers[0]).toContain('a redirect');
    });

    it('asks the model nothing when a page Kody opened shows a canary, or the Run stopped', async () => {
        const leaked = learn({ guard: () => { throw new Error('canary'); } });
        expect(await leaked.run).toMatchObject({ status: 'failed' });
        expect(leaked.prompts).toEqual([]);
        const stopped = learn({ signal: AbortSignal.abort() });
        expect(await stopped.run).toMatchObject({ status: 'failed' });
        expect(stopped.asked).toEqual([]);
        expect(stopped.prompts).toEqual([]);
    });
});

describe('a sign-in whose signed-in page nobody saw', () => {
    // Behavior: the model never sees the page behind the sign-in, guessed "nav" and lost a sign-in whose every step had played.
    const learn = async (check: unknown) => {
        const opened: any[] = [];
        const checked: any[] = [];
        const saved: any[] = [];
        const failed: any[] = [];
        const said: string[] = [];
        const env = { exploreBrowser: async (_c: string, r: any) => (checked.push(r), check), openSession: async (_c: string, r: any) => (opened.push(r), { status: 'open', durationMs: 1 }) };
        const store = { get: async () => undefined, saveLearned: async (_s: any, _d: any, x: any) => void saved.push(x), markFailed: async (_s: any, _d: any, f: any) => void failed.push(f), markUnavailable: async () => undefined };
        const target = { service: 'web', port: 3000 };
        const r = await learnLogin({ env, loop: async (_p: string, handle: any) => { said.push(await handle('save_login', { target, steps })); }, store, scope: { organizationId: 'o', environmentId: 'e', role: 'admin' }, recipeDigest: 'd', baseClaimId: 'c', runId: 'r', attempt: 1, loginPath: '/login', guard: (t: string) => t } as never);
        return { r, opened, checked, saved, failed, said };
    };
    const page = (status: string, actionsCompleted: number) => ({ status, snapshot: 'PRIVATE', candidates: [], actionsCompleted, durationMs: 1, cliCalls: 1, truncated: false });

    it('is saved when the form is gone and the session is shown another page', async () => {
        const h = await learn(page('timeout', 1));
        expect(h.r).toEqual({ status: 'learned' });
        expect(h.opened[0].script.signedIn).toBe('body:not(:has(input[type="password"])):not(:has(#email)):not(:has(#password))');
        expect(h.saved).toMatchObject([{ target: { service: 'web' }, signedIn: formGoneSelector(steps as never) }]);
        expect(h.checked[0]).toMatchObject({ role: 'admin', target: { service: 'web' }, steps: [{ goto: '/login' }, { waitFor: '#email' }] });
    });

    it.each([['the form shows again', page('observed', 2)], ['the browser refused the look', page('blocked', 0)], ['nothing answered', { code: 'cell_lost', stepId: 's' }], ['the browser did not run', page('unavailable', 0)], ['the page never opened', page('timeout', 0)], ['the page failed to open', page('failed', 0)]])('is not saved when %s, and the model reads nothing of the page', async (_why, check) => {
        const h = await learn(check);
        // Nothing seen says the sign-in is wrong: no failure of the account.
        expect(h.r).toMatchObject({ status: 'failed', code: 'unavailable' });
        expect(h.failed).toEqual([]);
        expect(h.saved).toEqual([]);
        expect(h.said.join()).not.toContain('PRIVATE');
    });
});

describe('a sign-in whose check says nothing about it', () => {
    const steps = [{ goto: '/login' }, { fill: ['#email', '{{kody:admin.email}}'] }, { fill: ['#password', '{{kody:admin.password}}'] }, { click: '#go' }];
    const page = (status: string, actionsCompleted: number) => ({ status, snapshot: '', candidates: [], actionsCompleted, durationMs: 1, cliCalls: 1, truncated: false });
    const learn = async (saves: unknown[], explore: (req: any) => unknown, opens: unknown[] = []) => {
        const saved: any[] = [];
        const failed: unknown[] = [];
        const said: string[] = [];
        const store = { get: async () => undefined, saveLearned: async (_s: unknown, _d: unknown, sc: unknown) => void saved.push(sc), markFailed: async (_s: unknown, _d: unknown, f: unknown) => void failed.push(f), markUnavailable: async () => undefined };
        const env = { exploreBrowser: async (_c: string, req: unknown) => explore(req), openSession: async () => opens.shift() ?? { status: 'open', carries: ['cookies'], durationMs: 1 } };
        const loop = async (_p: string, handle: any) => {
            for (const s of saves) said.push(await handle('save_login', s));
        };
        const r = await learnLogin({ env, loop, store, scope: { organizationId: 'o', environmentId: 'e', role: 'admin' }, recipeDigest: 'd', baseClaimId: 'c', runId: 'r', attempt: 1, loginPath: '/login', guard: (t: string) => t } as never);
        return { r, saved, failed, said };
    };

    it.each([['the machine refuses to look', { code: 'transport_lost', stepId: 's' }], ['the app shows its form to a signed-in user too', page('observed', 2)]])('marks no failure on the account when %s', async (_why, check) => {
        const h = await learn([{ steps }, { steps }], () => check);
        expect(h.failed).toEqual([]);
        expect(h.saved).toEqual([]);
        expect(h.r).toMatchObject({ status: 'failed', code: 'unavailable' });
        expect(h.said[0]).toContain('signedIn');
    });

    it('then keeps one that names its signed-in element, unless a signed-out page shows it too', async () => {
        const named = { steps, signedIn: '#logout' };
        expect((await learn([{ steps }, named], (req) => (req.role ? page('observed', 2) : page('timeout', 1)))).saved).toHaveLength(1);
        expect((await learn([{ steps }, named], () => page('observed', 2))).saved).toEqual([]);
    });

    it('on a machine that refuses to look, keeps a named element only when the sign-in itself showed it', async () => {
        const refuses = () => ({ code: 'transport_lost', stepId: 's' });
        const saves = [{ steps }, { steps, signedIn: '#logout' }];
        expect((await learn(saves, refuses)).saved).toHaveLength(1);
        const h = await learn(saves, refuses, [{ status: 'open', durationMs: 1 }, { status: 'failed', code: 'not_signed_in', step: 3, durationMs: 1 }]);
        expect(h.saved).toEqual([]);
        // The same steps opened a session before: the element was the wrong one, not the account.
        expect(h.failed).toEqual([]);
        expect(h.said[1]).not.toContain('Fix it');
    });

    const named = { steps, signedIn: '#logout' };
    describe('an app that sends a signed-in user away from its sign-in page', () => {
        const away = (req: any) => (req.role ? page('blocked', 0) : page('observed', 2));
        it('gets its login learned on the first save: only the session differs between the two looks', async () => {
            const h = await learn([{ steps }], away);
            expect(h.r).toEqual({ status: 'learned' });
            expect(h.saved).toHaveLength(1);
        });
        it('stores nothing when the page refuses a signed-out browser too, or only refused the session once', async () => {
            expect((await learn([{ steps }], () => page('blocked', 0))).saved).toEqual([]);
            const looks = [page('blocked', 0), page('observed', 2)];
            expect((await learn([{ steps }], () => looks.shift() ?? page('observed', 2))).saved).toEqual([]);
        });
    });
    it('marks nothing when elements the model guessed do not show after steps that opened a session', async () => {
        const wrong = { status: 'failed', code: 'not_signed_in', durationMs: 1 };
        const guesses = [{ steps }, named, { steps, signedIn: 'a[href="/logout"]' }];
        const h = await learn(guesses, () => page('blocked', 0), [{ status: 'open', durationMs: 1 }, wrong, wrong]);
        expect(h.r).toMatchObject({ status: 'failed', code: 'unavailable' });
        expect([h.saved, h.failed]).toEqual([[], []]);
        expect(h.said[1]).toContain('Keep the steps');
    });
    it('still marks the account when other steps do not sign in', async () => {
        const other = { steps: [...steps.slice(0, 3), { press: 'Enter' }], signedIn: '#logout' };
        const h = await learn([{ steps }, other], () => page('blocked', 0), [{ status: 'open', durationMs: 1 }, { status: 'failed', code: 'not_signed_in', durationMs: 1 }]);
        expect(h.failed).toEqual([{ code: 'not_signed_in' }]);
    });
    it.each([['refused what the page asked for', page('blocked', 0)], ['refused it after the page opened', page('blocked', 1)], ['saw the form, then ran out of time', page('timeout', 2)], ['saw the form, then failed', page('failed', 2)], ['saw the form, then was refused', page('blocked', 2)]])('stores no script when the look %s, and asks for a signed-in element', async (_why, check) => {
        const h = await learn([{ steps }], () => check);
        expect(h.saved).toEqual([]);
        expect(h.failed).toEqual([]);
        expect(h.r).toMatchObject({ status: 'failed', code: 'unavailable' });
        expect(h.said[0]).toContain('signedIn');
    });

    it('an app whose pages are refused to a browser still gets its login learned, once an element is named', async () => {
        expect((await learn([{ steps }, named], () => page('blocked', 0))).saved).toMatchObject([{ signedIn: '#logout' }]);
        expect((await learn([{ steps }, named], (req) => (req.role ? page('blocked', 0) : page('blocked', 2)))).saved).toEqual([]);
    });

    it('a session that opened leaves one more save to name the element, and no more than one', async () => {
        const wrong = { status: 'failed', code: 'field_missing', step: 1, durationMs: 1 };
        expect((await learn([{ steps }, { steps }, named], () => page('blocked', 0), [wrong])).saved).toHaveLength(1);
        const h = await learn([{ steps }, { steps }, { steps }, named], () => page('blocked', 0), [wrong]);
        expect(h.saved).toEqual([]);
        expect(h.said[3]).toBe('No save attempts left.');
    });

    it('a sign-in that did not show as one asks for the element: a page may keep a hidden password field', async () => {
        const out = { status: 'failed', code: 'not_signed_in', step: 3, durationMs: 1 };
        expect((await learn([{ steps }], () => page('timeout', 1), [out])).said[0]).toContain('signedIn');
        expect((await learn([named], () => page('timeout', 1), [out])).said[0]).not.toContain('signedIn:');
    });
});

describe('a sign-in written without a look at its page', () => {
    // A field whose password is being shown is no longer of type password.
    const passwordGone = ':not(:has(input[type="password"])):not(:has(input[autocomplete="current-password"])):not(:has(input[name="password"])):not(:has(#password))';
    // Regression: where the machine refuses every look, a selector the model guessed and missed marked a working account as failed.
    const failedWith = (code: string, step = 1) => ({ status: 'failed', code, step, durationMs: 1 });
    const learn = async (over: { opens: unknown[]; looksRefused?: boolean; explore?: () => unknown; saves?: unknown[] }) => {
        const looked: unknown[] = [];
        const scripts: unknown[] = [];
        const prompts: string[] = [];
        const said: string[] = [];
        const saved: unknown[] = [];
        const failed: unknown[] = [];
        const unavailable: boolean[] = [];
        const env = { exploreBrowser: async (_c: string, r: unknown) => (looked.push(r), (over.explore ?? (() => ({ code: 'transport_lost', stepId: 's' })))()), openSession: async (_c: string, r: any) => (scripts.push(r.script), over.opens.shift()) };
        const store = { get: async () => undefined, saveLearned: async (_s: unknown, _d: unknown, x: unknown) => void saved.push(x), markFailed: async (_s: unknown, _d: unknown, f: unknown) => void failed.push(f), markUnavailable: async () => void unavailable.push(true) };
        const loop: LoginModelLoop = async (prompt, handle) => {
            prompts.push(prompt);
            said.push(await handle('explore', { steps: [{ goto: '/login' }] }));
            for (const s of over.saves ?? [script, script]) said.push(await handle('save_login', s));
        };
        const r = await learnLogin({ env, loop, store, scope: { organizationId: 'o', environmentId: 'e', role: 'admin' }, recipeDigest: 'd', baseClaimId: 'c', runId: 'r', attempt: 1, loginPath: '/login', targets: [{ service: 'web', port: 3000 }], guard: (t: string) => t, ...(over.looksRefused ? { looksRefused: true } : {}) } as never);
        return { r, looked, scripts, prompts, said, saved, failed, unavailable };
    };

    it.each(['login_page', 'field_missing', 'not_a_password_field', 'step_failed', 'not_signed_in'])('marks no failure on the account for %s', async (code) => {
        for (const looksRefused of [true, false]) {
            const h = await learn({ looksRefused, opens: [failedWith(code), failedWith(code)] });
            expect(h.failed).toEqual([]);
            expect(h.saved).toEqual([]);
            expect(h.r).toMatchObject({ status: 'failed', code });
        }
    });
    // The runner empties what it saw of a look that did not end as observed.
    it.each(['unavailable', 'blocked', 'timeout', 'failed'])('marks nothing when every look ended %s, which shows the model nothing', async (status) => {
        const h = await learn({ opens: [failedWith('field_missing'), failedWith('field_missing')], explore: () => ({ status, snapshot: '', candidates: [], actionsCompleted: 0 }) });
        expect(h.failed).toEqual([]);
    });
    it('still marks the account once one look showed the model a page', async () => {
        let looks = 0;
        const h = await learn({ opens: [failedWith('field_missing'), failedWith('field_missing')], explore: () => (looks++ ? { status: 'observed', snapshot: 'textbox Email', candidates: [], actionsCompleted: 1 } : { code: 'transport_lost', stepId: 's' }) });
        expect(h.failed).toEqual([{ code: 'field_missing', step: 1 }]);
    });
    it('still says that the credential could not be read', async () => {
        const h = await learn({ looksRefused: true, opens: [failedWith('credential_unavailable')] });
        expect(h.unavailable).toEqual([true]);
    });
    it('asks a machine that refuses looks for none, tells the model so, and keeps a sign-in that works', async () => {
        const { signedIn, ...draft } = script;
        const open = { status: 'open', durationMs: 1 };
        const h = await learn({ looksRefused: true, opens: [open, open], saves: [draft, { ...draft, signedIn }] });
        expect(h.looked).toEqual([]);
        expect(h.prompts[0]).toContain('cannot see the page');
        // The first save tells whether the steps work; only one that names an element can be kept here.
        expect(h.prompts[0]).toContain('Leave signedIn out of the first save');
        expect(h.prompts[0]).not.toContain('Kody checks by itself');
        expect(h.prompts[0]).not.toMatch(/use it only to look at the page|Look at the page with explore|Tools: explore/);
        expect(h.said[0]).toContain('save_login');
        expect(h.said[0]).not.toContain('transport_lost');
        expect(h.saved).toEqual([{ ...draft, signedIn: signedInWithoutForm(steps as never, signedIn) }]);
        expect(h.failed).toEqual([]);
    });
    // Behavior: an element the sign-in page shows too ("main") would make a session that never signed in look like one.
    it.each([[true], [false]])('asks the machine for the named element and for the form to be gone (looks refused: %s)', async (looksRefused) => {
        const h = await learn({ looksRefused, opens: [failedWith('not_signed_in'), { status: 'open', durationMs: 1 }], saves: [{ steps }, { steps, signedIn: 'main, nav' }] });
        const gone = passwordGone;
        const asked = `html${gone} :is(main, nav)`;
        expect(h.scripts[0]).toEqual({ steps, signedIn: `body${gone}` });
        expect(h.scripts[1]).toEqual({ steps, signedIn: asked });
        expect(h.saved).toEqual([{ steps, signedIn: asked }]);
    });
    it('marks nothing for a save written unseen, though a later look showed a page', async () => {
        const failed: unknown[] = [];
        let looks = 0;
        const env = { exploreBrowser: async () => (looks++ ? { status: 'observed', snapshot: 'textbox Email', candidates: [], actionsCompleted: 1 } : { code: 'transport_lost', stepId: 's' }), openSession: async () => failedWith('field_missing') };
        const store = { get: async () => undefined, saveLearned: async () => undefined, markFailed: async (_s: unknown, _d: unknown, f: unknown) => void failed.push(f), markUnavailable: async () => undefined };
        const loop: LoginModelLoop = async (_p, handle) => void (await handle('save_login', script), await handle('explore', { steps: [{ goto: '/login' }] }));
        await learnLogin({ env, loop, store, scope: { organizationId: 'o', environmentId: 'e', role: 'admin' }, recipeDigest: 'd', baseClaimId: 'c', runId: 'r', attempt: 1, loginPath: '/login', targets: [{ service: 'web', port: 3000 }], guard: (t: string) => t } as never);
        expect(looks).toBe(2);
        expect(failed).toEqual([]);
    });
    it('does not suggest that an element would pass over a password field left on the page', async () => {
        const h = await learn({ looksRefused: true, opens: [failedWith('not_signed_in')], saves: [{ steps }] });
        expect(h.said[1]).toContain('not_signed_in');
        expect(h.said[1]).not.toContain('may keep a password field');
    });
    // A wrong password on such a form returns to its first page, which has an email field and no password field.
    it.each([['click', { click: '#next' }], ['press', { press: 'Enter' }]])('asks for the email field to be gone too when the form asks for it on a page of its own (%s)', async (_how, next) => {
        const twoPages = [steps[0], steps[1], next, steps[2], steps[3]];
        const open = { status: 'open', durationMs: 1 };
        const h = await learn({ looksRefused: true, opens: [open, open], saves: [{ steps: twoPages }, { steps: twoPages, signedIn: '#avatar' }] });
        const gone = `${passwordGone}:not(:has(#email))`;
        expect(h.scripts).toEqual([{ steps: twoPages, signedIn: `body${gone}` }, { steps: twoPages, signedIn: `html${gone} :is(#avatar)` }]);
    });
    // Moving to the password field leaves the form where it is, however the step names the field.
    it.each([
        ['a click on the filled field', { click: '#password' }],
        ['a click on the password field by its type', { click: 'form input[type="password"]' }],
        ['a click on the email field by its type', { click: "input[type='email']" }],
        ['Tab', { press: 'Tab' }],
        ['Shift+Tab', { press: 'Shift+Tab' }],
    ])('reads a move to another field as the same page (%s)', async (_how, move) => {
        const onePage = [steps[0], steps[1], move, steps[2], steps[3]];
        const open = { status: 'open', durationMs: 1 };
        const h = await learn({ looksRefused: true, opens: [open, open], saves: [{ steps: onePage }, { steps: onePage, signedIn: '#avatar' }] });
        expect(h.scripts).toEqual([{ steps: onePage, signedIn: `body${passwordGone}` }, { steps: onePage, signedIn: `html${passwordGone} :is(#avatar)` }]);
    });
    // What may have changed the page still counts, also after a move: a refused sign-in must not read as signed in.
    it.each([
        ['Tab, then Enter', [{ press: 'Tab' }, { press: 'Enter' }]],
        ['Tab, then Space', [{ press: 'Tab' }, { press: 'Space' }]],
        ['a button beside the field', [{ click: 'input[type="email"] + button' }]],
        ['a submit input', [{ click: 'input[type="submit"]' }]],
        ['a list whose first match may be a button', [{ click: 'button, input[type="password"]' }]],
    ])('still asks for the email field to be gone after %s', async (_how, between) => {
        const twoPages = [steps[0], steps[1], ...between, steps[2], steps[3]];
        const h = await learn({ looksRefused: true, opens: [{ status: 'open', durationMs: 1 }], saves: [{ steps: twoPages }] });
        expect(h.scripts).toEqual([{ steps: twoPages, signedIn: `body${passwordGone}:not(:has(#email))` }]);
    });
    it('tells the model to put a step between the two fills only for a password asked on a page of its own', async () => {
        const h = await learn({ looksRefused: true, opens: [], saves: [] });
        expect(h.prompts[0]).toContain('no step between the two fills');
        expect((await learn({ opens: [], saves: [] })).prompts[0]).not.toContain('no step between the two fills');
    });
    // The runner waits for the first match on the page: a sign-out link in a closed menu made a working sign-in fail.
    it('asks for an element that is visible at once, and says that the first match decides', async () => {
        const h = await learn({ looksRefused: true, opens: [{ status: 'open', durationMs: 1 }, failedWith('not_signed_in')], saves: [{ steps }, { steps, signedIn: 'a[href*="logout"]' }] });
        expect(h.prompts[0]).toContain('visible as soon as the user is signed in');
        expect(h.prompts[0]).toContain('not the sign-out link');
        expect(h.prompts[0]).not.toContain('commas');
        for (const answer of [h.prompts[0], h.said[1], h.said[2]]) expect(answer).toContain('first match on the page');
    });
    it('reads a wait for the password field as the same page: a signed-in page may have an email field of its own', async () => {
        const waits = [steps[0], steps[1], { waitFor: '#password' }, steps[2], steps[3]];
        const h = await learn({ looksRefused: true, opens: [{ status: 'open', durationMs: 1 }], saves: [{ steps: waits }] });
        expect(h.scripts).toEqual([{ steps: waits, signedIn: `body${passwordGone}` }]);
    });
    it('tells the model to submit with the keyboard: a guessed button may be the one that shows the password', async () => {
        const h = await learn({ looksRefused: true, opens: [], saves: [] });
        expect(h.prompts[0]).toContain('{"press":"Enter"}');
    });
    it('refuses a named element that is not a CSS selector, as anywhere else', async () => {
        const h = await learn({ looksRefused: true, opens: [], saves: [{ steps, signedIn: 'text=Sign out' }, { steps, signedIn: '//nav' }] });
        expect(h.scripts).toEqual([]);
        expect(h.said[1]).toContain('Refused, not run');
    });
    it('asks for the named element alone when the model saw a page', async () => {
        const h = await learn({ opens: [{ status: 'open', durationMs: 1 }], saves: [script], explore: () => ({ status: 'observed', snapshot: 'textbox Email', candidates: [], actionsCompleted: 1 }) });
        expect(h.saved).toEqual([script]);
    });
});

describe('a sign-in form that the page does not show at once', () => {
    const email = { fill: ['#email', loginPlaceholder('admin', 'email')] };
    const rest = [email, { fill: ['#password', loginPlaceholder('admin', 'password')] }, { click: '#go' }];
    type Step = Record<string, string>;
    /** An app as the browser plays it: what each path shows, what each click opens, and what a session changes. A look stops at the first step the page cannot play. */
    const appOf = (pages: Record<string, { out: string[]; in: string[] }>, opens: Record<string, string[]> = {}) => (req: { role?: string; steps: Step[] }) => {
        let shown: string[] = [];
        let done = 0;
        for (const step of req.steps) {
            if (step.goto) shown = [...(pages[step.goto]?.[req.role ? 'in' : 'out'] ?? [])];
            else if (step.press) shown.push(...(opens[step.press] ?? []));
            else if (!shown.includes(step.click ?? step.waitFor)) break;
            else if (step.click) shown.push(...(opens[step.click] ?? []));
            done++;
        }
        return { status: done === req.steps.length ? 'observed' : 'timeout', snapshot: '', candidates: [], actionsCompleted: done, durationMs: 1, cliCalls: 1, truncated: false };
    };
    const learn = async (saves: unknown[], app: (req: any) => unknown) => {
        const saved: any[] = [];
        const failed: unknown[] = [];
        const looks: any[] = [];
        const said: string[] = [];
        const store = { get: async () => undefined, saveLearned: async (_s: unknown, _d: unknown, sc: unknown) => void saved.push(sc), markFailed: async (_s: unknown, _d: unknown, f: unknown) => void failed.push(f), markUnavailable: async () => undefined };
        // The cell's own check passed: the form was off the page when it looked.
        const env = { exploreBrowser: async (_c: string, req: unknown) => (looks.push(req), app(req)), openSession: async () => ({ status: 'open', durationMs: 1 }) };
        const loop = async (_p: string, handle: any) => {
            for (const s of saves) said.push(await handle('save_login', s));
        };
        const r = await learnLogin({ env, loop, store, scope: { organizationId: 'o', environmentId: 'e', role: 'admin' }, recipeDigest: 'd', baseClaimId: 'c', runId: 'r', attempt: 1, loginPath: '/', guard: (t: string) => t } as never);
        return { r, saved, failed, looks, said };
    };
    const modal = [{ goto: '/' }, { click: '#log-in' }, { waitFor: '#email' }, ...rest];
    const opens = { '#log-in': ['#email', '.dialog'], '#with-email': ['#email'], k: ['#email'] };

    it.each([
        ['a dialog', modal, { '/': { out: ['#log-in'], in: ['#log-in'] } }],
        ['a choice of how to sign in', [{ goto: '/login' }, { click: '#with-email' }, ...rest], { '/login': { out: ['#with-email'], in: ['#with-email'] } }],
        ['a choice behind a notice the session closed', [{ goto: '/login' }, { click: '#accept' }, { click: '#with-email' }, ...rest], { '/login': { out: ['#accept', '#with-email'], in: ['#with-email'] } }],
        ['a page after another', [{ goto: '/' }, { goto: '/login' }, ...rest], { '/': { out: [], in: [] }, '/login': { out: ['#email'], in: ['#email'] } }],
        ['a key', [{ goto: '/' }, { press: 'k' }, ...rest], { '/': { out: [], in: [] } }],
    ])('is not learned while the session still shows the way to it: %s', async (_what, asSteps, pages) => {
        const h = await learn([{ steps: asSteps }], appOf(pages, opens));
        expect(h.saved).toEqual([]);
        // Nobody could tell: nothing is said about the account, and the model is asked for an element.
        expect(h.failed).toEqual([]);
        expect(h.r).toMatchObject({ status: 'failed', code: 'unavailable' });
        expect(h.said[0]).toContain('signedIn');
    });
    it.each([
        ['a dialog', modal, { '/': { out: ['#log-in'], in: ['#avatar'] } }],
        ['a notice the session closed', [{ goto: '/login' }, { click: '#accept' }, ...rest], { '/login': { out: ['#accept', '#email'], in: ['#avatar'] } }],
        ['a page after another', [{ goto: '/' }, { goto: '/login' }, ...rest], { '/': { out: [], in: [] }, '/login': { out: ['#email'], in: ['#avatar'] } }],
    ])('is learned once the session shows no way to it: %s', async (_what, asSteps, pages) => {
        const h = await learn([{ steps: asSteps }], appOf(pages, opens));
        expect(h.r).toEqual({ status: 'learned' });
        expect(h.saved).toHaveLength(1);
    });
    // A refused password may leave the app at its second step: the email is remembered and only the password is asked.
    it('is not learned while the session is asked for the password alone', async () => {
        const twoPages = [{ goto: '/login' }, email, { click: '#next' }, ...rest.slice(1)];
        const h = await learn([{ steps: twoPages }], appOf({ '/login': { out: ['#email'], in: ['#password'] } }));
        expect(h.saved).toEqual([]);
        expect(h.failed).toEqual([]);
        expect(h.r).toMatchObject({ status: 'failed', code: 'unavailable' });
        expect((await learn([{ steps: twoPages }], appOf({ '/login': { out: ['#email'], in: ['#avatar'] } }))).saved).toHaveLength(1);
    });
    it('is learned when the app sends the session away from a page whose form a signed-out browser can open', async () => {
        const signedOut = appOf({ '/': { out: ['#log-in'], in: [] } }, opens);
        const refusesSession = (req: any) => (req.role ? { ...(signedOut(req) as object), status: 'blocked', actionsCompleted: 0 } : signedOut(req));
        expect((await learn([{ steps: modal }], refusesSession)).r).toEqual({ status: 'learned' });
    });
    // The button that opened the form may be the one that signs out, once signed in.
    it('clicks nothing with the session', async () => {
        const h = await learn([{ steps: modal }], appOf({ '/': { out: ['#log-in'], in: ['#log-in'] } }, opens));
        const withSession = h.looks.filter((l) => l.role);
        expect(withSession.length).toBeGreaterThan(0);
        for (const l of withSession) expect(l.steps.map((s: Step) => Object.keys(s)[0])).toEqual(['goto', 'waitFor']);
    });
    it('keeps a named element only when the opened form does not show it to a signed-out browser', async () => {
        const app = appOf({ '/': { out: ['#log-in'], in: ['#log-in', '#avatar'] } }, opens);
        expect((await learn([{ steps: modal }, { steps: modal, signedIn: '.dialog' }], app)).saved).toEqual([]);
        expect((await learn([{ steps: modal }, { steps: modal, signedIn: '#avatar' }], app)).saved).toHaveLength(1);
    });
    it('takes a form it could not open again, or too long to open, for one it did not see', async () => {
        const named = (asSteps: unknown[]) => [{ steps: asSteps }, { steps: asSteps, signedIn: '#avatar' }];
        let out = 0;
        const app = appOf({ '/': { out: ['#log-in'], in: ['#log-in'] } }, opens);
        const flaky = (req: any) => (!req.role && ++out > 1 ? { ...(app(req) as object), status: 'timeout', actionsCompleted: 1 } : app(req));
        expect((await learn(named(modal), flaky)).saved).toEqual([]);
        const long = [{ goto: '/' }, ...Array.from({ length: 8 }, () => ({ waitFor: '#log-in' })), { click: '#log-in' }, email, rest[1]];
        const h = await learn(named(long), app);
        expect(h.saved).toEqual([]);
        expect(h.r).toMatchObject({ code: 'unavailable' });
    });
});
