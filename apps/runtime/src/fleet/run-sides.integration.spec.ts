import { Pool } from 'pg';

import { FakeHostProvider } from '@libs/runtime/fleet/fake-provider';
import { parseHostPool } from '@libs/runtime/fleet/pool';
import { boundKeyOfRunSide, candidatePools } from '@libs/runtime/placement/candidate-pools';

import { recordPoolDemand } from '../shared/persistence/cell-directory';
import { poolViewOf } from '../shared/persistence/host-pools';
import { ensureRuntimeSchema } from '../shared/persistence/runtime-schema';
import { isolatedDatabase } from '../testing/isolated-database';
import { PgFleetStore } from './fleet-store';
import { reconcileOnce } from './reconcile';

// Opt-in: RUNTIME_IT_DATABASE_URL. A Run whose pair does not fit one host: placement gives each side its own key, the
// directory records one demand row per side, and the fleet starts one host per side (docs/runtime/host-providers.md §6.2).
const runtimeDb = isolatedDatabase(process.env.RUNTIME_IT_DATABASE_URL ?? '', 'fleet_run_sides');
const skip = !runtimeDb.url || process.env.SKIP_INTEGRATION === 'true';

const POOL = parseHostPool({
    kind: 'HostPool',
    name: 'fake-perrun',
    scope: 'kodus',
    provider: 'fake',
    lifecycle: 'perRun',
    hostClass: { kind: 'HostClass', name: 'fake', provider: 'fake' },
    perRun: { registrationTimeoutSeconds: 60, maxRunMinutes: 30 },
});

(skip ? describe.skip : describe)('a Run whose sides do not fit one host (real Postgres)', () => {
    let pool: Pool;
    let store: PgFleetStore;
    const provider = new FakeHostProvider({ installation: 'it', startState: 'running' });

    beforeAll(async () => {
        await runtimeDb.create();
        pool = new Pool({ connectionString: runtimeDb.url, max: 4 });
        await ensureRuntimeSchema(pool);
        await pool.query(`INSERT INTO runtime.runtime_host_pools (pool_id, scope, provider, lifecycle, spec) VALUES ('fake-perrun', 'kodus', 'fake', 'perRun', $1)`, [JSON.stringify(POOL)]);
        store = new PgFleetStore(pool);
    }, 60_000);

    afterAll(async () => {
        await pool?.end();
        await runtimeDb.drop();
    });

    // Behavior: one reconcile pass records the host class the provider reports, and placement gives each side its own key.
    it('the fleet writes the pool host class and placement gives each side of an 8192 MB pair its own key', async () => {
        const started: string[] = [];
        await reconcileOnce({ store, start: async (i) => void started.push(i.boundKey), providerFor: (k) => (k === 'fake' ? provider : undefined), installation: 'it', now: Date.now, log: () => undefined });
        const row = (await pool.query(`SELECT * FROM runtime.runtime_host_pools WHERE pool_id='fake-perrun'`)).rows[0];
        expect(row.status.hostClass).toEqual({ memoryMb: 16_384, cpus: 8 });
        const view = poolViewOf(row);
        const ask = { organizationId: 'org-a', consumer: 'runtime', runId: 'run-1', size: { memoryMb: 8192, cpus: 4 } };
        expect(candidatePools([view], { ...ask, side: 'base' })?.boundKey).toBe('run:org-a/run-1/base');
        expect(candidatePools([view], { ...ask, side: 'pr' })?.boundKey).toBe('run:org-a/run-1/pr');
    });

    // Behavior: demand for both sides makes the fleet start two hosts, each bound to its side's key, and the rows carry the Run.
    it('demand for each side starts one host per side, each bound to its own key', async () => {
        for (const side of ['base', 'pr'] as const) {
            const boundKey = boundKeyOfRunSide('org-a', 'run-2', side);
            await recordPoolDemand(pool, { poolId: 'fake-perrun', boundKey, organizationId: 'org-a', runId: 'run-2', sizeMb: 8192 });
        }
        // What wakes the fleet: a demand with no host shows, and stops showing once a pass gave it one.
        const newest = (await pool.query(`SELECT max(since)::text AS at FROM runtime.runtime_pool_demand WHERE run_id = 'run-2'`)).rows[0].at;
        expect(await store.newestOpenDemand()).toBe(newest);
        const started: Array<{ hostId: string; boundKey: string }> = [];
        await reconcileOnce({ store, start: async (i) => void started.push({ hostId: i.hostId, boundKey: i.boundKey }), providerFor: (k) => (k === 'fake' ? provider : undefined), installation: 'it', now: Date.now, log: () => undefined });
        expect(started.map((s) => s.boundKey).sort()).toEqual(['run:org-a/run-2/base', 'run:org-a/run-2/pr']);
        expect(new Set(started.map((s) => s.hostId)).size).toBe(2);
        expect(await store.newestOpenDemand()).toBeNull();
    });

    // Behavior: when the Run ends, the demand of both sides lapses, so neither host is asked for again.
    it('both sides demand rows lapse together when their expiry passes', async () => {
        await pool.query(`UPDATE runtime.runtime_pool_demand SET expires_at = now() - interval '1 second' WHERE run_id='run-2'`);
        const open = await store.openDemand('fake-perrun');
        expect(open.filter((d) => d.runId === 'run-2')).toEqual([]);
    });

    // Behavior: each side's host keeps the cell base its machine was made from, which later moves never clear: the worker
    // compares it across the Run's sides (a pool apply between the two hosts puts them on different cells).
    it("records each side's host's cell base with its creation and keeps it through its later moves", async () => {
        for (const [hostId, base] of [['h-cb-base', 'kodus-cell-a37-aaaaaaaaaaaa-i111111111'], ['h-cb-pr', 'kodus-cell-a37-bbbbbbbbbbbb-i111111111']] as const) {
            await store.insertHost({ hostId, poolId: 'fake-perrun', provider: 'fake', boundKey: `run:org-a/run-3/${hostId}`, organizationId: 'org-a' });
            await store.moveHost(hostId, 'provisioning', 'created', { providerId: `p-${hostId}`, cellBase: base });
            await store.moveHost(hostId, 'ready', 'registered');
        }
        await store.insertHost({ hostId: 'h-cb-none', poolId: 'fake-perrun', provider: 'fake', boundKey: 'run:org-a/run-3/none', organizationId: 'org-a' });
        await store.moveHost('h-cb-none', 'provisioning', 'created', { providerId: 'p-h-cb-none' });
        expect((await store.host('h-cb-base'))?.cellBase).toBe('kodus-cell-a37-aaaaaaaaaaaa-i111111111');
        expect((await store.host('h-cb-pr'))?.cellBase).toBe('kodus-cell-a37-bbbbbbbbbbbb-i111111111');
        expect((await store.host('h-cb-none'))?.cellBase).toBeNull();
    });
});
