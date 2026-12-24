import { Pool } from 'pg';

import { accessProvedBy, type KnownAccess, routeWordsOf } from '@libs/runtime/planner/known-access';

import { PgOrganizationPurgeStore } from '../../shared/persistence/organization-purge';
import { applyRetention, ensureRuntimeSchema, RUNTIME_MIGRATIONS } from '../../shared/persistence/runtime-schema';
import { isolatedDatabase } from '../../testing/isolated-database';
import { KnownAccessRefusedError, PgKnownAccess } from './pg-known-access';

// Opt-in: RUNTIME_IT_DATABASE_URL (see pg-hub-store.integration.spec.ts).
const server = process.env.RUNTIME_IT_DATABASE_URL ?? '';
const skip = !server || process.env.SKIP_INTEGRATION === 'true';
const database = isolatedDatabase(server, 'known_access');
const upgraded = isolatedDatabase(server, 'known_access_upgrade');

const json = { 'Content-Type': 'application/json' };
/** Sign up, sign in, and the session in a header; `path` tells one access from another. */
const accessFor = (path: string): KnownAccess => ({
    given: [
        { method: 'POST', path, headers: json, body: '{"email":"<email_1>","password":"<password_1>"}' },
        { method: 'POST', path: '/sessions', headers: json, body: '{"email":"<email_1>","password":"<password_1>"}', capture: { token: '$.token' } },
    ],
    headers: { Authorization: 'Bearer {{token}}' },
});

/** What the worker keeps after a rehearsal on base: the planned probe and the answer base gave it. */
const provedBy = (given: KnownAccess['given'], headers: Record<string, string>) =>
    accessProvedBy(
        [{ entryPoint: 'GET /orders', given, probe: { id: 'p', purpose: 'x', expected: '200', compare: ['status'], spec: { kind: 'http', target: { service: 'api', port: 80 }, method: 'GET', path: '/orders', headers, timeoutMs: 1000 } } }] as never,
        [{ probeId: 'p', request: 'GET /orders', doubts: [], status: 200 }] as never,
        routeWordsOf([]),
    );

(skip ? describe.skip : describe)('runtime_known_access (real Postgres)', () => {
    let pool: Pool;
    let store: PgKnownAccess;
    const a = { organizationId: 'org-a', environmentId: 'env-shared-name' };
    const b = { organizationId: 'org-b', environmentId: 'env-shared-name' };

    beforeAll(async () => {
        await database.create();
        pool = new Pool({ connectionString: database.url, max: 2 });
        await ensureRuntimeSchema(pool);
        store = new PgKnownAccess(pool);
    });
    afterAll(async () => {
        await pool?.end();
        await database.drop();
    });
    beforeEach(async () => {
        await pool.query('DELETE FROM runtime.runtime_known_access');
    });

    /** The whole stored row, its times as text: any write to it shows. */
    const rowOf = async (scope: typeof a) =>
        (await pool.query('SELECT organization_id, environment_id, access::text AS access, updated_at::text AS updated_at, xmin::text AS written_by FROM runtime.runtime_known_access WHERE organization_id = $1 AND environment_id = $2', [scope.organizationId, scope.environmentId])).rows;

    it('gives back what was saved, and a later save of the same environment replaces it', async () => {
        expect(await store.get(a)).toBeUndefined();
        await store.save(a, accessFor('/accounts'));
        expect(await store.get(a)).toEqual(accessFor('/accounts'));
        await pool.query(`UPDATE runtime.runtime_known_access SET updated_at = now() - interval '1 day'`);
        await store.save(a, accessFor('/signup'));
        expect(await store.get(a)).toEqual(accessFor('/signup'));
        expect((await pool.query(`SELECT updated_at > now() - interval '1 minute' AS fresh FROM runtime.runtime_known_access`)).rows).toEqual([{ fresh: true }]);
    });

    it("an organization never reads another's row, though both name the environment the same", async () => {
        await store.save(b, accessFor('/only-b'));
        expect(await store.get(a)).toBeUndefined();
        await store.save(a, accessFor('/only-a'));
        expect(await store.get(a)).toEqual(accessFor('/only-a'));
        expect(await store.get(b)).toEqual(accessFor('/only-b'));
    });

    it("an organization's saves never touch another's row, nor its own other environment's", async () => {
        const sibling = { ...a, environmentId: 'env-other' };
        await store.save(b, accessFor('/only-b'));
        await store.save(sibling, accessFor('/sibling'));
        const before = [await rowOf(b), await rowOf(sibling)];
        await store.save(a, accessFor('/first'));
        await store.save(a, accessFor('/second'));
        expect([await rowOf(b), await rowOf(sibling)]).toEqual(before);
        expect(before.map((rows) => rows.length)).toEqual([1, 1]);
    });

    it.each(["env-shared-name' OR '1'='1", '%', 'org-b', ''])('an environment named %j reads no row of another organization', async (environmentId) => {
        await store.save(b, accessFor('/only-b'));
        expect(await store.get({ organizationId: 'org-a', environmentId })).toBeUndefined();
        expect(await store.get({ organizationId: environmentId, environmentId: b.environmentId })).toEqual(environmentId === 'org-b' ? accessFor('/only-b') : undefined);
    });

    it("the purge of an organization removes all its rows and leaves another's as it was", async () => {
        await store.save(a, accessFor('/only-a'));
        await store.save({ ...a, environmentId: 'env-other' }, accessFor('/only-a'));
        await store.save(b, accessFor('/only-b'));
        const before = await rowOf(b);
        expect((await new PgOrganizationPurgeStore(pool).deleteOrganization('org-a', 1)).deleted).toEqual({ runtime_known_access: 2 });
        expect(await store.get(a)).toBeUndefined();
        expect((await pool.query('SELECT organization_id FROM runtime.runtime_known_access')).rows).toEqual([{ organization_id: 'org-b' }]);
        expect(await rowOf(b)).toEqual(before);
    });

    it('retention removes a row nobody proved again for a year, and keeps one proved since', async () => {
        await store.save(a, accessFor('/old'));
        await store.save(b, accessFor('/old'));
        await pool.query(`UPDATE runtime.runtime_known_access SET updated_at = now() - interval '366 days'`);
        await store.save(b, accessFor('/again'));
        await applyRetention(pool);
        expect(await store.get(a)).toBeUndefined();
        expect(await store.get(b)).toEqual(accessFor('/again'));
    });

    describe('what a proved sign-in writes', () => {
        const { given } = accessFor('/accounts');
        const written = async () => (await pool.query('SELECT access::text AS access FROM runtime.runtime_known_access')).rows.map((r) => r.access as string).join('\n');
        /** As the orchestrator does (accessOf): what the rehearsal proved is saved; a refused save is logged and the Run goes on. */
        const keep = async (g: KnownAccess['given'], headers: Record<string, string>) => {
            const access = provedBy(g, headers);
            if (access) await store.save(a, access).catch(() => undefined);
        };

        it('keeps the name of a captured session, and only the headers of the probe that carry one', async () => {
            await keep(given, { 'Authorization': 'Bearer {{token}}', 'X-Fixed': 'opaque-value-0001' });
            expect(await written()).toContain('Bearer {{token}}');
            expect(await written()).not.toContain('opaque-value-0001');
        });

        const session = { Authorization: 'Bearer {{token}}' };
        const team = (over: Partial<KnownAccess['given'][number]>) => ({ method: 'POST' as const, path: '/teams', headers: json, body: '{}', ...over });

        it.each([
            ['X-Any', `ghp_${'a1B2c3D4e5'.repeat(4)}`],
            ['Authorization', 'Bearer opaque-value-0001'],
        ])('never writes a credential whose shape the redaction knows (%s)', async (name, value) => {
            await keep([...given, team({ headers: { ...json, [name]: value } })], session);
            expect(await written()).not.toContain(value.split(' ').pop());
        });

        it.each([
            ['Basic', { headers: { ...json, Authorization: 'Basic b3BhcXVlLXZhbHVlLTAwMDE=' } }],
            ['no scheme', { headers: { ...json, authorization: 'opaque-value-0001' } }],
            ['a cookie beside a captured one', { headers: { ...json, Cookie: 'theme={{token}}; sid=opaque-value-0001' } }],
            ['an API key', { headers: { ...json, 'X-Api-Key': 'opaque-value-0001' } }],
            ['a session header', { headers: { ...json, 'X-Session-Token': 'opaque-value-0001' } }],
            ['the query', { path: '/teams?access_token=opaque-value-0001' }],
            ['a body field', { body: '{"auth":{"refreshToken":"opaque-value-0001"}}' }],
        ])('never writes a session of no known shape in clear: %s', async (_where, over) => {
            const access = { given: [...given, team(over)], headers: session };
            // Straight to the store, whatever filtered it before: refused, or written without the value.
            const refused = await store.save(a, access).then(() => undefined, (e: Error) => e);
            if (refused) expect(refused).toBeInstanceOf(KnownAccessRefusedError);
            expect(refused?.message ?? '').not.toContain('opaque-value-0001');
            expect(await written()).not.toMatch(/opaque-value-0001|b3BhcXVl/);
        });

        it('refuses what a read would not give back, and leaves the row an earlier Run wrote', async () => {
            await store.save(a, accessFor('/kept-before'));
            const before = await rowOf(a);
            await expect(store.save(a, { given, headers: {} })).rejects.toBeInstanceOf(KnownAccessRefusedError);
            expect(await rowOf(a)).toEqual(before);
        });

        it.each([
            ['Authorization', 'Bearer {{token}}'],
            ['Authorization', '{{token}}'],
            ['Cookie', 'sid={{token}}; csrf={{token}}'],
            ['X-Api-Key', '{{token}}'],
            ['X-Session', '<text_1>{{token}}'],
        ])('keeps a given request whose credential is a captured name (%s: %s)', async (name, value) => {
            await keep([...given, team({ headers: { ...json, [name]: value }, path: '/teams?token={{token}}', body: '{"token":"{{token}}","refreshToken":"<text_2>"}' })], session);
            expect((await store.get(a))?.given[2].headers).toEqual({ ...json, [name]: value });
        });
    });
});

(skip ? describe.skip : describe)('migration 90 on a database at 89 (real Postgres)', () => {
    let pool: Pool;
    const upTo = (version: number) => RUNTIME_MIGRATIONS.filter((m) => m.version <= version);

    beforeAll(async () => {
        await upgraded.create();
        pool = new Pool({ connectionString: upgraded.url, max: 2 });
    });
    afterAll(async () => {
        await pool?.end();
        await upgraded.drop();
    });

    it('adds the table, leaves the rows that were there, and is safe to run again with rows in it', async () => {
        await ensureRuntimeSchema(pool, upTo(89));
        expect((await pool.query(`SELECT to_regclass('runtime.runtime_known_access') AS t`)).rows).toEqual([{ t: null }]);
        await pool.query(`INSERT INTO runtime.runtime_login_scripts (organization_id, environment_id, role, recipe_digest, state) VALUES ('org-a', 'env-1', 'admin', 'd1', 'failed'), ('org-b', 'env-1', 'admin', 'd1', 'failed')`);
        await pool.query(
            `INSERT INTO runtime.runtime_claims (claim_id, cell_id, org_id, run_id, side, state, lease_expires_at, hard_expires_at, machine_size) VALUES ('claim-1', 'cell-1', 'org-a', 'run-1', 'pr', 'bound', now(), now(), 'm')`,
        );
        const existing = async () => [(await pool.query('SELECT * FROM runtime.runtime_login_scripts ORDER BY organization_id')).rows, (await pool.query('SELECT * FROM runtime.runtime_claims')).rows];
        const before = await existing();
        expect(before.map((rows) => rows.length)).toEqual([2, 1]);

        expect(await ensureRuntimeSchema(pool, upTo(90))).toEqual([90]);
        expect(await existing()).toEqual(before);
        const store = new PgKnownAccess(pool);
        const scope = { organizationId: 'org-a', environmentId: 'env-1' };
        await store.save(scope, accessFor('/accounts'));

        // A second boot finds it applied; a database whose record of it was lost runs the SQL itself again.
        expect(await ensureRuntimeSchema(pool, upTo(90))).toEqual([]);
        await pool.query('DELETE FROM runtime.schema_migrations WHERE version = 90');
        expect(await ensureRuntimeSchema(pool, upTo(90))).toEqual([90]);
        expect(await store.get(scope)).toEqual(accessFor('/accounts'));
        expect(await existing()).toEqual(before);
    });

    it('two processes that boot at once on 89 apply it once', async () => {
        await pool.query('DROP TABLE runtime.runtime_known_access; DELETE FROM runtime.schema_migrations WHERE version = 90');
        const other = new Pool({ connectionString: upgraded.url, max: 1 });
        try {
            expect((await Promise.all([ensureRuntimeSchema(pool, upTo(90)), ensureRuntimeSchema(other, upTo(90))])).flat()).toEqual([90]);
        } finally {
            await other.end();
        }
    });

    it('refuses a second row for one organization and environment, and a row with neither', async () => {
        const insert = (org: string | null, env: string | null) => pool.query(`INSERT INTO runtime.runtime_known_access (organization_id, environment_id, access) VALUES ($1, $2, '{}')`, [org, env]);
        await insert('org-c', 'env-1');
        await insert('org-d', 'env-1');
        await expect(insert('org-c', 'env-1')).rejects.toMatchObject({ code: '23505' });
        await expect(insert(null, 'env-1')).rejects.toMatchObject({ code: '23502' });
        await expect(insert('org-c', null)).rejects.toMatchObject({ code: '23502' });
    });
});
