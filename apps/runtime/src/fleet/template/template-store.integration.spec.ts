import { Pool } from 'pg';

import { PgCommandStore } from '../../shared/persistence/pg-command-store';
import { PgTemplateReader } from '@libs/runtime/api/infrastructure/pg-runtime-readers';

import { ensureRuntimeSchema } from '../../shared/persistence/runtime-schema';
import { isolatedDatabase } from '../../testing/isolated-database';
import { PgTemplateSetupRequester } from './pg-template-setup-requester';
import { templateNameOf } from './template-name';
import { PgSetupCandidates } from './setup-candidates-store';
import { PgTemplateStore, StoreTemplateResolver, TEMPLATE_FAILURE_BACKOFF_MS } from './template-store';

// Opt-in: RUNTIME_IT_DATABASE_URL. docs/runtime/host-providers.md §8.2.
const database = isolatedDatabase(process.env.RUNTIME_IT_DATABASE_URL ?? '', 'env_templates');
const skip = !database.url || process.env.SKIP_INTEGRATION === 'true';

(skip ? describe.skip : describe)('environment templates (real Postgres)', () => {
    let pool: Pool;

    beforeAll(async () => {
        await database.create();
        pool = new Pool({ connectionString: database.url, max: 2 });
        await ensureRuntimeSchema(pool);
    });

    afterAll(async () => {
        await pool?.end();
        await database.drop();
    });

    it("a Run host starts from the environment's one ready template on its pool; a newer build replaces it and names the old snapshot", async () => {
        const store = new PgTemplateStore(pool);
        const resolver = new StoreTemplateResolver(store);
        const key = (fingerprint: string) => ({ organizationId: 'org-k', environmentId: 'env-1', poolId: 'agent37-eu-perrun', fingerprint, cellBase: '' });
        const [a, b] = ['a'.repeat(64), 'b'.repeat(64)];
        await store.begin({ ...key(a), name: templateNameOf('org-k', 'env-1', a) });
        expect(await resolver.resolve({ organizationId: 'org-k', environmentId: 'env-1', poolId: 'agent37-eu-perrun' })).toBeNull();
        expect(await store.promote(key(a))).toEqual([]);
        expect(await resolver.resolve({ organizationId: 'org-k', environmentId: 'env-1', poolId: 'agent37-eu-perrun' })).toBe(templateNameOf('org-k', 'env-1', a));
        await store.begin({ ...key(b), name: templateNameOf('org-k', 'env-1', b) });
        expect(await store.promote(key(b))).toEqual([templateNameOf('org-k', 'env-1', a)]);
        expect(await resolver.resolve({ organizationId: 'org-k', environmentId: 'env-1', poolId: 'agent37-eu-perrun' })).toBe(templateNameOf('org-k', 'env-1', b));
        expect(await resolver.resolve({ organizationId: 'org-other', environmentId: 'env-1', poolId: 'agent37-eu-perrun' })).toBeNull();
        await store.fail(key(b), 'x');
        expect((await store.find('org-k', 'env-1', 'agent37-eu-perrun', b))?.state).toBe('ready');
    });

    it('a pool moved to a new cell base serves no template of the old one; the build on the new base replaces it and names the old snapshot', async () => {
        const store = new PgTemplateStore(pool);
        const resolver = new StoreTemplateResolver(store);
        const fp = 'c'.repeat(64);
        const at = { organizationId: 'org-n', environmentId: 'env-n', poolId: 'p', fingerprint: fp };
        const [v9, v10] = ['kodus-cell-v9', 'kodus-cell-v10'];
        const on = (cellBase: string) => ({ organizationId: 'org-n', environmentId: 'env-n', poolId: 'p', provider: 'agent37', cellBase });
        expect(await store.begin({ ...at, name: templateNameOf('org-n', 'env-n', fp, v9), cellBase: v9 })).toBe(true);
        await store.promote(at);
        expect(await resolver.resolve(on(v9))).toBe(templateNameOf('org-n', 'env-n', fp, v9));
        // The pool now names v10: the v9 disk holds the old cell, so a Run host boots the base and the template needs a build.
        expect(await resolver.resolve(on(v10))).toBeNull();
        expect(await store.holds({ ...at, cellBase: v10 }, new Date(Date.now() - 1_800_000))).toBe(false);
        expect(await store.holds({ ...at, cellBase: v9 }, new Date(Date.now() - 1_800_000))).toBe(true);
        // Ready on its own base, a second build of the same base is refused; on the new base it takes the row over.
        expect(await store.begin({ ...at, name: templateNameOf('org-n', 'env-n', fp, v9), cellBase: v9 })).toBe(false);
        expect(await store.begin({ ...at, name: templateNameOf('org-n', 'env-n', fp, v10), cellBase: v10, setupHostId: 'tpl-v10' })).toBe(true);
        expect(await store.find('org-n', 'env-n', 'p', fp)).toMatchObject({ state: 'building', cellBase: v10, name: templateNameOf('org-n', 'env-n', fp, v10) });
        // Promoted, the v9 snapshot is the one to delete, once.
        expect(await store.promote(at)).toEqual([templateNameOf('org-n', 'env-n', fp, v9)]);
        expect(await resolver.resolve(on(v10))).toBe(templateNameOf('org-n', 'env-n', fp, v10));
        expect(await store.promote(at)).toEqual([]);
    });

    it('a failed build on the new base keeps the old snapshot to delete until a later build is promoted', async () => {
        const store = new PgTemplateStore(pool);
        const fp = '9'.repeat(64);
        const at = { organizationId: 'org-f', environmentId: 'env-f', poolId: 'p', fingerprint: fp };
        await store.begin({ ...at, name: templateNameOf('org-f', 'env-f', fp, 'v1'), cellBase: 'v1' });
        await store.promote(at);
        await store.begin({ ...at, name: templateNameOf('org-f', 'env-f', fp, 'v2'), cellBase: 'v2' });
        await store.fail(at, 'bake_failed');
        await store.begin({ ...at, name: templateNameOf('org-f', 'env-f', fp, 'v2'), cellBase: 'v2' });
        expect(await store.promote(at)).toEqual([templateNameOf('org-f', 'env-f', fp, 'v1')]);
    });

    it('a stopped platform bake failure holds its key for PLATFORM_BAKE_RETRY_HOURS, then is tried again; a stopped setup failure keeps holding', async () => {
        const store = new PgTemplateStore(pool);
        for (const [env, failure, released] of [
            ['env-ib', 'image_bake_failed:error: bake volume logs_data', true],
            ['env-legacy', 'bake_failed:error: bake volume logs_data', true],
            ['env-legacy-src', 'bake_failed:timeout@template', true],
            ['env-own', 'bake_failed:boot:command_failed: npm start exited 1', false],
            ['env-own-timeout', 'bake_failed:bake_timeout', false],
        ] as const) {
            const fp = '6'.repeat(64);
            const at = { organizationId: 'org-ib', environmentId: env, poolId: 'p1', fingerprint: fp };
            for (let i = 0; i < 3; i++) {
                await store.begin({ ...at, name: templateNameOf('org-ib', env, fp, 'v1'), cellBase: 'v1' });
                await store.fail(at, failure);
            }
            const key = { ...at, cellBase: 'v1' };
            // What the rebuild pass and a Run's demand pass: past the ordinary backoff, so only the stop can hold the key.
            const failedAfter = new Date(Date.now() - TEMPLATE_FAILURE_BACKOFF_MS);
            await pool.query(`UPDATE runtime.runtime_env_templates SET updated_at = now() - interval '5 hours' WHERE environment_id = $1`, [env]);
            expect([env, await store.holds(key, failedAfter)]).toEqual([env, true]);
            await pool.query(`UPDATE runtime.runtime_env_templates SET updated_at = now() - interval '7 hours' WHERE environment_id = $1`, [env]);
            expect([env, await store.holds(key, failedAfter)]).toEqual([env, !released]);
        }
    });

    it('the 6 h retry of a stopped image bake starts a fresh count, so an uncounted failure after it never holds the key for good', async () => {
        const store = new PgTemplateStore(pool);
        const fp = '7'.repeat(64);
        const at = { organizationId: 'org-ib2', environmentId: 'env-ib2', poolId: 'p1', fingerprint: fp };
        const row = { ...at, name: templateNameOf('org-ib2', 'env-ib2', fp, 'v1'), cellBase: 'v1' };
        for (let i = 0; i < 3; i++) {
            await store.begin(row);
            await store.fail(at, 'image_bake_failed:error');
        }
        await pool.query(`UPDATE runtime.runtime_env_templates SET updated_at = now() - interval '7 hours' WHERE environment_id = 'env-ib2'`);
        expect(await store.begin(row)).toBe(true);
        const count = await pool.query(`SELECT consecutive_failures FROM runtime.runtime_env_templates WHERE environment_id = 'env-ib2'`);
        expect(count.rows[0].consecutive_failures).toBe(0);
        await store.fail(at, 'save_failed:provider_500');
        await pool.query(`UPDATE runtime.runtime_env_templates SET updated_at = now() - interval '1 day' WHERE environment_id = 'env-ib2'`);
        expect(await store.holds({ ...at, cellBase: 'v1' }, new Date(Date.now() - TEMPLATE_FAILURE_BACKOFF_MS))).toBe(false);
    });

    it('a setup the product refused stops at once and holds every pool and base of the environment until a newer setup or a retry', async () => {
        const store = new PgTemplateStore(pool);
        const fp = '7'.repeat(64);
        const at = { organizationId: 'org-sr', environmentId: 'env-sr', poolId: 'p1', fingerprint: fp };
        await store.begin({ ...at, name: templateNameOf('org-sr', 'env-sr', fp, 'v1'), cellBase: 'v1' });
        expect(await store.fail(at, 'setup_refused:setup:token_unavailable: no token')).toEqual({ stopped: 1 });
        const elsewhere = { organizationId: 'org-sr', environmentId: 'env-sr', poolId: 'p2', fingerprint: '8'.repeat(64), cellBase: 'v2' };
        const longAgo = new Date(Date.now() - 86_400_000);
        expect(await store.holds(elsewhere, new Date())).toBe(true);
        expect(await store.holds(elsewhere, new Date(), longAgo)).toBe(true);
        expect(await store.holds(elsewhere, new Date(), new Date(Date.now() + 60_000))).toBe(false);
        expect(await store.holds({ ...elsewhere, environmentId: 'env-other' }, new Date())).toBe(false);
        expect(await new PgTemplateReader(pool).stoppedFor('org-sr', 'env-sr')).toMatchObject({ failures: 1, reason: 'setup_refused:setup:token_unavailable: no token' });
        await new PgCommandStore(pool).releaseStoppedTemplates({ organizationId: 'org-sr', environmentId: 'env-sr' });
        expect(await store.holds(elsewhere, new Date(), longAgo)).toBe(false);
    });

    it('the setup request marks only the building row of that environment', async () => {
        const store = new PgTemplateStore(pool);
        const fp = 'd'.repeat(64);
        const row = (env: string) => ({ organizationId: 'org-r', environmentId: env, poolId: 'p', fingerprint: fp, name: templateNameOf('org-r', env, fp), cellBase: '' });
        await store.begin(row('env-a'));
        await store.begin(row('env-b'));
        await new PgTemplateSetupRequester(pool).request({ organizationId: 'org-r', environmentId: 'env-a', poolId: 'p', fingerprint: fp, key: 'template:org-r/env-a:tpl-1', boundKey: 'template:org-r/env-a' });
        const keys = (await pool.query(`SELECT environment_id, setup_key FROM runtime.runtime_env_templates WHERE org_id = 'org-r' ORDER BY environment_id`)).rows;
        expect(keys).toEqual([
            { environment_id: 'env-a', setup_key: 'template:org-r/env-a:tpl-1' },
            { environment_id: 'env-b', setup_key: null },
        ]);
    });

    it("names the setup host of every template still building, a retry's new host replacing the failed one, and none once it is over", async () => {
        const store = new PgTemplateStore(pool);
        const fp = 'e'.repeat(64);
        const row = { organizationId: 'org-h', environmentId: 'env-h', poolId: 'p', fingerprint: fp, name: templateNameOf('org-h', 'env-h', fp), cellBase: '' };
        await store.begin({ ...row, setupHostId: 'tpl-first' });
        expect(await store.buildingSetupHosts()).toContain('tpl-first');
        await store.fail(row, 'build_error');
        expect(await store.buildingSetupHosts()).not.toContain('tpl-first');
        await store.begin({ ...row, setupHostId: 'tpl-retry' });
        expect(await store.buildingSetupHosts()).toContain('tpl-retry');
        await store.promote(row);
        expect(await store.buildingSetupHosts()).not.toContain('tpl-retry');
    });
    it("reads the failure of the environment's newest build on a cell base, and nothing once a later build is ready", async () => {
        const store = new PgTemplateStore(pool);
        const fp = '9'.repeat(64);
        const row = { organizationId: 'org-lf', environmentId: 'env-lf', poolId: 'p', fingerprint: fp, name: templateNameOf('org-lf', 'env-lf', fp, 'base-1'), cellBase: 'base-1' };
        expect(await store.lastFailure('org-lf', 'env-lf', 'p', 'base-1')).toBeNull();
        await store.begin(row);
        await store.fail(row, 'bake_failed@template');
        expect(await store.lastFailure('org-lf', 'env-lf', 'p', 'base-1')).toBe('bake_failed@template');
        expect(await store.lastFailure('org-lf', 'env-lf', 'p', 'base-2')).toBeNull();
        await store.begin(row);
        await store.promote(row);
        expect(await store.lastFailure('org-lf', 'env-lf', 'p', 'base-1')).toBeNull();
    });

    it('holds a fingerprint while a ready or building template has it, or its build failed after the backoff start', async () => {
        const store = new PgTemplateStore(pool);
        const fp = 'f'.repeat(64);
        const row = { organizationId: 'org-b', environmentId: 'env-b', poolId: 'p', fingerprint: fp, name: templateNameOf('org-b', 'env-b', fp), cellBase: '' };
        const ago = (ms: number) => new Date(Date.now() - ms);
        expect(await store.holds(row, ago(1_800_000))).toBe(false);
        await store.begin(row);
        expect(await store.holds(row, ago(1_800_000))).toBe(true);
        await store.fail(row, 'build_error');
        expect(await store.holds(row, ago(1_800_000))).toBe(true);
        expect(await store.holds(row, new Date(Date.now() + 60_000))).toBe(false);
        await store.begin(row);
        await store.promote(row);
        expect(await store.holds(row, new Date(Date.now() + 60_000))).toBe(true);
    });

    it("lists the orgs' active setups updated recently, never a template build's own setup", async () => {
        const insert = (env: string, org: string, key: string, state: string, ageMs: number) =>
            pool.query(
                `INSERT INTO runtime.runtime_environment_setups (environment_id, organization_id, repository_id, setup_key, state, requested_at, updated_at, record) VALUES ($1, $2, 'r', $3, $4, now(), now() - ($5 || ' milliseconds')::interval, '{"steps":[],"blockers":[],"refSource":"default_branch"}')`,
                [env, org, key, state, String(ageMs)],
            );
        await insert('c-new', 'org-c', 'k1', 'active', 1000);
        await insert('c-tpl', 'org-c', 'template:org-c/c-tpl:tpl-1', 'active', 1000);
        await insert('c-old', 'org-c', 'k2', 'active', 3 * 86_400_000);
        await insert('c-run', 'org-c', 'k3', 'setting_up', 1000);
        await insert('c-other', 'org-z', 'k4', 'active', 1000);
        const since = new Date(Date.now() - 86_400_000);
        const candidates = new PgSetupCandidates(pool);
        expect((await candidates.activeSince(since, ['org-c'], 50)).map((r) => r.environmentId)).toEqual(['c-new']);
        expect((await candidates.activeSince(since, null, 50)).map((r) => r.environmentId).sort()).toEqual(['c-new', 'c-other']);
    });

    it('an environment whose setup is days old but that ran a PR recently is still a candidate (a new cell base reaches it)', async () => {
        const setup = (env: string) =>
            pool.query(
                `INSERT INTO runtime.runtime_environment_setups (environment_id, organization_id, repository_id, setup_key, state, requested_at, updated_at, record) VALUES ($1, 'org-u', 'r', $2, 'active', now() - interval '3 days', now() - interval '3 days', '{"steps":[],"blockers":[],"refSource":"default_branch"}')`,
                [env, `k-${env}`],
            );
        const run = (id: string, env: string, age: string) =>
            pool.query(`INSERT INTO runtime.runtime_runs (run_id, organization_id, environment_id, state, requested_at, updated_at) VALUES ($1, 'org-u', $2, 'finished', now() - $3::interval, now() - $3::interval)`, [id, env, age]);
        await setup('u-used');
        await setup('u-idle');
        await run('run-u-1', 'u-used', '1 hour');
        await run('run-u-2', 'u-idle', '3 days');
        const candidates = new PgSetupCandidates(pool);
        expect((await candidates.activeSince(new Date(Date.now() - 86_400_000), ['org-u'], 50)).map((r) => r.environmentId)).toEqual(['u-used']);
    });
    it('a build left building for hours (its fleet died) is dead: a new build takes it over and it holds nothing', async () => {
        const store = new PgTemplateStore(pool);
        const fp = 'f'.repeat(64);
        const row = { organizationId: 'org-s', environmentId: 'env-s', poolId: 'p', fingerprint: fp, name: templateNameOf('org-s', 'env-s', fp), cellBase: '' };
        await store.begin({ ...row, setupHostId: 'tpl-dead' });
        expect(await store.holds(row, new Date(Date.now() - 30 * 60_000))).toBe(true);
        await pool.query(`UPDATE runtime.runtime_env_templates SET updated_at = now() - interval '4 hours' WHERE org_id = 'org-s'`);
        expect(await store.holds(row, new Date(Date.now() - 30 * 60_000))).toBe(false);
        expect(await store.buildingSetupHosts()).not.toContain('tpl-dead');
        await store.begin({ ...row, setupHostId: 'tpl-new' });
        expect(await store.buildingSetupHosts()).toContain('tpl-new');
        // A recent building row is never taken over by a second build.
        await store.begin({ ...row, setupHostId: 'tpl-second' });
        expect(await store.buildingSetupHosts()).toContain('tpl-new');
        expect(await store.buildingSetupHosts()).not.toContain('tpl-second');
    });

    it('lists the building templates with how long since each was touched, and ends one as failed only while it still names that setup host', async () => {
        const store = new PgTemplateStore(pool);
        const fp = 'd'.repeat(64);
        const at = { organizationId: 'org-w', environmentId: 'env-w', poolId: 'p', fingerprint: fp };
        await store.begin({ ...at, name: 'n', cellBase: 'v29', setupHostId: 'tpl-old' });
        await pool.query(`UPDATE runtime.runtime_env_templates SET updated_at = now() - interval '90 minutes' WHERE org_id = 'org-w'`);
        const [row] = (await store.building()).filter((b) => b.organizationId === 'org-w');
        expect(row).toMatchObject({ environmentId: 'env-w', cellBase: 'v29', setupHostId: 'tpl-old' });
        expect(row.idleMs).toBeGreaterThan(89 * 60_000);
        expect(await store.failStale(at, 'tpl-other', 'build_timeout')).toBe(false);
        expect((await store.find('org-w', 'env-w', 'p', fp))?.state).toBe('building');
        expect(await store.failStale(at, 'tpl-old', 'setup_host_gone')).toBe(true);
        expect(await store.failStale(at, 'tpl-old', 'setup_host_gone')).toBe(false);
        expect((await store.building()).filter((b) => b.organizationId === 'org-w')).toEqual([]);
    });

    // dev 2026-11-28: a build the watchdog ended kept its row's slot; it now checks the row is still its own, and its failure
    // never lands on the row a later build took over.
    it('tells a build whether its row is still its own, and fails a row only for the setup host that holds it', async () => {
        const store = new PgTemplateStore(pool);
        const fp = 'f'.repeat(64);
        const at = { organizationId: 'org-r', environmentId: 'env-r', poolId: 'p', fingerprint: fp };
        await store.begin({ ...at, name: 'n', cellBase: 'v37', setupHostId: 'tpl-old' });
        expect(await store.stillBuilding(at, 'tpl-old')).toBe(true);
        await store.failStale(at, 'tpl-old', 'cell_base_changed');
        expect(await store.stillBuilding(at, 'tpl-old')).toBe(false);
        await store.begin({ ...at, name: 'n', cellBase: 'v38', setupHostId: 'tpl-new' });
        await store.fail(at, 'bake_failed', 'tpl-old');
        expect(await store.stillBuilding(at, 'tpl-new')).toBe(true);
        await store.fail(at, 'bake_failed', 'tpl-new');
        expect((await store.find('org-r', 'env-r', 'p', fp))?.state).toBe('failed');
    });

    it('does not back off from a watchdog-ended build but does from an ordinary failed one, and a building row of another cell base holds nothing', async () => {
        const store = new PgTemplateStore(pool);
        const fp = 'e'.repeat(64);
        const at = { organizationId: 'org-b', environmentId: 'env-b', poolId: 'p', fingerprint: fp };
        const recent = new Date(Date.now() - 1_800_000);
        await store.begin({ ...at, name: 'n', cellBase: 'v29', setupHostId: 'tpl-1' });
        expect(await store.holds({ ...at, cellBase: 'v29' }, recent)).toBe(true);
        expect(await store.holds({ ...at, cellBase: 'v30' }, recent)).toBe(false);
        await store.failStale(at, 'tpl-1', 'setup_host_gone');
        expect(await store.holds({ ...at, cellBase: 'v29' }, recent)).toBe(false);
        await store.begin({ ...at, name: 'n', cellBase: 'v29', setupHostId: 'tpl-2' });
        await store.fail(at, 'bake_failed');
        expect(await store.holds({ ...at, cellBase: 'v29' }, recent)).toBe(true);
    });

    // dev 2026-12-17: the cell base rebuilt under its name with a bake fix; the failure on the old revision kept every Run cold.
    it('a failure on an older revision of the same cell base backs nothing off; one on the revision now, or of unknown revision, still does', async () => {
        const store = new PgTemplateStore(pool);
        const at = { organizationId: 'org-rev', environmentId: 'env-rev', poolId: 'p', fingerprint: 'f'.repeat(64) };
        const recent = new Date(Date.now() - 1_800_000);
        await store.begin({ ...at, name: 'n', cellBase: 'kodus-cell', baseRevision: '3', setupHostId: 'tpl-1' });
        await store.fail(at, 'bake_failed:error: bake volume logs_data');
        expect(await store.holds({ ...at, cellBase: 'kodus-cell', baseRevision: '4' }, recent)).toBe(false);
        expect(await store.refreshInFlight({ ...at, cellBase: 'kodus-cell', inputKey: at.fingerprint, baseRevision: '4' }, recent)).toBe(false);
        expect(await store.holds({ ...at, cellBase: 'kodus-cell', baseRevision: '3' }, recent)).toBe(true);
        expect(await store.holds({ ...at, cellBase: 'kodus-cell' }, recent)).toBe(true);
        // The build on the new revision starts its own count of failures.
        expect(await store.begin({ ...at, name: 'n', cellBase: 'kodus-cell', baseRevision: '4', setupHostId: 'tpl-2' })).toBe(true);
        const n = await pool.query(`SELECT consecutive_failures FROM runtime.runtime_env_templates WHERE org_id = $1 AND environment_id = $2`, [at.organizationId, at.environmentId]);
        expect(Number(n.rows[0].consecutive_failures)).toBe(0);
    });

    // docs/runtime/host-providers.md §8.2.2.
    it('records the main commit a template holds when it turns ready, and reads its age and how far behind main it is', async () => {
        const store = new PgTemplateStore(pool);
        const k = { organizationId: 'org-f', environmentId: 'env-f', poolId: 'p', cellBase: '', inputKey: '1'.repeat(64) };
        const row = { organizationId: 'org-f', environmentId: 'env-f', poolId: 'p', fingerprint: k.inputKey, name: templateNameOf('org-f', 'env-f', k.inputKey), cellBase: '' };
        await store.begin(row);
        expect(await store.readyOfKey(k)).toBeNull();
        await store.promote(row, 'a'.repeat(40));
        expect(await store.readyOfKey(k)).toMatchObject({ mainSha: 'a'.repeat(40), commitsBehind: 0 });
        expect((await store.readyOfKey(k))!.ageMs).toBeGreaterThanOrEqual(0);
        expect((await store.find('org-f', 'env-f', 'p', k.inputKey))?.inputKey).toBe(k.inputKey);
    });

    it('counts each distinct main commit once, and not the commit the template holds', async () => {
        const store = new PgTemplateStore(pool);
        const k = { organizationId: 'org-g', environmentId: 'env-g', poolId: 'p', cellBase: '', inputKey: '2'.repeat(64) };
        const row = { organizationId: 'org-g', environmentId: 'env-g', poolId: 'p', fingerprint: k.inputKey, name: templateNameOf('org-g', 'env-g', k.inputKey), cellBase: '' };
        await store.begin(row);
        await store.promote(row, 'a'.repeat(40));
        await store.noteMain(k, 'a'.repeat(40));
        await store.noteMain(k, 'b'.repeat(40));
        await store.noteMain(k, 'b'.repeat(40));
        await store.noteMain(k, 'c'.repeat(40));
        expect((await store.readyOfKey(k))?.commitsBehind).toBe(2);
    });

    it('a freshness rebuild of an unchanged key is its own row: the ready one serves until it is promoted, and the key is held throughout', async () => {
        const store = new PgTemplateStore(pool);
        const resolver = new StoreTemplateResolver(store);
        const inputKey = '3'.repeat(64);
        const k = { organizationId: 'org-h', environmentId: 'env-h', poolId: 'p', cellBase: '', inputKey };
        const first = { organizationId: 'org-h', environmentId: 'env-h', poolId: 'p', fingerprint: inputKey, name: templateNameOf('org-h', 'env-h', inputKey), cellBase: '' };
        const refreshFp = '4'.repeat(64);
        const second = { ...first, fingerprint: refreshFp, name: templateNameOf('org-h', 'env-h', refreshFp), inputKey };
        await store.begin(first);
        await store.promote(first, 'a'.repeat(40));
        await store.noteMain(k, 'b'.repeat(40));
        expect(await store.begin(second)).toBe(true);
        expect(await resolver.resolve({ organizationId: 'org-h', environmentId: 'env-h', poolId: 'p' })).toBe(first.name);
        const long = new Date(Date.now() - 30 * 60_000);
        expect(await store.holds({ ...first, fingerprint: inputKey }, long)).toBe(true);
        // A rebuild under way is in flight; the ready template alone is not.
        expect(await store.refreshInFlight(k, long)).toBe(true);
        expect(await store.promote(second, 'b'.repeat(40))).toEqual([first.name]);
        expect(await resolver.resolve({ organizationId: 'org-h', environmentId: 'env-h', poolId: 'p' })).toBe(second.name);
        // Ready now, counted from the new commit; the key is still held and nothing is in flight.
        expect(await store.readyOfKey(k)).toMatchObject({ mainSha: 'b'.repeat(40), commitsBehind: 0 });
        expect(await store.holds({ ...first, fingerprint: inputKey }, long)).toBe(true);
        expect(await store.refreshInFlight(k, long)).toBe(false);
    });

    it("backs a fingerprint the provider's account refused off for hours, an ordinary failure for the given bound only", async () => {
        const store = new PgTemplateStore(pool);
        const at = { organizationId: 'org-q', environmentId: 'env-q', poolId: 'p', fingerprint: 'c'.repeat(64) };
        const other = { ...at, environmentId: 'env-q2' };
        const since30m = () => new Date(Date.now() - 30 * 60_000);
        await store.begin({ ...at, name: 'n', cellBase: 'v47' });
        await store.fail(at, 'provider_blocked:credit_required');
        await store.begin({ ...other, name: 'n2', cellBase: 'v47' });
        await store.fail(other, 'build_error:no_ready_machine');
        await pool.query(`UPDATE runtime.runtime_env_templates SET updated_at = now() - interval '1 hour' WHERE org_id = 'org-q'`);
        expect(await store.holds({ ...at, cellBase: 'v47' }, since30m())).toBe(true);
        expect(await store.holds({ ...other, cellBase: 'v47' }, since30m())).toBe(false);
        // A failure on a former cell base never blocks the first build on the new one.
        expect(await store.holds({ ...at, cellBase: 'v48' }, since30m())).toBe(false);
        await pool.query(`UPDATE runtime.runtime_env_templates SET updated_at = now() - interval '3 hours' WHERE org_id = 'org-q'`);
        expect(await store.holds({ ...at, cellBase: 'v47' }, since30m())).toBe(false);
    });

    it('backs a passing provider error (try_again) off for minutes, like a save the provider failed', async () => {
        const store = new PgTemplateStore(pool);
        const at = { organizationId: 'org-t', environmentId: 'env-t', poolId: 'p', fingerprint: 'd'.repeat(64) };
        const since30m = () => new Date(Date.now() - 30 * 60_000);
        await store.begin({ ...at, name: 'n', cellBase: 'v47' });
        await store.fail(at, 'provider_transient:try_again');
        expect(await store.holds({ ...at, cellBase: 'v47' }, since30m())).toBe(true);
        await pool.query(`UPDATE runtime.runtime_env_templates SET updated_at = now() - interval '3 minutes' WHERE org_id = 'org-t'`);
        expect(await store.holds({ ...at, cellBase: 'v47' }, since30m())).toBe(false);
    });

    it('retires the templates an environment left on the pools of another size, and only once its own pool holds a newer one', async () => {
        const store = new PgTemplateStore(pool);
        const base = { organizationId: 'org-s', environmentId: 'env-s', cellBase: 'v1' };
        const old = { ...base, poolId: 'large', fingerprint: 'a2'.repeat(32), name: 'snap-s-large' };
        const own = { ...base, poolId: 'medium', fingerprint: 'b2'.repeat(32), name: 'snap-s-medium' };
        const other = { ...old, environmentId: 'env-other', name: 'snap-s-other' };
        for (const t of [other, old]) {
            await store.begin(t);
            await store.promote(t);
        }
        expect(await store.retireOtherPools('org-s', 'env-s', ['medium'])).toBe(0);
        await store.begin(own);
        await store.promote(own);
        expect(await store.retireOtherPools('org-s', 'env-s', ['medium'])).toBe(1);
        expect(await store.retireOtherPools('org-s', 'env-s', ['medium'])).toBe(0);
        expect(await store.readyName('org-s', 'env-s', 'large', 'v1')).toBeNull();
        expect(await store.readyName('org-s', 'env-s', 'medium', 'v1')).toBe('snap-s-medium');
        expect(await store.readyName('org-s', 'env-other', 'large', 'v1')).toBe('snap-s-other');
    });

    it('keeps the name a promotion or a failed build took over from another cell base until its snapshot is deleted', async () => {
        const store = new PgTemplateStore(pool);
        const due = async () => (await store.strandedSnapshots(100)).filter((n) => n.startsWith('snap-t-'));
        for (const [environmentId, end] of [['env-t1', 'promote'], ['env-t2', 'fail']] as const) {
            const first = { organizationId: 'org-t', environmentId, poolId: 'p', cellBase: 'v1', fingerprint: 'c2'.repeat(32), name: `snap-t-${environmentId}-v1` };
            await store.begin(first);
            await store.promote(first);
            const second = { ...first, cellBase: 'v2', name: `snap-t-${environmentId}-v2` };
            await store.begin(second);
            if (end === 'promote') await store.promote(second);
            else await store.fail(second, 'save_failed');
            expect(await due()).toEqual([]);
            await pool.query(`UPDATE runtime.runtime_snapshot_removals SET remove_after = now() - interval '1 minute' WHERE snapshot_name LIKE 'snap-t-%'`);
            await pool.query(`UPDATE runtime.runtime_env_templates SET updated_at = now() - interval '2 hours' WHERE org_id = 'org-t'`);
            expect((await due()).sort()).toEqual(end === 'promote' ? [first.name] : [first.name, second.name]);
            for (const n of await due()) await store.markSnapshotGone(n);
            expect(await due()).toEqual([]);
        }
    });

    it("names the snapshots no template serves an hour after they stopped serving, never one a live row of another pool names, and counts what the templates hold", async () => {
        const store = new PgTemplateStore(pool);
        const base = { organizationId: 'org-g', environmentId: 'env-g', poolId: 'p', cellBase: 'v47' };
        const a = { ...base, fingerprint: 'a1'.repeat(32), name: 'snap-g-a' };
        const b = { ...base, fingerprint: 'b1'.repeat(32), name: 'snap-g-b' };
        const failed = { ...base, fingerprint: 'f1'.repeat(32), name: 'snap-g-f' };
        const shared = { ...base, poolId: 'p2', fingerprint: 'a1'.repeat(32), name: 'snap-g-a' };
        await store.begin(a);
        await store.promote(a);
        await store.begin(b);
        await store.promote(b);
        await store.begin(failed);
        await store.fail(failed, 'save_failed');
        const mine = async () => (await store.strandedSnapshots(100)).filter((n) => n.startsWith('snap-g-')).sort();
        expect(await mine()).toEqual([]);
        await pool.query(`UPDATE runtime.runtime_env_templates SET updated_at = now() - interval '2 hours' WHERE org_id = 'org-g'`);
        expect(await mine()).toEqual(['snap-g-a', 'snap-g-f']);
        const before = await store.savedSnapshots();
        await store.markSnapshotGone('snap-g-f');
        expect(await mine()).toEqual(['snap-g-a']);
        expect(await store.savedSnapshots()).toBe(before - 1);
        // Another pool serves the same name now: it is never deleted under it.
        await store.begin(shared);
        await store.promote(shared);
        expect(await mine()).toEqual([]);
        expect(await store.nameInUse('snap-g-a')).toBe(true);
        expect(await store.nameInUse('snap-g-f')).toBe(false);
        // A row taken over by a new build is not gone any more.
        await store.begin(failed);
        expect((await pool.query(`SELECT snapshot_gone_at FROM runtime.runtime_env_templates WHERE snapshot_name = 'snap-g-f'`)).rows[0].snapshot_gone_at).toBeNull();
    });

    it("names a purged organization's snapshots once due, counts them as held, and ends each when it is gone (a second removal when a build was in flight)", async () => {
        const store = new PgTemplateStore(pool);
        const mine = async () => (await store.strandedSnapshots(100)).filter((n) => n.startsWith('snap-u-')).sort();
        const queued = async () => (await pool.query(`SELECT snapshot_name, again_at IS NOT NULL AS again, remove_after > now() AS later FROM runtime.runtime_snapshot_removals WHERE snapshot_name LIKE 'snap-u-%' ORDER BY 1`)).rows;
        const before = await store.savedSnapshots();
        await pool.query(
            `INSERT INTO runtime.runtime_snapshot_removals (snapshot_name, remove_after, again_at) VALUES
               ('snap-u-now', now(), NULL), ('snap-u-later', now() + interval '1 hour', NULL), ('snap-u-twice', now(), now() + interval '3 hours'), ('snap-u-served', now(), NULL)`,
        );
        // A template that serves the same name again (the organization came back) is never cut under it.
        const served = { organizationId: 'org-u', environmentId: 'env-u', poolId: 'p', cellBase: 'v47', fingerprint: 'e1'.repeat(32), name: 'snap-u-served' };
        await store.begin(served);
        await store.promote(served);
        expect(await mine()).toEqual(['snap-u-now', 'snap-u-twice']);
        expect(await store.savedSnapshots()).toBe(before + 4);
        // The purged names come before the rest when the pass takes only a few.
        expect((await store.strandedSnapshots(2)).sort()).toEqual(['snap-u-now', 'snap-u-twice']);

        await store.markSnapshotGone('snap-u-now');
        await store.markSnapshotGone('snap-u-twice');
        expect(await mine()).toEqual([]);
        expect(await queued()).toEqual([
            { snapshot_name: 'snap-u-later', again: false, later: true },
            { snapshot_name: 'snap-u-served', again: false, later: false },
            { snapshot_name: 'snap-u-twice', again: false, later: true },
        ]);
        await pool.query(`UPDATE runtime.runtime_snapshot_removals SET remove_after = now() WHERE snapshot_name = 'snap-u-twice'`);
        expect(await mine()).toEqual(['snap-u-twice']);
        await store.markSnapshotGone('snap-u-twice');
        expect((await queued()).map((r) => r.snapshot_name)).toEqual(['snap-u-later', 'snap-u-served']);
        await pool.query(`DELETE FROM runtime.runtime_snapshot_removals WHERE snapshot_name LIKE 'snap-u-%'`);
    });

    it('a failed freshness rebuild backs off, a watchdog-ended one does not, and the ready template keeps serving', async () => {
        const store = new PgTemplateStore(pool);
        const inputKey = '5'.repeat(64);
        const k = { organizationId: 'org-i', environmentId: 'env-i', poolId: 'p', cellBase: '', inputKey };
        const first = { organizationId: 'org-i', environmentId: 'env-i', poolId: 'p', fingerprint: inputKey, name: templateNameOf('org-i', 'env-i', inputKey), cellBase: '' };
        const refreshed = { ...first, fingerprint: '6'.repeat(64), name: templateNameOf('org-i', 'env-i', '6'.repeat(64)), inputKey };
        await store.begin(first);
        await store.promote(first, 'a'.repeat(40));
        await store.begin({ ...refreshed, setupHostId: 'tpl-1' });
        await store.fail(refreshed, 'bake_failed: cell never registered');
        expect(await store.refreshInFlight(k, new Date(Date.now() - 30 * 60_000))).toBe(true);
        expect(await store.refreshInFlight(k, new Date(Date.now() + 60_000))).toBe(false);
        await store.begin({ ...refreshed, setupHostId: 'tpl-2' });
        await store.failStale(refreshed, 'tpl-2', 'setup_host_gone');
        expect(await store.refreshInFlight(k, new Date(Date.now() - 30 * 60_000))).toBe(false);
        // A save the provider failed backs off its own two minutes, whatever the caller's failedAfter (47d4c3a29b).
        await store.begin({ ...refreshed, setupHostId: 'tpl-3' });
        await store.fail(refreshed, 'save_failed');
        expect((await pool.query(`SELECT failure FROM runtime.runtime_env_templates WHERE snapshot_name = $1`, [refreshed.name])).rows[0].failure).toBe('save_failed');
        expect(await store.refreshInFlight(k, new Date(Date.now() + 60_000))).toBe(true);
        expect(await store.readyName('org-i', 'env-i', 'p', '')).toBe(first.name);
    });

    it("a row from before migration 64 has no input key: it is its fingerprint's key, with no main commit", async () => {
        const store = new PgTemplateStore(pool);
        const fp = '7'.repeat(64);
        await pool.query(
            `INSERT INTO runtime.runtime_env_templates (org_id, environment_id, pool_id, fingerprint, snapshot_name, state, ready_at, cell_base) VALUES ('org-j', 'env-j', 'p', $1, 'old-name', 'ready', now(), '')`,
            [fp],
        );
        expect(await store.readyOfKey({ organizationId: 'org-j', environmentId: 'env-j', poolId: 'p', cellBase: '', inputKey: fp })).toMatchObject({ mainSha: null, commitsBehind: 0 });
        expect(await store.holds({ organizationId: 'org-j', environmentId: 'env-j', poolId: 'p', fingerprint: fp, cellBase: '' }, new Date())).toBe(true);
    });

    it("the product reads the environment's newest ready template: its main commit, when it turned ready and how far behind main it is", async () => {
        const store = new PgTemplateStore(pool);
        const reader = new PgTemplateReader(pool);
        const k = { organizationId: 'org-v', environmentId: 'env-v', poolId: 'p', cellBase: '', inputKey: '8'.repeat(64) };
        expect(await reader.readyFor('org-v', 'env-v')).toBeNull();
        const row = { organizationId: 'org-v', environmentId: 'env-v', poolId: 'p', fingerprint: k.inputKey, name: templateNameOf('org-v', 'env-v', k.inputKey), cellBase: '' };
        await store.begin(row);
        expect(await reader.readyFor('org-v', 'env-v')).toBeNull();
        await store.promote(row, 'a'.repeat(40));
        await store.noteMain(k, 'b'.repeat(40));
        await store.noteMain(k, 'c'.repeat(40));
        expect(await reader.readyFor('org-v', 'env-v')).toEqual({ mainSha: 'a'.repeat(40), builtAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT/), commitsBehind: 2 });
        expect(await reader.readyFor('org-other', 'env-v')).toBeNull();
    });
    it("an admin's retry releases the stopped template of that org's environment only; the reader names the stop until then", async () => {
        const store = new PgTemplateStore(pool);
        const reader = new PgTemplateReader({ query: (sql: string, params?: unknown[]) => pool.query(sql, params as any[]) } as any);
        const commands = new PgCommandStore(pool);
        const fp = 'd'.repeat(64);
        const rowOf = (org: string) => ({ organizationId: org, environmentId: 'env-r', poolId: 'p', fingerprint: fp, name: templateNameOf(org, 'env-r', fp), cellBase: '' });
        for (const org of ['org-r', 'org-r2']) {
            for (let i = 0; i < 3; i++) {
                await store.begin(rowOf(org));
                await store.fail(rowOf(org), 'bake_failed: cell never registered');
            }
        }
        expect(await reader.stoppedFor('org-r', 'env-r')).toEqual({ failures: 3, reason: 'bake_failed: cell never registered', stoppedAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT/) });
        expect(await commands.releaseStoppedTemplates({ organizationId: 'org-r', environmentId: 'env-other' })).toBe(0);
        expect(await commands.releaseStoppedTemplates({ organizationId: 'org-r', environmentId: 'env-r' })).toBe(1);
        expect(await reader.stoppedFor('org-r', 'env-r')).toBeNull();
        expect(await reader.stoppedFor('org-r2', 'env-r')).not.toBeNull();
    });
});
