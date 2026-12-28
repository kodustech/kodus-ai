import { Pool } from 'pg';

import { ensureRuntimeSchema } from '../shared/persistence/runtime-schema';
import { isolatedDatabase } from '../testing/isolated-database';
import { PgFleetStore } from './fleet-store';
import { PgTemplateStore } from './template/template-store';

// Opt-in: RUNTIME_IT_DATABASE_URL. The two reads the per-run workflow and the rebuild pass make about an environment setup's host
// (docs/runtime/host-providers.md section 8.2.4): whether a template build holds the host, and whether the host is still up.
const runtimeDb = isolatedDatabase(process.env.RUNTIME_IT_DATABASE_URL ?? '', 'fleet_template_hold');
const skip = !runtimeDb.url || process.env.SKIP_INTEGRATION === 'true';
const SETUP_KEY = 'setup:org-a/0123456789abcdef0123456789abcdef';

(skip ? describe.skip : describe)('the host an environment setup ran on (real Postgres)', () => {
    let pool: Pool;
    let store: PgFleetStore;
    let templates: PgTemplateStore;

    beforeAll(async () => {
        await runtimeDb.create();
        pool = new Pool({ connectionString: runtimeDb.url, max: 4 });
        await ensureRuntimeSchema(pool);
        store = new PgFleetStore(pool);
        templates = new PgTemplateStore(pool);
    }, 60_000);

    afterAll(async () => {
        await pool?.end();
        await runtimeDb.drop();
    });

    it('a template build holds the host from its row being begun until the row ends, whatever the end', async () => {
        const row = { organizationId: 'org-a', environmentId: 'env-1', poolId: 'p', fingerprint: 'f'.repeat(64), name: 'kodus-env-x', cellBase: 'base' };
        expect(await store.templateBuildOnHost('ph-1')).toBe(false);
        expect(await templates.begin({ ...row, setupHostId: 'ph-1' })).toBe(true);
        expect(await store.templateBuildOnHost('ph-1')).toBe(true);
        // Another host is not held by it.
        expect(await store.templateBuildOnHost('ph-2')).toBe(false);
        await templates.fail(row, 'bake_failed', 'ph-1');
        expect(await store.templateBuildOnHost('ph-1')).toBe(false);
    });

    it('a host is up for its bound key while it is requested, provisioning, bootstrapping or ready, and not once it is ending', async () => {
        expect(await store.hostLiveForBoundKey(SETUP_KEY)).toBe(false);
        // A host belongs to a pool the fleet applied (runtime_hosts.pool_id references runtime_host_pools).
        await pool.query(`INSERT INTO runtime.runtime_host_pools (pool_id, scope, provider, lifecycle) VALUES ('p', 'kodus', 'agent37', 'perRun') ON CONFLICT DO NOTHING`);
        await store.insertHost({ hostId: 'ph-1', poolId: 'p', provider: 'agent37', boundKey: SETUP_KEY, organizationId: 'org-a' });
        expect(await store.hostLiveForBoundKey(SETUP_KEY)).toBe(true);
        expect(await store.hostLiveForBoundKey(SETUP_KEY, 'agent37')).toBe(true);
        expect(await store.hostLiveForBoundKey(SETUP_KEY, 'aws')).toBe(false);
        await store.moveHost('ph-1', 'ready', 'registered');
        expect(await store.hostLiveForBoundKey(SETUP_KEY)).toBe(true);
        expect(await store.hostLiveForBoundKey('setup:org-a/ffffffffffffffffffffffffffffffff')).toBe(false);
        await store.moveHost('ph-1', 'terminating', 'served');
        expect(await store.hostLiveForBoundKey(SETUP_KEY)).toBe(false);
    });
});
