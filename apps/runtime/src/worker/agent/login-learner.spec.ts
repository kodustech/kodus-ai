import { loginPlaceholder, type SessionOpenResult } from '@libs/runtime/contracts/login-session';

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
    const store: LoginScripts = {
        get: async () => undefined,
        saveLearned: async (_s, _d, sc) => void saved.push(sc),
        markFailed: async (_s, _d, f) => void failed.push(f),
    };
    const wire: string[] = [];
    const env = {
        exploreBrowser: async (_c: string, req: unknown) => {
            wire.push(JSON.stringify(req));
            return { status: 'ok', snapshot: `page with ${PASSWORD} typed`, candidates: [], actionsCompleted: 1, durationMs: 1, cliCalls: 1, truncated: false };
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
        learnLogin({ env, loop, store, scope: { organizationId: 'o', environmentId: 'e', role: 'admin' }, recipeDigest: 'd', baseClaimId: 'c', runId: 'r', attempt: 1, loginPath: '/login', guard, log: { info: () => undefined } }).then((r) => ({ r, saved, failed, wire, modelSaw }));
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
    it('a canary thrown by the guard aborts with nothing stored as learned', async () => {
        const saved: unknown[] = [];
        const store: LoginScripts = { get: async () => undefined, saveLearned: async (_s, _d, s) => void saved.push(s), markFailed: async () => undefined };
        const r = await learnLogin({
            env: { exploreBrowser: async () => ({ status: 'ok', snapshot: 'x', candidates: [], actionsCompleted: 1, durationMs: 1, cliCalls: 1, truncated: false }), openSession: async () => ({ status: 'open', durationMs: 1 }) } as never,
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
        await learnLogin({ env, loop: async (_p, handle) => { await handle('explore', { steps: [{ goto: '/login' }], viewport: { width: 1280, height: 800 }, timeoutMs: 20_000 }); await handle('save_login', script); }, store: { get: async () => undefined, saveLearned: async () => undefined, markFailed: async () => undefined }, scope: { organizationId: 'o', environmentId: 'e', role: 'admin' }, recipeDigest: 'd', baseClaimId: 'the-base', runId: 'r', attempt: 1, loginPath: '/login', guard: (t) => t });
        expect([...claims]).toEqual(['the-base']);
        void h;
    });
    it('skips silently when the cell cannot explore or open sessions', async () => {
        const r = await learnLogin({ env: {} as never, loop: async () => undefined, store: {} as never, scope: { organizationId: 'o', environmentId: 'e', role: 'admin' }, recipeDigest: 'd', baseClaimId: 'c', runId: 'r', attempt: 1, loginPath: '/login', guard: (t) => t });
        expect(r.status).toBe('skipped');
        expect(explorePlaceholderProblem('admin', { steps: [{ fill: ['#p', loginPlaceholder('admin', 'password')] }] })).toBeDefined();
        expect(explorePlaceholderProblem('admin', { steps: [{ goto: '/login' }] })).toBeUndefined();
    });
});
