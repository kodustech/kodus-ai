import { Pool } from 'pg';

import { ensureRuntimeSchema } from '../shared/persistence/runtime-schema';
import { isolatedDatabase } from '../testing/isolated-database';
import { PgFleetStore } from './fleet-store';

// Opt-in: RUNTIME_IT_DATABASE_URL. What the fleet reads to decide whether a host's cell logs are written to its log before the
// host is destroyed (docs/runtime/host-providers.md section 7.0).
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

    // dev 2026-12-07: browser rounds whose step came back with no probe result (transport_lost) left the Run partly tested, and its
    // host was destroyed with no log, its claims all released cleanly. A lost round always lands the probe inconclusive (gate rule 5).
    it('names a host whose Run ended with an inconclusive probe; a Run whose probes all concluded, or that has none, does not', async () => {
        const run = (runId: string, state: string, probes: unknown) =>
            pool.query(`INSERT INTO runtime.runtime_runs (run_id, organization_id, state, updated_at, report) VALUES ($1, 'org-a', $2, now(), $3::jsonb)`, [runId, state, JSON.stringify({ probes })]);
        const onRun = (claimId: string, runId: string) => pool.query(`UPDATE runtime.runtime_claims SET run_id = $2 WHERE claim_id = $1`, [claimId, runId]);
        const probe = (verdict: string) => ({ probeId: `p-${verdict}`, entryPoint: 'GET /', verdict, reason: 'r' });

        await claim('h-lost', 'k-lost-base', 'released');
        await claim('h-lost', 'k-lost-pr', 'released');
        await run('run-lost', 'partly_tested', [probe('not_reproduced'), probe('inconclusive')]);
        await onRun('k-lost-base', 'run-lost');
        await onRun('k-lost-pr', 'run-lost');
        await claim('h-concluded', 'k-concluded', 'released');
        await run('run-concluded', 'no_regressions', [probe('not_reproduced'), probe('finding')]);
        await onRun('k-concluded', 'run-concluded');
        await claim('h-no-probes', 'k-no-probes', 'released');
        await run('run-no-probes', 'partly_tested', {});
        await onRun('k-no-probes', 'run-no-probes');

        expect(await store.hostTrouble('h-lost')).toEqual({ claimIds: ['k-lost-base', 'k-lost-pr'], reasons: ['run_probe_inconclusive'] });
        expect((await store.hostTrouble('h-concluded')).reasons).toEqual([]);
        expect((await store.hostTrouble('h-no-probes')).reasons).toEqual([]);
    });
});
