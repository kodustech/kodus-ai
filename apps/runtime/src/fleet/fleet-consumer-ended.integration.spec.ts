import { Pool } from 'pg';

import { ensureRuntimeSchema } from '../shared/persistence/runtime-schema';
import { isolatedDatabase } from '../testing/isolated-database';
import { PgFleetStore } from './fleet-store';

// Opt-in: RUNTIME_IT_DATABASE_URL. The fleet's safety net reads whether the Run or suite run a host is bound to is over
// (docs/runtime/host-providers.md section 7.0), so a claim nobody released never keeps a paid host.
const runtimeDb = isolatedDatabase(process.env.RUNTIME_IT_DATABASE_URL ?? '', 'fleet_consumer_ended');
const skip = !runtimeDb.url || process.env.SKIP_INTEGRATION === 'true';
const GRACE = 5 * 60_000;

(skip ? describe.skip : describe)('whether the consumer of a host is over (real Postgres)', () => {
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

    const run = (runId: string, state: string, endedAgoMs: number) =>
        pool.query(`INSERT INTO runtime.runtime_runs (run_id, organization_id, state, finished_at, updated_at) VALUES ($1, 'org-a', $2, now() - ($3::double precision * interval '1 millisecond'), now())`, [runId, state, endedAgoMs]);
    const suite = (suiteRunId: string, endedAgoMs: number | null) =>
        pool.query(
            `INSERT INTO runtime.runtime_suite_runs (suite_run_id, organization_id, environment_id, repository_id, mode, main_sha, requested_at, finished_at)
             VALUES ($1, 'org-a', 'env', 'repo', 'run', 'sha', now(), CASE WHEN $2::double precision IS NULL THEN NULL ELSE now() - ($2::double precision * interval '1 millisecond') END)`,
            [suiteRunId, endedAgoMs],
        );
    const hostWithClaim = async (hostId: string, state: string) => {
        await pool.query(`INSERT INTO runtime.runtime_cells (cell_id, owner, topology, host_id) VALUES ($1, 'kodus', 'single', $2)`, [`cell-${hostId}`, hostId]);
        await pool.query(
            `INSERT INTO runtime.runtime_claims (claim_id, cell_id, org_id, side, state, lease_expires_at, hard_expires_at) VALUES ($1, $2, 'org-a', 'pr', $3, now() + interval '30 minutes', now() + interval '60 minutes')`,
            [`claim-${hostId}`, `cell-${hostId}`, state],
        );
    };

    it('a Run that finished past the grace is over, on either side key or the whole-Run key; one inside the grace, or still running, is not', async () => {
        await run('r-old', 'timed_out', 10 * 60_000);
        await run('r-fresh', 'timed_out', 60_000);
        await run('r-live', 'running', 10 * 60_000);
        expect(await store.consumerEnded('h-1', 'run:org-a/r-old/pr', GRACE)).toBe(true);
        expect(await store.consumerEnded('h-1', 'run:org-a/r-old', GRACE)).toBe(true);
        expect(await store.consumerEnded('h-1', 'run:org-a/r-fresh/pr', GRACE)).toBe(false);
        expect(await store.consumerEnded('h-1', 'run:org-a/r-live/pr', GRACE)).toBe(false);
        expect(await store.consumerEnded('h-1', 'run:org-b/r-old/pr', GRACE)).toBe(false);
        expect(await store.consumerEnded('h-1', 'run:org-a/r-unknown/pr', GRACE)).toBe(false);
    });

    it('a suite run is over once it has a finished_at past the grace; an unfinished one never is', async () => {
        await suite('s-old', 10 * 60_000);
        await suite('s-fresh', 30_000);
        await suite('s-live', null);
        expect(await store.consumerEnded('h-2', 'suite:org-a/s-old/2', GRACE)).toBe(true);
        expect(await store.consumerEnded('h-2', 'suite:org-a/s-fresh/2', GRACE)).toBe(false);
        expect(await store.consumerEnded('h-2', 'suite:org-a/s-live/2', GRACE)).toBe(false);
    });

    it('a setup or template key is never ended here', async () => {
        expect(await store.consumerEnded('h-3', 'template:org-a/env', GRACE)).toBe(false);
        expect(await store.consumerEnded('h-3', 'setup:org-a/key', GRACE)).toBe(false);
        expect(await store.consumerEnded('h-3', 'garbage', GRACE)).toBe(false);
    });

    it('a claim held for diagnosis keeps the host: its machines are evidence', async () => {
        await run('r-held', 'errored', 10 * 60_000);
        await run('r-bound', 'errored', 10 * 60_000);
        await hostWithClaim('h-held', 'held');
        await hostWithClaim('h-bound', 'bound');
        expect(await store.consumerEnded('h-held', 'run:org-a/r-held/pr', GRACE)).toBe(false);
        expect(await store.consumerEnded('h-bound', 'run:org-a/r-bound/pr', GRACE)).toBe(true);
    });
    it("counts a pending PR image whose builder claim on the host was released after its boot, within the push hold; never a ready image, a claim that never booted, one released past the hold, or another host's", async () => {
        const builder = async (hostId: string, claimId: string, readyAt: string | null, releasedAgoMs: number) => {
            await pool.query(`INSERT INTO runtime.runtime_cells (cell_id, owner, topology, host_id) VALUES ($1, 'kodus', 'single', $2) ON CONFLICT DO NOTHING`, [`cell-${hostId}`, hostId]);
            await pool.query(
                `INSERT INTO runtime.runtime_claims (claim_id, cell_id, org_id, side, state, lease_expires_at, hard_expires_at, ready_at, released_at)
                 VALUES ($1, $2, 'org-a', 'pr', 'released', now(), now() + interval '60 minutes', ${readyAt ?? 'NULL'}, now() - ($3::double precision * interval '1 millisecond'))`,
                [claimId, `cell-${hostId}`, releasedAgoMs],
            );
        };
        const image = (sha: string, claimId: string, state: string) =>
            pool.query(`INSERT INTO runtime.runtime_pr_images (org_id, environment_id, pr_sha, state, builder_claim, expires_at) VALUES ('org-a', 'env', $1, $2, $3, now() + interval '1 day')`, [sha, state, claimId]);
        await builder('h-push', 'claim-pushing', 'now()', 60_000);
        await image('sha-pushing', 'claim-pushing', 'pending');
        await builder('h-push', 'claim-pushed', 'now()', 60_000);
        await image('sha-pushed', 'claim-pushed', 'ready');
        await builder('h-push', 'claim-never-booted', null, 60_000);
        await image('sha-never-booted', 'claim-never-booted', 'pending');
        await builder('h-push', 'claim-past-hold', 'now()', 26 * 60_000);
        await image('sha-past-hold', 'claim-past-hold', 'pending');
        await builder('h-other', 'claim-other', 'now()', 60_000);
        await image('sha-other', 'claim-other', 'pending');
        expect(await store.prPushesOnHost('h-push')).toBe(1);
        expect(await store.prPushesOnHost('h-other')).toBe(1);
        expect(await store.prPushesOnHost('h-none')).toBe(0);

        // Giving the push up (the host goes to a Run waiting for room) fails exactly the pending rows prPushesOnHost counted, on this host only.
        expect(await store.abandonPrPushesOnHost('h-push', 'host_released_for_waiting_run')).toBe(1);
        const rows = (await pool.query(`SELECT pr_sha, state, reason FROM runtime.runtime_pr_images ORDER BY pr_sha`)).rows;
        const of = (sha: string) => rows.find((r) => r.pr_sha === sha);
        expect(of('sha-pushing')).toMatchObject({ state: 'failed', reason: 'host_released_for_waiting_run' });
        expect(of('sha-pushed')).toMatchObject({ state: 'ready' });
        expect(of('sha-never-booted')).toMatchObject({ state: 'pending' });
        expect(of('sha-past-hold')).toMatchObject({ state: 'pending' });
        expect(of('sha-other')).toMatchObject({ state: 'pending' });
        expect(await store.prPushesOnHost('h-push')).toBe(0);
        expect(await store.abandonPrPushesOnHost('h-push', 'again')).toBe(0);
    });

    it('a Run is waiting for room only for a live Run demand of the pool that no host was made for', async () => {
        const demand = (poolId: string, boundKey: string, o: { hostId?: string; expiresIn?: string; failed?: boolean } = {}) =>
            pool.query(
                `INSERT INTO runtime.runtime_pool_demand (pool_id, bound_key, organization_id, expires_at, host_id, failed_at) VALUES ($1, $2, 'org-a', now() + $3::interval, $4, CASE WHEN $5::boolean THEN now() END)`,
                [poolId, boundKey, o.expiresIn ?? '2 minutes', o.hostId ?? null, o.failed ?? false],
            );
        expect(await store.runWaitingForRoom('p-wait')).toBe(false);
        await demand('p-wait', 'suite:org-a/s/0');
        await demand('p-wait', 'run:org-a/r-hosted/pr', { hostId: 'host-x' });
        await demand('p-wait', 'run:org-a/r-lapsed/pr', { expiresIn: '-1 minute' });
        await demand('p-wait', 'run:org-a/r-failed/pr', { failed: true });
        await demand('p-other', 'run:org-a/r-other/pr');
        // A preview waits for room like a suite does: it never takes a push's host.
        await demand('p-wait', 'run:org-a/prv_aaaaaaaaaaaaaaaaaaaaaaaaaa.1');
        expect(await store.runWaitingForRoom('p-wait')).toBe(false);
        await demand('p-wait', 'run:org-a/r-waiting/pr');
        expect(await store.runWaitingForRoom('p-wait')).toBe(true);
    });
});
