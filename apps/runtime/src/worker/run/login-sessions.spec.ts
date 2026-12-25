import { loginPlaceholder } from '@libs/runtime/contracts/login-session';

import { attachLoginSessions, precheckLogins } from './login-sessions';
import type { LoginScripts } from './pg-login-scripts';
import { playGiven } from './given';
import { toGateStep } from './probe-fields';
import { RunRoles, prepareRole } from './probe-roles';

const script = {
    steps: [{ goto: '/login' }, { fill: ['#e', loginPlaceholder('admin', 'email')] }, { fill: ['#p', loginPlaceholder('admin', 'password')] }, { click: 'button' }],
    signedIn: '#avatar',
};
const logins = { admin: { reference: 'sealed', emailReference: 'sealed-email' } } as never;
const probe = { id: 'p1', spec: { kind: 'http', target: { service: 'web', port: 3000 }, method: 'GET', path: '/me', role: 'admin' } } as never;

const dbNow = new Date('2030-01-01T00:00:00Z');

function setup(results: Record<string, 'open' | 'fail'>, code = 'not_signed_in') {
    const calls: string[] = [];
    const marked: unknown[] = [];
    const notes: string[] = [];
    const failedSince: Array<Date | undefined> = [];
    const opened: string[][] = [];
    const logged: unknown[] = [];
    const scripts: LoginScripts = { get: async () => script as never, databaseTime: async () => dbNow, saveLearned: async () => undefined, markUnavailable: async (_s, _d, at) => void (notes.push('unavailable'), failedSince.push(at)), clearUnavailable: async (_s, since) => void (notes.push('cleared'), failedSince.push(since)), markFailed: async (_s, _d, f, at) => void (marked.push(f), failedSince.push(at)), noteOpened: async (sc, d) => void opened.push([sc.role, d]) };
    const env = {
        openSession: async (claimId: string) => {
            calls.push(claimId);
            return results[claimId] === 'open' ? { status: 'open', durationMs: 1 } : { status: 'failed', code, ...(code === 'not_signed_in' ? { step: 3 } : {}), durationMs: 1 };
        },
    } as never;
    const roles = new RunRoles({}, {}, undefined, logins);
    attachLoginSessions({ roles, scripts, scope: { organizationId: 'o', environmentId: 'e' }, recipeDigest: 'd', baseClaimId: 'base', runId: '0f7f0d9e-0000-4000-8000-000000000000', attempt: 1, log: { info: (o) => void logged.push(o) } });
    return { roles, env, calls, marked, scripts, notes, failedSince, opened, logged };
}
const common = (s: ReturnType<typeof setup>) => ({ env: s.env, roles: s.roles, used: ['admin'], claims: { base: 'base', pr: 'pr' }, scripts: s.scripts, scope: { organizationId: 'o', environmentId: 'e' }, recipeDigest: 'd', runId: 'r', attempt: 1 });

describe('login sessions in a Run', () => {
    it('the base and the PR open of one role carry different step ids (the step index keys on the id)', async () => {
        const seen = new Set<string>();
        const calls: string[] = [];
        // The step index has a primary key on the id: a second step with the same id is a lost transport.
        const env = {
            openSession: async (claimId: string, _req: unknown, stepId: string) => {
                calls.push(claimId);
                if (seen.has(stepId)) return { status: 'failed', code: 'unavailable', durationMs: 1 };
                seen.add(stepId);
                return { status: 'open', durationMs: 1 };
            },
        } as never;
        const roles = new RunRoles({}, {}, undefined, logins);
        const scripts: LoginScripts = { get: async () => script as never, saveLearned: async () => undefined, markUnavailable: async () => undefined, clearUnavailable: async () => undefined, markFailed: async () => undefined, noteOpened: async () => undefined };
        attachLoginSessions({ roles, scripts, scope: { organizationId: 'o', environmentId: 'e' }, recipeDigest: 'd', baseClaimId: 'base', runId: '0f7f0d9e-0000-4000-8000-000000000000', attempt: 1 });
        const failures = await precheckLogins({ env, roles, used: ['admin'], claims: { base: 'base', pr: 'pr' }, scripts, scope: { organizationId: 'o', environmentId: 'e' }, recipeDigest: 'd', runId: 'r', attempt: 1 });
        expect(failures).toEqual([]);
        expect(calls).toEqual(['base', 'pr']);
        expect(seen.size).toBe(2);
    });
    it('a login role is a session role: no header, no env', () => {
        expect(setup({}).roles.sessionRoleNames()).toEqual(['admin']);
    });
    it('asymmetric failure (PR side) withholds the role on BOTH sides, base script untouched', async () => {
        const s = setup({ base: 'open', pr: 'fail' });
        const failures = await precheckLogins(common(s));
        expect(failures).toEqual([{ role: 'admin', code: 'not_signed_in', step: 3 }]);
        for (const claimId of ['base', 'pr']) {
            const r = await prepareRole(s.roles, { env: s.env, claimId, probe, stepId: 's' });
            // The cell's step 3 (from 0) is the fourth step: the text counts from 1, as the account screen does.
            expect(r).toMatchObject({ failure: expect.stringContaining('not_signed_in at step 4') });
        }
        expect(s.marked).toHaveLength(0);
    });
    it('a sign-in on the PR says nothing of the stored script, and the base failure is still noted from its own start', async () => {
        const s = setup({ base: 'fail', pr: 'open' });
        await precheckLogins(common(s));
        expect(s.opened).toEqual([]);
        expect(s.marked).toEqual([{ code: 'not_signed_in', step: 3 }]);
    });
    it.each(['plan', 'precheck', 'replay'])('a sign-in on base is recorded, whenever it opens (%s), and only once while it stays open', async (when) => {
        const s = setup({ base: 'open', pr: 'open' });
        await s.roles.ensureSession(s.env, 'base', 'admin', when);
        await s.roles.ensureSession(s.env, 'base', 'admin', when);
        expect(s.opened).toEqual([['admin', 'd']]);
    });
    it('a sign-in that could not be recorded is still open', async () => {
        const s = setup({ base: 'open' });
        s.scripts.noteOpened = async () => Promise.reject(new Error('connection lost'));
        expect(await s.roles.ensureSession(s.env, 'base', 'admin', 'plan')).toEqual({ ok: true });
        expect(s.logged).toEqual([expect.objectContaining({ msg: 'login.session.not_recorded', role: 'admin' })]);
    });
    it('a failure on the PR counts from the PR sign-in, not from the base one before it', async () => {
        const s = setup({ base: 'open', pr: 'fail' }, 'credential_unavailable');
        let clock = dbNow.getTime();
        s.scripts.databaseTime = async () => new Date(++clock);
        let opened = 0;
        s.scripts.noteOpened = async () => void (opened = ++clock);
        await precheckLogins(common(s));
        expect(s.notes).toEqual(['unavailable']);
        expect(opened).toBeGreaterThan(0);
        expect(s.failedSince[0]!.getTime()).toBeGreaterThan(opened);
    });
    it('an unreadable credential is noted for the screen and never marks the script failed', async () => {
        const s = setup({ base: 'fail', pr: 'fail' }, 'credential_unavailable');
        expect(await precheckLogins(common(s))).toEqual([{ role: 'admin', code: 'credential_unavailable' }]);
        expect(s.marked).toEqual([]);
        expect(s.notes).toEqual(['unavailable']);
        // The time of the sign-in: a script another Run verified since is newer than this note.
        expect(s.failedSince).toEqual([dbNow]);
    });
    it.each(['timeout', 'unavailable', 'runner_failed'])('a transient base failure (%s) does not mark the script stale', async (code) => {
        const s = setup({ base: 'fail', pr: 'open' }, code);
        await precheckLogins(common(s));
        expect(s.marked).toEqual([]);
    });
    it('both sides opening clears an earlier credential note, not one noted after the sign-in began', async () => {
        const s = setup({ base: 'open', pr: 'open' });
        await precheckLogins(common(s));
        expect(s.notes).toEqual(['cleared']);
        expect(s.failedSince).toEqual([dbNow]);
    });
    it('a stopped or late Run signs no role in', async () => {
        const s = setup({ base: 'open', pr: 'open' });
        expect(await precheckLogins({ ...common(s), stopped: () => true })).toEqual([]);
        expect(s.calls).toEqual([]);
        expect(s.notes).toEqual([]);
    });
    it('a base failure marks the script stale for the next Run', async () => {
        const s = setup({ base: 'fail', pr: 'open' });
        await precheckLogins(common(s));
        expect(s.marked).toEqual([{ code: 'not_signed_in', step: 3 }]);
        expect(s.failedSince).toEqual([dbNow]);
    });
    it('a store with no database clock still passes the time the attempt began to the failure', async () => {
        const s = setup({ base: 'fail', pr: 'open' });
        delete (s.scripts as { databaseTime?: unknown }).databaseTime;
        const before = Date.now();
        await precheckLogins(common(s));
        expect(s.failedSince).toHaveLength(1);
        expect(s.failedSince[0]!.getTime()).toBeGreaterThanOrEqual(before);
    });
    it('both sides open: the probe goes as planned, the session reopens after a machine.reset', async () => {
        const s = setup({ base: 'open', pr: 'open' });
        expect(await precheckLogins(common(s))).toEqual([]);
        const r = await prepareRole(s.roles, { env: s.env, claimId: 'pr', probe, stepId: 's' });
        expect(r).toEqual({ probe });
        expect(s.calls).toEqual(['base', 'pr']);
        s.roles.invalidateSessions('pr');
        await prepareRole(s.roles, { env: s.env, claimId: 'pr', probe, stepId: 's2' });
        expect(s.calls).toEqual(['base', 'pr', 'pr']);
    });
    it('a browser probe of a login role goes through the same session check, and is withheld with the code', async () => {
        const browser = { id: 'b1', spec: { kind: 'browser', steps: [{ goto: '/' }], viewport: { width: 800, height: 600 }, role: 'admin', timeoutMs: 5000 } } as never;
        const ok = setup({ base: 'open', pr: 'open' });
        expect(await prepareRole(ok.roles, { env: ok.env, claimId: 'base', probe: browser, stepId: 's' })).toEqual({ probe: browser });
        const bad = setup({ base: 'fail' });
        expect(await prepareRole(bad.roles, { env: bad.env, claimId: 'base', probe: browser, stepId: 's' })).toMatchObject({ failure: expect.stringContaining('not_signed_in at step 4') });
    });
    it('a reopen that fails on one side after a machine.reset withholds the role on both sides', async () => {
        const results: Record<string, 'open' | 'fail'> = { base: 'open', pr: 'open' };
        const s = setup(results);
        expect(await precheckLogins(common(s))).toEqual([]);
        results.pr = 'fail';
        s.roles.invalidateSessions('pr');
        // Each side reopens on its own claim: the base session is still open, the PR's reopen fails and sends nothing.
        expect(await prepareRole(s.roles, { env: s.env, claimId: 'base', probe, stepId: 's' })).toEqual({ probe });
        expect(await prepareRole(s.roles, { env: s.env, claimId: 'pr', probe, stepId: 's' })).toMatchObject({ failure: expect.stringContaining('not_signed_in') });
        expect(s.roles.sessionFailureOf('admin')).toMatchObject({ code: 'not_signed_in' });
        // From then on the role is withheld on both sides.
        expect(await prepareRole(s.roles, { env: s.env, claimId: 'base', probe, stepId: 's3' })).toMatchObject({ failure: expect.stringContaining('on either side') });
    });
    it('a sign-in that fails on one side marks the round as withheld for the gate, never as given requests the PR broke', async () => {
        const s = setup({ base: 'open', pr: 'fail' });
        expect(await prepareRole(s.roles, { env: s.env, claimId: 'base', probe, stepId: 's' })).toEqual({ probe });
        const pr = await prepareRole(s.roles, { env: s.env, claimId: 'pr', probe, stepId: 's' });
        expect(pr).toMatchObject({ failure: expect.stringContaining('not_signed_in'), withheld: true });
        const step = toGateStep({ probe, side: 'pr', round: 2, stepId: 'x', result: { code: 'transport_lost', stepId: 'x' }, given: { failure: (pr as { failure: string }).failure, imageId: 'img', withheld: true } });
        expect(step).toMatchObject({ given: expect.stringContaining('admin'), signInWithheld: true });
        // From then on the base side is withheld too, and says so.
        expect(await prepareRole(s.roles, { env: s.env, claimId: 'base', probe, stepId: 's2' })).toMatchObject({ withheld: true });
        // A given request of the role says the same: the round is withheld, not given requests the PR broke.
        const played = await playGiven({ env: s.env, claimId: 'pr', probe: { id: 'p2', spec: { kind: 'http', target: { service: 'web', port: 3000 }, method: 'GET', path: '/orders' } } as never, given: [{ method: 'GET', path: '/me', role: 'admin' }] as never, stepIdOf: (i, t) => `g${i}${t}`, sleep: async () => undefined, roles: s.roles });
        expect(played).toMatchObject({ failure: expect.stringContaining('admin'), withheld: true });
    });
    it('a round opens the session on its own claim only, never on the other side, which may be resetting', async () => {
        const s = setup({ base: 'open', pr: 'open' });
        expect(await prepareRole(s.roles, { env: s.env, claimId: 'base', probe, stepId: 's' })).toEqual({ probe });
        expect(s.calls).toEqual(['base']);
    });
    it('a withhold the planner\'s recon recorded before the script was learned is lifted once both sides sign in', async () => {
        // No script yet: recon (during planning) tries the role and the opener answers unavailable.
        const stored: { script?: unknown } = {};
        const scripts: LoginScripts = { get: async () => stored.script as never, saveLearned: async () => undefined, markUnavailable: async () => undefined, clearUnavailable: async () => undefined, markFailed: async () => undefined, noteOpened: async () => undefined };
        const env = { openSession: async () => ({ status: 'open', durationMs: 1 }) } as never;
        const roles = new RunRoles({}, {}, undefined, logins);
        attachLoginSessions({ roles, scripts, scope: { organizationId: 'o', environmentId: 'e' }, recipeDigest: 'd', baseClaimId: 'base', runId: '0f7f0d9e-0000-4000-8000-000000000000', attempt: 1 });
        expect(await prepareRole(roles, { env, claimId: 'base', probe, stepId: 'recon' })).toMatchObject({ failure: expect.stringContaining('unavailable') });
        // Learning stores the script; the precheck opens both sides.
        stored.script = script;
        expect(await precheckLogins({ env, roles, used: ['admin'], claims: { base: 'base', pr: 'pr' }, scripts, scope: { organizationId: 'o', environmentId: 'e' }, recipeDigest: 'd', runId: 'r', attempt: 1 })).toEqual([]);
        expect(roles.sessionFailureOf('admin')).toBeUndefined();
        expect(await prepareRole(roles, { env, claimId: 'pr', probe, stepId: 'replay' })).toEqual({ probe });
    });
    it('a resumed Run signs in again: every sign-in is its own step, so a step id already seen is never sent again', async () => {
        const seen = new Set<string>();
        const env = {
            openSession: async (_claimId: string, _req: unknown, stepId: string) => {
                // The hub refuses a step id it already holds (transport_lost, here unavailable).
                if (seen.has(stepId)) return { status: 'failed', code: 'unavailable', durationMs: 1 };
                seen.add(stepId);
                return { status: 'open', durationMs: 1 };
            },
        } as never;
        const scripts: LoginScripts = { get: async () => script as never, saveLearned: async () => undefined, markUnavailable: async () => undefined, clearUnavailable: async () => undefined, markFailed: async () => undefined, noteOpened: async () => undefined };
        for (let resume = 0; resume < 2; resume++) {
            // A worker restart: the same Run, attempt and claims, with nothing of the process before it.
            const roles = new RunRoles({}, {}, undefined, logins);
            attachLoginSessions({ roles, scripts, scope: { organizationId: 'o', environmentId: 'e' }, recipeDigest: 'd', baseClaimId: 'base', runId: '0f7f0d9e-0000-4000-8000-000000000000', attempt: 1 });
            expect(await precheckLogins({ env, roles, used: ['admin'], claims: { base: 'base', pr: 'pr' }, scripts, scope: { organizationId: 'o', environmentId: 'e' }, recipeDigest: 'd', runId: 'r', attempt: 1 })).toEqual([]);
        }
        expect(seen.size).toBe(4);
    });
    it('a role first used after the precheck (kept check, intent probe) that fails on one side is withheld on both', async () => {
        const s = setup({ base: 'open', pr: 'fail' });
        // No precheck ran for this role: each side opens it lazily on its own claim; the PR side fails and sends nothing.
        expect(await prepareRole(s.roles, { env: s.env, claimId: 'base', probe, stepId: 's' })).toEqual({ probe });
        expect(await prepareRole(s.roles, { env: s.env, claimId: 'pr', probe, stepId: 's' })).toMatchObject({ failure: expect.stringContaining('not_signed_in') });
        expect(await prepareRole(s.roles, { env: s.env, claimId: 'base', probe, stepId: 's2' })).toMatchObject({ failure: expect.stringContaining('on either side') });
    });
    it('a role first used lazily that opens on both sides sends the probe', async () => {
        const s = setup({ base: 'open', pr: 'open' });
        expect(await prepareRole(s.roles, { env: s.env, claimId: 'base', probe, stepId: 's' })).toEqual({ probe });
        expect(await prepareRole(s.roles, { env: s.env, claimId: 'pr', probe, stepId: 's' })).toEqual({ probe });
        expect(s.calls).toEqual(['base', 'pr']);
    });
    it('a role name in both the configured logins and the recipe roles: the configured login wins, never the printenv path', async () => {
        const yaml = { admin: { service: 'web', header: 'Authorization', env: 'ADMIN_TOKEN' } } as never;
        const cell = { admin: { service: 'web', header: 'X-Cell' } } as never;
        for (const configured of [{}, cell]) {
            const roles = new RunRoles(yaml, configured, undefined, logins);
            const execs: unknown[] = [];
            const opened: string[] = [];
            const env = { exec: async (...a: unknown[]) => (execs.push(a), { ok: true }), openSession: async (c: string) => (opened.push(c), { status: 'open', durationMs: 1 }) } as never;
            attachLoginSessions({ roles, scripts: { get: async () => script as never, saveLearned: async () => undefined, markUnavailable: async () => undefined, clearUnavailable: async () => undefined, markFailed: async () => undefined, noteOpened: async () => undefined }, scope: { organizationId: 'o', environmentId: 'e' }, recipeDigest: 'd', baseClaimId: 'base', runId: '0f7f0d9e-0000-4000-8000-000000000000', attempt: 1 });
            expect(roles.loginOverrides).toEqual(['admin']);
            expect(roles.sessionRoleNames()).toEqual(['admin']);
            expect(Object.keys(roles.roles)).toEqual([]);
            expect(await prepareRole(roles, { env, claimId: 'base', probe, stepId: 's' })).toEqual({ probe });
            expect(execs).toEqual([]);
            expect(opened).toEqual(['base']);
        }
    });
    it('role names that exist only on Object.prototype are never reported as overrides', () => {
        const inherited = { constructor: { reference: 'sealed', emailReference: 'sealed-email' }, toString: { reference: 'sealed', emailReference: 'sealed-email' }, admin: { reference: 'sealed', emailReference: 'sealed-email' } } as never;
        const roles = new RunRoles({ admin: { service: 'web', header: 'Authorization', env: 'ADMIN_TOKEN' } } as never, {}, undefined, inherited);
        expect(roles.loginOverrides).toEqual(['admin']);
    });
});
