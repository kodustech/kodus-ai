import { Pool } from 'pg';

import { loginPlaceholder } from '@libs/runtime/contracts/login-session';

import { attachLoginSessions, precheckLogins } from './login-sessions';
import { PgLoginScriptsReader } from '@libs/runtime/api/infrastructure/pg-login-scripts.reader';

import { applyRetention, ensureRuntimeSchema } from '../../shared/persistence/runtime-schema';
import { isolatedDatabase } from '../../testing/isolated-database';
import { PgLoginScripts } from './pg-login-scripts';
import { RunRoles } from './probe-roles';

// The worker's attempt start comes back in milliseconds (a JS Date): each event of a race lands in its own millisecond.
const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

const database = isolatedDatabase(process.env.RUNTIME_IT_DATABASE_URL ?? '', 'login_scripts');
const url = database.url;
const skip = !url || process.env.SKIP_INTEGRATION === 'true';

const scriptFor = (role: string, path = '/login') => ({
    steps: [{ goto: path }, { fill: ['#e', loginPlaceholder(role, 'email')] }, { fill: ['#p', loginPlaceholder(role, 'password')] }, { click: 'button' }],
    signedIn: '#avatar',
});

(skip ? describe.skip : describe)('runtime_login_scripts (real Postgres)', () => {
    let pool: Pool;
    let store: PgLoginScripts;
    const scope = { organizationId: 'org-a', environmentId: 'env-1', role: 'admin' };

    beforeAll(async () => {
        await database.create();
        pool = new Pool({ connectionString: url, max: 2 });
        await ensureRuntimeSchema(pool);
        store = new PgLoginScripts(pool);
    });
    afterAll(async () => {
        await pool?.end();
        await database.drop();
    });
    beforeEach(async () => {
        await pool.query('DELETE FROM runtime.runtime_login_scripts');
    });

    it('scopes a script by organization, environment and role', async () => {
        await store.saveLearned(scope, 'd1', scriptFor('admin') as never);
        expect(await store.get(scope, 'd1')).toEqual(scriptFor('admin'));
        expect(await store.get({ ...scope, organizationId: 'org-b' }, 'd1')).toBeUndefined();
        expect(await store.get({ ...scope, environmentId: 'env-2' }, 'd1')).toBeUndefined();
        expect(await store.get({ ...scope, role: 'viewer' }, 'd1')).toBeUndefined();
    });
    it('every write changes only its own row: sibling roles, another environment and another organization are read back unchanged', async () => {
        const siblings = [
            { ...scope, role: 'viewer' },
            { ...scope, environmentId: 'env-2' },
            { ...scope, organizationId: 'org-b' },
        ];
        for (const [i, other] of siblings.entries()) await store.saveLearned(other, 'd1', scriptFor(other.role, `/sibling-${i}`) as never);
        // A failed and an unreadable-credential sibling too: the writes below must not clear or set their notes.
        const failed = { ...scope, role: 'failed-role' };
        await store.markFailed(failed, 'd1', { code: 'step_failed', step: 1 });
        const rowsOf = async () => (await pool.query('SELECT organization_id, environment_id, role, recipe_digest, script, state, failure_code, failure_step, verified_at, updated_at FROM runtime.runtime_login_scripts ORDER BY organization_id, environment_id, role')).rows;
        const others = async () => (await rowsOf()).filter((r) => !(r.organization_id === scope.organizationId && r.environment_id === scope.environmentId && r.role === scope.role));
        const before = await others();
        expect(before).toHaveLength(4);
        const writes: Array<() => Promise<void>> = [
            () => store.saveLearned(scope, 'd1', scriptFor('admin') as never),
            () => store.markUnavailable(scope, 'd1'),
            () => store.clearUnavailable(scope),
            () => store.markFailed(scope, 'd1', { code: 'not_signed_in', step: 3 }),
            () => store.saveLearned(scope, 'd2', scriptFor('admin', '/signin') as never),
        ];
        for (const write of writes) {
            await write();
            expect(await others()).toEqual(before);
        }
        const mine = (await rowsOf()).filter((r) => r.organization_id === scope.organizationId && r.environment_id === scope.environmentId && r.role === scope.role);
        expect(mine).toHaveLength(1);
        expect(mine[0]).toMatchObject({ recipe_digest: 'd2', state: 'learned', script: scriptFor('admin', '/signin') });
    });
    it('keeps the service that serves the sign-in page, and still reads a script stored without one', async () => {
        const learned = { ...scriptFor('admin'), target: { service: 'web', port: 3000 } };
        await store.saveLearned(scope, 'd1', learned as never);
        expect(await store.get(scope, 'd1')).toEqual(learned);
        // A row an older worker wrote: the script alone.
        await pool.query('UPDATE runtime.runtime_login_scripts SET script = $1::jsonb', [JSON.stringify(scriptFor('admin'))]);
        expect(await store.get(scope, 'd1')).toEqual(scriptFor('admin'));
    });
    it('answers only for the recipe digest it was learned under', async () => {
        await store.saveLearned(scope, 'd1', scriptFor('admin') as never);
        expect(await store.get(scope, 'd2')).toBeUndefined();
    });
    it('a newer verified script for another digest replaces the row: one row per scope, the latest verified wins', async () => {
        await store.saveLearned(scope, 'd1', scriptFor('admin') as never);
        await store.saveLearned(scope, 'd2', scriptFor('admin', '/signin') as never);
        expect(await store.get(scope, 'd2')).toEqual(scriptFor('admin', '/signin'));
        expect(await store.get(scope, 'd1')).toBeUndefined();
        expect((await pool.query('SELECT 1 FROM runtime.runtime_login_scripts')).rowCount).toBe(1);
    });
    it('a failure under another digest leaves the learned script alone', async () => {
        await store.saveLearned(scope, 'd1', scriptFor('admin') as never);
        await store.markFailed(scope, 'd2', { code: 'not_signed_in', step: 3 });
        expect(await store.get(scope, 'd1')).toEqual(scriptFor('admin'));
    });
    it('a failure under another digest is noted for the screen while that script stays in use, and a session that opens clears it', async () => {
        const reader = new PgLoginScriptsReader(pool);
        await store.saveLearned(scope, 'd1', scriptFor('admin') as never);
        await store.markFailed(scope, 'd2', { code: 'not_signed_in', step: 3 });
        expect(await store.get(scope, 'd1')).toEqual(scriptFor('admin'));
        expect(await store.get(scope, 'd2')).toBeUndefined();
        expect((await pool.query('SELECT recipe_digest, state, failure_code, failure_step FROM runtime.runtime_login_scripts')).rows).toEqual([
            { recipe_digest: 'd1', state: 'learned', failure_code: 'not_signed_in', failure_step: 3 },
        ]);
        // The screen no longer says "Signed in" while no Run of the current recipe can sign in.
        expect((await reader.states(scope.organizationId, scope.environmentId)).admin).toMatchObject({ state: 'failed', code: 'not_signed_in', step: 3 });
        await store.clearUnavailable(scope);
        const after = (await reader.states(scope.organizationId, scope.environmentId)).admin;
        expect(after).toMatchObject({ state: 'learned' });
        expect(after).not.toHaveProperty('code');
    });
    it('a script a session keeps opening with is kept by retention past a year without a relearn', async () => {
        await store.saveLearned(scope, 'd1', scriptFor('admin') as never);
        await store.saveLearned({ ...scope, role: 'unused' }, 'd1', scriptFor('unused') as never);
        await pool.query(`UPDATE runtime.runtime_login_scripts SET updated_at = now() - interval '366 days'`);
        await store.clearUnavailable(scope);
        await applyRetention(pool);
        expect(await store.get(scope, 'd1')).toEqual(scriptFor('admin'));
        expect(await store.get({ ...scope, role: 'unused' }, 'd1')).toBeUndefined();
    });
    it('a failure under the same digest takes the script out of use and keeps the code', async () => {
        await store.saveLearned(scope, 'd1', scriptFor('admin') as never);
        await store.markFailed(scope, 'd1', { code: 'not_signed_in', step: 3 });
        expect(await store.get(scope, 'd1')).toBeUndefined();
        const { rows } = await pool.query('SELECT state, failure_code, failure_step FROM runtime.runtime_login_scripts');
        expect(rows).toEqual([{ state: 'failed', failure_code: 'not_signed_in', failure_step: 3 }]);
    });
    it('a failure with no learned row is recorded, and a later verified script clears it', async () => {
        await store.markFailed(scope, 'd1', { code: 'step_failed', step: 1 });
        expect((await pool.query('SELECT state FROM runtime.runtime_login_scripts')).rows).toEqual([{ state: 'failed' }]);
        await store.saveLearned(scope, 'd1', scriptFor('admin') as never);
        expect(await store.get(scope, 'd1')).toEqual(scriptFor('admin'));
        expect((await pool.query('SELECT failure_code FROM runtime.runtime_login_scripts')).rows).toEqual([{ failure_code: null }]);
    });
    it('a script verified after this learning began is not overwritten by it', async () => {
        const began = new Date(Date.now() - 60_000);
        await store.saveLearned(scope, 'd1', scriptFor('admin', '/newer') as never);
        await store.saveLearned(scope, 'd1', scriptFor('admin', '/older') as never, began);
        expect(await store.get(scope, 'd1')).toEqual(scriptFor('admin', '/newer'));
        // A learning that began after the stored one was verified replaces it.
        await store.saveLearned(scope, 'd1', scriptFor('admin', '/fresh') as never, new Date(Date.now() + 1_000));
        expect(await store.get(scope, 'd1')).toEqual(scriptFor('admin', '/fresh'));
    });
    it('an unreadable credential is noted on a learned row without taking the script out of use, and clears', async () => {
        await store.saveLearned(scope, 'd1', scriptFor('admin') as never);
        await store.markUnavailable(scope, 'd1');
        expect(await store.get(scope, 'd1')).toEqual(scriptFor('admin'));
        expect((await pool.query('SELECT state, failure_code FROM runtime.runtime_login_scripts')).rows).toEqual([{ state: 'learned', failure_code: 'credential_unavailable' }]);
        await store.clearUnavailable(scope);
        expect((await pool.query('SELECT state, failure_code FROM runtime.runtime_login_scripts')).rows).toEqual([{ state: 'learned', failure_code: null }]);
    });
    it('an unreadable credential of an attempt that began before a newer script was verified leaves no note; a later attempt notes it', async () => {
        const row = async () => (await pool.query('SELECT state, failure_code FROM runtime.runtime_login_scripts')).rows;
        const began = await store.databaseTime();
        await tick();
        await store.saveLearned(scope, 'd1', scriptFor('admin') as never);
        await store.markUnavailable(scope, 'd1', began);
        expect(await row()).toEqual([{ state: 'learned', failure_code: null }]);
        await tick();
        await store.markUnavailable(scope, 'd1', await store.databaseTime());
        expect(await row()).toEqual([{ state: 'learned', failure_code: 'credential_unavailable' }]);
        // A failure of the sign-in itself still stands, whatever the time.
        await store.markFailed(scope, 'd1', { code: 'not_signed_in', step: 2 });
        await store.markUnavailable(scope, 'd1', await store.databaseTime());
        expect(await row()).toEqual([{ state: 'failed', failure_code: 'not_signed_in' }]);
    });
    it.each([
        ['a failed sign-in', (since?: Date) => store.markFailed(scope, 'd1', { code: 'not_signed_in', step: 2 }, since), { state: 'failed', failure_code: 'not_signed_in' }],
        ['an unreadable credential', (since?: Date) => store.markUnavailable(scope, 'd1', since), { state: 'learned', failure_code: 'credential_unavailable' }],
    ])('%s of an attempt that began before a session opened with the stored script leaves no note; a later attempt does', async (_what, note, noted) => {
        const row = async () => (await pool.query('SELECT state, failure_code, updated_at FROM runtime.runtime_login_scripts')).rows[0];
        await store.saveLearned(scope, 'd1', scriptFor('admin') as never);
        await tick();
        const older = await store.databaseTime();
        await tick();
        // Another Run signs in with the same script, and learns nothing: verified_at does not move.
        await store.noteOpened(scope, 'd1');
        const opened = (await row()).updated_at;
        await tick();
        await note(older);
        expect(await row()).toEqual({ state: 'learned', failure_code: null, updated_at: opened });
        expect(await store.get(scope, 'd1')).toEqual(scriptFor('admin'));
        await note(await store.databaseTime());
        expect(await row()).toMatchObject(noted);
    });
    describe('a sign-in with the stored script outside the precheck (another Run is planning)', () => {
        const signIn = async (claimId: string, digest = 'd1') => {
            const roles = new RunRoles({}, {}, undefined, { admin: { reference: 'sealed', emailReference: 'sealed-email' } } as never);
            attachLoginSessions({ roles, scripts: store, scope: { organizationId: scope.organizationId, environmentId: scope.environmentId }, recipeDigest: digest, baseClaimId: 'base', runId: '0f7f0d9e-0000-4000-8000-000000000000', attempt: 1 });
            expect(await roles.ensureSession({ openSession: async () => ({ status: 'open', durationMs: 1 }) } as never, claimId, scope.role, 'plan')).toEqual({ ok: true });
        };
        const row = async () => (await pool.query('SELECT state, failure_code FROM runtime.runtime_login_scripts')).rows;
        /** One Run's sign-in fails, `then` happens, and only then is that failure written. */
        const failedBefore = async (then: () => Promise<void>) => {
            await store.saveLearned(scope, 'd1', scriptFor(scope.role) as never);
            await tick();
            const older = await store.databaseTime();
            await tick();
            await then();
            await tick();
            await store.markFailed(scope, 'd1', { code: 'not_signed_in', step: 2 }, older);
        };
        it('on base, keeps the script an older failure would take out; a later failure still does', async () => {
            await failedBefore(() => signIn('base'));
            expect(await row()).toEqual([{ state: 'learned', failure_code: null }]);
            await store.markFailed(scope, 'd1', { code: 'not_signed_in', step: 2 }, await store.databaseTime());
            expect(await store.get(scope, 'd1')).toBeUndefined();
        });
        it('does not swallow a failure noted in the same millisecond, right after it', async () => {
            await store.saveLearned(scope, 'd1', scriptFor(scope.role) as never);
            await tick();
            const roles = new RunRoles({}, {}, undefined, { admin: { reference: 'sealed', emailReference: 'sealed-email' } } as never);
            const common = { roles, scripts: store, scope: { organizationId: scope.organizationId, environmentId: scope.environmentId }, recipeDigest: 'd1', runId: '0f7f0d9e-0000-4000-8000-000000000000', attempt: 1 };
            attachLoginSessions({ ...common, baseClaimId: 'base' });
            // The PR side reads the database's clock in the millisecond base's sign-in was recorded in.
            const env = { openSession: async (c: string) => (c === 'base' ? { status: 'open', durationMs: 1 } : { status: 'failed', code: 'credential_unavailable', durationMs: 1 }) } as never;
            const clock = jest.spyOn(store, 'databaseTime').mockImplementation(async () => {
                const last = (await pool.query("SELECT date_trunc('milliseconds', updated_at) AS at FROM runtime.runtime_login_scripts")).rows[0].at as Date;
                await pool.query("UPDATE runtime.runtime_login_scripts SET verified_at = verified_at - interval '1 hour'");
                return last;
            });
            await precheckLogins({ ...common, env, used: [scope.role], claims: { base: 'base', pr: 'pr' } }).finally(() => clock.mockRestore());
            expect(await row()).toEqual([{ state: 'learned', failure_code: 'credential_unavailable' }]);
        });
        it('on the PR, does not: the script is judged on base', async () => {
            await failedBefore(() => signIn('pr'));
            expect(await row()).toEqual([{ state: 'failed', failure_code: 'not_signed_in' }]);
        });
        it('leaves a note that is on the row, which speaks of both sides', async () => {
            await store.saveLearned(scope, 'd1', scriptFor(scope.role) as never);
            await store.markUnavailable(scope, 'd1');
            const noted = (await pool.query('SELECT updated_at FROM runtime.runtime_login_scripts')).rows;
            await tick();
            await signIn('base');
            expect(await row()).toEqual([{ state: 'learned', failure_code: 'credential_unavailable' }]);
            expect((await pool.query('SELECT updated_at FROM runtime.runtime_login_scripts')).rows).toEqual(noted);
        });
    });
    it('a session opened under one recipe digest does not hide a failure under another', async () => {
        await store.saveLearned(scope, 'd1', scriptFor('admin') as never);
        await tick();
        const learning = await store.databaseTime();
        await tick();
        await store.noteOpened(scope, 'd1');
        await store.markFailed(scope, 'd2', { code: 'not_signed_in', step: 3 }, learning);
        expect((await pool.query('SELECT recipe_digest, state, failure_code FROM runtime.runtime_login_scripts')).rows).toEqual([{ recipe_digest: 'd1', state: 'learned', failure_code: 'not_signed_in' }]);
        expect(await store.get(scope, 'd1')).toEqual(scriptFor('admin'));
    });
    it('a note on the row is no sign-in: an older failure still takes the script out', async () => {
        await store.saveLearned(scope, 'd1', scriptFor('admin') as never);
        await tick();
        const older = await store.databaseTime();
        await tick();
        await store.markUnavailable(scope, 'd1');
        await store.markFailed(scope, 'd1', { code: 'not_signed_in', step: 2 }, older);
        expect(await store.get(scope, 'd1')).toBeUndefined();
    });
    it('a session that began before a newer failure was noted leaves that note', async () => {
        await store.saveLearned(scope, 'd1', scriptFor('admin') as never);
        const began = await store.databaseTime();
        await tick();
        await store.markUnavailable(scope, 'd1');
        await store.clearUnavailable(scope, began);
        expect((await pool.query('SELECT state, failure_code FROM runtime.runtime_login_scripts')).rows).toEqual([{ state: 'learned', failure_code: 'credential_unavailable' }]);
        await store.clearUnavailable(scope, await store.databaseTime());
        expect((await pool.query('SELECT state, failure_code FROM runtime.runtime_login_scripts')).rows).toEqual([{ state: 'learned', failure_code: null }]);
    });
    it('an older sign-in that ends after a newer one began does not stop the newer one from clearing the note', async () => {
        await store.saveLearned(scope, 'd1', scriptFor('admin') as never);
        const older = await store.databaseTime();
        await tick();
        await store.markUnavailable(scope, 'd1');
        await tick();
        const newer = await store.databaseTime();
        await store.clearUnavailable(scope, older);
        await store.clearUnavailable(scope, newer);
        expect((await pool.query('SELECT state, failure_code FROM runtime.runtime_login_scripts')).rows).toEqual([{ state: 'learned', failure_code: null }]);
    });
    it('reads its learning start from the database clock, which is the clock verified_at is written with', async () => {
        const began = await store.databaseTime();
        await store.saveLearned(scope, 'd1', scriptFor('admin') as never);
        const { rows } = await pool.query('SELECT verified_at FROM runtime.runtime_login_scripts');
        expect((rows[0].verified_at as Date).getTime()).toBeGreaterThanOrEqual(began.getTime());
        // Whatever the worker's own clock says (here a year ahead), a learning that began before the stored script was verified does not replace it.
        const real = Date.now;
        Date.now = () => real() + 365 * 24 * 3600 * 1000;
        try {
            const later = await store.databaseTime();
            expect(Math.abs(later.getTime() - real())).toBeLessThan(60_000);
        } finally {
            Date.now = real;
        }
        await store.saveLearned(scope, 'd1', scriptFor('admin', '/stale') as never, began);
        expect(await store.get(scope, 'd1')).toEqual(scriptFor('admin'));
    });
    it('a failure of an attempt that began before a newer script was verified leaves that script in use; a later attempt takes it out', async () => {
        const began = await store.databaseTime();
        await store.saveLearned(scope, 'd1', scriptFor('admin', '/newer') as never);
        await store.markFailed(scope, 'd1', { code: 'not_signed_in', step: 2 }, began);
        expect(await store.get(scope, 'd1')).toEqual(scriptFor('admin', '/newer'));
        expect((await pool.query('SELECT state, failure_code FROM runtime.runtime_login_scripts')).rows).toEqual([{ state: 'learned', failure_code: null }]);
        await tick();
        await store.markFailed(scope, 'd1', { code: 'not_signed_in', step: 2 }, await store.databaseTime());
        expect(await store.get(scope, 'd1')).toBeUndefined();
        // With no `since` the failure is recorded as it always was.
        await store.saveLearned(scope, 'd1', scriptFor('admin') as never);
        await store.markFailed(scope, 'd1', { code: 'step_failed', step: 1 });
        expect(await store.get(scope, 'd1')).toBeUndefined();
    });
});
