import { Pool } from 'pg';

import { FleetTokenLedger } from '@libs/runtime/contracts/fleet-token';

import { ensureRuntimeSchema } from '../../shared/persistence/runtime-schema';
import { isolatedDatabase } from '../../testing/isolated-database';
import { PgHubStore } from '../hub-store';
import { FleetEnrollment } from './fleet-enrollment';
import { PgFleetTokenStore } from './pg-fleet-token.store';

// Opt-in: RUNTIME_IT_DATABASE_URL. docs/runtime/host-providers.md §8.1, F-02.
const database = isolatedDatabase(process.env.RUNTIME_IT_DATABASE_URL ?? '', 'fleet_enrollment');
const url = database.url;
const skip = !url || process.env.SKIP_INTEGRATION === 'true';

(skip ? describe.skip : describe)('fleet enrollment (real Postgres)', () => {
    let pool: Pool;
    let store: PgHubStore;
    let fleet: FleetEnrollment;

    beforeAll(async () => {
        await database.create();
        pool = new Pool({ connectionString: url, max: 4 });
        await ensureRuntimeSchema(pool);
        await pool.query(`INSERT INTO runtime.runtime_host_pools (pool_id, scope, provider, lifecycle) VALUES ('agent37-eu-perrun', 'kodus', 'agent37', 'perRun')`);
        store = new PgHubStore(pool);
        fleet = new FleetEnrollment(store, new FleetTokenLedger(new PgFleetTokenStore(pool)), () => undefined);
    });

    afterAll(async () => {
        await pool?.end();
        await database.drop();
    });

    const register = (token: string, cellId: string) =>
        store.redeemFleetAndRegister(token, () => ({ cellId, organizationId: null, owner: 'kodus', topology: 'fleet', status: 'disconnected', certificateSerial: 'ab', certificateExpiresAt: new Date(Date.now() + 3_600_000).toISOString() }));
    const mint = async (hostId: string) => {
        const r = await fleet.mint({ hostId, poolId: 'agent37-eu-perrun', boundKey: 'run:org-a/r-1', ttlSeconds: 600, issuedBy: 'runtime-fleet' });
        if (r.ok === false) throw new Error(r.reason);
        return r.token;
    };

    it("registers one Kodus cell of the token's pool and host, bound to its Run, and the session takes the binding at hello", async () => {
        const token = await mint('host-1');
        expect(await register(token, 'cell-f1')).toEqual({ ok: true, poolId: 'agent37-eu-perrun', hostId: 'host-1', boundKey: 'run:org-a/r-1' });
        expect(await register(token, 'cell-f1b')).toEqual({ ok: false, reason: 'unknown_or_used' });
        const cell = (await pool.query(`SELECT owner, organization_id, topology, pool_id, host_id, bound_key FROM runtime.runtime_cells WHERE cell_id = 'cell-f1'`)).rows[0];
        expect(cell).toEqual({ owner: 'kodus', organization_id: null, topology: 'fleet', pool_id: 'agent37-eu-perrun', host_id: 'host-1', bound_key: 'run:org-a/r-1' });
        await store.upsertSession({ cellId: 'cell-f1', replicaId: 'r', replicaUrl: 'http://r', owner: 'kodus', driver: 'microvm' });
        expect((await pool.query(`SELECT pool_id, bound_key FROM runtime.runtime_cell_sessions WHERE cell_id = 'cell-f1'`)).rows[0]).toEqual({ pool_id: 'agent37-eu-perrun', bound_key: 'run:org-a/r-1' });
        // The host registered: it gets no second token.
        expect(await fleet.mint({ hostId: 'host-1', poolId: 'agent37-eu-perrun', boundKey: null, ttlSeconds: 600, issuedBy: 'runtime-fleet' })).toEqual({ ok: false, reason: 'already_registered' });
    });

    it('a mint retried before the host was made replaces the unused token: the first one registers nothing', async () => {
        const first = await mint('host-2');
        const second = await mint('host-2');
        expect(await register(first, 'cell-f2a')).toEqual({ ok: false, reason: 'unknown_or_used' });
        expect((await register(second, 'cell-f2')).ok).toBe(true);
    });

    it("retiring a host cordons and revokes its cell and ends the cell's live claims", async () => {
        await pool.query(
            `INSERT INTO runtime.runtime_claims (claim_id, cell_id, org_id, side, state, lease_expires_at, hard_expires_at) VALUES ('c-live', 'cell-f2', 'org-a', 'base', 'bound', now() + interval '1 minute', now() + interval '1 hour')`,
        );
        expect(await fleet.retire('host-2', 'runtime-fleet')).toBe('cell-f2');
        const cell = (await pool.query(`SELECT status, cordoned_at IS NOT NULL AS cordoned FROM runtime.runtime_cells WHERE cell_id = 'cell-f2'`)).rows[0];
        expect(cell).toEqual({ status: 'revoked', cordoned: true });
        expect((await pool.query(`SELECT state FROM runtime.runtime_claims WHERE claim_id = 'c-live'`)).rows[0].state).toBe('terminated');
        expect(await fleet.retire('host-2', 'runtime-fleet')).toBe('cell-f2');
        expect(await fleet.retire('host-none', 'runtime-fleet')).toBeNull();
    });
    it('rebinds a connected warm cell and its session to one Run of the same organization, once, and no other', async () => {
        const warm = 'warm:org-a/env-1/0123456789ab';
        const minted = await fleet.mint({ hostId: 'host-w', poolId: 'agent37-eu-perrun', boundKey: warm, ttlSeconds: 600, issuedBy: 'runtime-fleet' });
        if (minted.ok === false) throw new Error(minted.reason);
        await register(minted.token, 'cell-w');
        await store.upsertSession({ cellId: 'cell-w', replicaId: 'r', replicaUrl: 'http://r', owner: 'kodus', driver: 'microvm' });
        expect(await fleet.bind('host-w', warm, 'run:org-b/r-1', 'runtime-fleet')).toEqual({ ok: false, reason: 'not_allowed' });
        // Only a Run that asked for a host of this environment takes it.
        expect(await fleet.bind('host-w', warm, 'run:org-a/r-1', 'runtime-fleet')).toEqual({ ok: false, reason: 'not_warm' });
        await pool.query(
            `INSERT INTO runtime.runtime_pool_demand (pool_id, bound_key, organization_id, environment_id, expires_at) VALUES ('agent37-eu-perrun', 'run:org-a/r-1', 'org-a', 'env-1', now() + interval '1 minute')`,
        );
        // Not one whose demand ended, failed or already has a host.
        for (const [over, back] of [
            [`expires_at = now()`, `expires_at = now() + interval '1 minute'`],
            [`failed_at = now()`, `failed_at = NULL`],
            [`host_id = 'host-other'`, `host_id = NULL`],
        ]) {
            await pool.query(`UPDATE runtime.runtime_pool_demand SET ${over} WHERE bound_key = 'run:org-a/r-1'`);
            expect(await fleet.bind('host-w', warm, 'run:org-a/r-1', 'runtime-fleet')).toEqual({ ok: false, reason: 'not_warm' });
            await pool.query(`UPDATE runtime.runtime_pool_demand SET ${back} WHERE bound_key = 'run:org-a/r-1'`);
        }
        expect(await fleet.bind('host-w', warm, 'run:org-a/r-1', 'runtime-fleet')).toEqual({ ok: true, cellId: 'cell-w' });
        expect((await pool.query(`SELECT bound_key FROM runtime.runtime_cell_sessions WHERE cell_id = 'cell-w'`)).rows[0].bound_key).toBe('run:org-a/r-1');
        expect(await fleet.bind('host-w', warm, 'run:org-a/r-2', 'runtime-fleet')).toEqual({ ok: false, reason: 'not_warm' });
    });
});
