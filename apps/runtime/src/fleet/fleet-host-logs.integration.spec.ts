import { Pool } from 'pg';

import { applyRetention, ensureRuntimeSchema } from '../shared/persistence/runtime-schema';
import { isolatedDatabase } from '../testing/isolated-database';
import { PgFleetStore } from './fleet-store';

// Opt-in: RUNTIME_IT_DATABASE_URL. What the fleet reads to decide whether a host's cell logs are kept before its destroy, and
// where they are kept (docs/runtime/host-providers.md section 7.0).
const runtimeDb = isolatedDatabase(process.env.RUNTIME_IT_DATABASE_URL ?? '', 'fleet_host_logs');
const skip = !runtimeDb.url || process.env.SKIP_INTEGRATION === 'true';

(skip ? describe.skip : describe)('the logs of a host that had trouble (real Postgres)', () => {
    let pool: Pool;
    let store: PgFleetStore;

    beforeAll(async () => {
        await runtimeDb.create();
        pool = new Pool({ connectionString: runtimeDb.url, max: 4 });
        await ensureRuntimeSchema(pool);
        store = new PgFleetStore(pool);
    }, 60_000);

    afterAll(async () => {
        await pool?.end();
        await runtimeDb.drop();
    });

    const claim = async (hostId: string, claimId: string, state: string) => {
        await pool.query(`INSERT INTO runtime.runtime_cells (cell_id, owner, topology, host_id) VALUES ($1, 'kodus', 'single', $2) ON CONFLICT DO NOTHING`, [`cell-${hostId}`, hostId]);
        await pool.query(
            `INSERT INTO runtime.runtime_claims (claim_id, cell_id, org_id, side, state, lease_expires_at, hard_expires_at) VALUES ($1, $2, 'org-a', 'pr', $3, now(), now() + interval '60 minutes')`,
            [claimId, `cell-${hostId}`, state],
        );
    };
    const blocker = (claimId: string, kind: string) =>
        pool.query(`INSERT INTO runtime.runtime_claim_blockers (claim_id, org_id, cell_id, side, kind, signature, message, at) VALUES ($1, 'org-a', 'c', 'pr', $2, 'sig', 'm', now())`, [claimId, kind]);

    it('names why a host had trouble: a blocked or failed claim, a workload_state blocker, a failed PR image; a clean host has none', async () => {
        await claim('h-clean', 'k-clean-1', 'released');
        await claim('h-clean', 'k-clean-2', 'terminated');
        await claim('h-blocked', 'k-blocked', 'blocked');
        await claim('h-failed', 'k-failed', 'failed');
        await claim('h-wl', 'k-wl', 'released');
        await blocker('k-wl', 'workload_state');
        await claim('h-other-blocker', 'k-ob', 'released');
        await blocker('k-ob', 'security_violation');
        await claim('h-img', 'k-img', 'released');
        await pool.query(`INSERT INTO runtime.runtime_pr_images (org_id, environment_id, pr_sha, state, builder_claim, expires_at) VALUES ('org-a', 'env', 'sha-f', 'failed', 'k-img', now() + interval '1 day')`);
        await claim('h-img-ready', 'k-img-ok', 'released');
        await pool.query(`INSERT INTO runtime.runtime_pr_images (org_id, environment_id, pr_sha, state, builder_claim, expires_at) VALUES ('org-a', 'env', 'sha-r', 'ready', 'k-img-ok', now() + interval '1 day')`);

        expect(await store.hostTrouble('h-clean')).toEqual({ claimIds: ['k-clean-1', 'k-clean-2'], reasons: [] });
        expect(await store.hostTrouble('h-blocked')).toEqual({ claimIds: ['k-blocked'], reasons: ['claim_blocked'] });
        expect(await store.hostTrouble('h-failed')).toEqual({ claimIds: ['k-failed'], reasons: ['claim_failed'] });
        expect(await store.hostTrouble('h-wl')).toEqual({ claimIds: ['k-wl'], reasons: ['workload_state_blocker'] });
        expect((await store.hostTrouble('h-other-blocker')).reasons).toEqual([]);
        expect((await store.hostTrouble('h-img')).reasons).toEqual(['pr_image_failed']);
        expect((await store.hostTrouble('h-img-ready')).reasons).toEqual([]);
        expect(await store.hostTrouble('h-unknown')).toEqual({ claimIds: [], reasons: [] });
    });

    it('keeps a host logs row once, and sweeps it after 14 days', async () => {
        const row = { hostId: 'h-logs', providerId: 'bx_12345678', organizationId: 'org-a', boundKey: 'run:org-a/r-1', claimIds: ['k-1'], reasons: ['claim_blocked'], journal: 'first\n', dmesg: 'oom\n', truncated: false, error: null };
        await store.saveHostLogs(row);
        await store.saveHostLogs({ ...row, journal: 'replayed\n' });
        const r = await pool.query(`SELECT journal, dmesg, claim_ids, reasons FROM runtime.runtime_host_logs WHERE host_id = 'h-logs'`);
        expect(r.rows).toEqual([{ journal: 'first\n', dmesg: 'oom\n', claim_ids: ['k-1'], reasons: ['claim_blocked'] }]);

        await store.saveHostLogs({ ...row, hostId: 'h-old' });
        await pool.query(`UPDATE runtime.runtime_host_logs SET captured_at = now() - interval '15 days' WHERE host_id = 'h-old'`);
        await applyRetention(pool);
        const left = (await pool.query(`SELECT host_id FROM runtime.runtime_host_logs ORDER BY host_id`)).rows.map((x) => x.host_id);
        expect(left).toEqual(['h-logs']);
    });
});
