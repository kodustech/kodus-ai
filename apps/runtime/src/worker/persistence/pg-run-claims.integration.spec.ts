import { Pool } from 'pg';

import { recordPoolDemand } from '../../shared/persistence/cell-directory';
import { ensureRuntimeSchema } from '../../shared/persistence/runtime-schema';
import { isolatedDatabase } from '../../testing/isolated-database';
import { PgRunClaims } from './pg-run-claims';

// Opt-in: RUNTIME_IT_DATABASE_URL. A Run that ends ends its demand for hosts (the worker writes those rows), so the fleet
// retires them as soon as no claim holds them instead of 120 s later.
const database = isolatedDatabase(process.env.RUNTIME_IT_DATABASE_URL ?? '', 'run_claims');
const skip = !database.url || process.env.SKIP_INTEGRATION === 'true';

(skip ? describe.skip : describe)('ending a Run\'s demand for hosts (real Postgres)', () => {
    let pool: Pool;
    let claims: PgRunClaims;

    beforeAll(async () => {
        await database.create();
        pool = new Pool({ connectionString: database.url, max: 2 });
        await ensureRuntimeSchema(pool);
        claims = new PgRunClaims(pool);
    }, 60_000);
    afterAll(async () => {
        await pool?.end();
        await database.drop();
    });

    const ask = (organizationId: string, boundKey: string) => recordPoolDemand(pool, { poolId: 'agent37-dev', boundKey, organizationId, runId: 'x' });
    const live = async () => (await pool.query(`SELECT bound_key FROM runtime.runtime_pool_demand WHERE expires_at > now() ORDER BY bound_key`)).rows.map((r) => r.bound_key as string);

    it("ends the demand of the Run's whole-Run key and of each side, and no other Run's, organization's or kind's", async () => {
        await ask('org-a', 'run:org-a/run-1');
        await ask('org-a', 'run:org-a/run-1/base');
        await ask('org-a', 'run:org-a/run-1/pr');
        await ask('org-a', 'run:org-a/run-10/pr');
        await ask('org-a', 'run:org-a/run-1x');
        await ask('org-b', 'run:org-b/run-1/pr');
        await ask('org-a', 'suite:org-a/run-1/0');
        await claims.endDemand('org-b', 'run-1-not-theirs');
        expect(await live()).toHaveLength(7);
        await claims.endDemand('org-a', 'run-1');
        expect(await live()).toEqual(['run:org-a/run-10/pr', 'run:org-a/run-1x', 'run:org-b/run-1/pr', 'suite:org-a/run-1/0']);
    });

    it("reads the workload_state rows of the Run's claims, released or not, in order, bounded, and of no other Run, organization or kind", async () => {
        const row = (claimId: string, org: string, runId: string, side: string, kind: string, signature: string, message: string, at: string) =>
            pool.query(`INSERT INTO runtime.runtime_claim_blockers (claim_id, org_id, run_id, cell_id, side, kind, signature, message, at) VALUES ($1, $2, $3, 'cell-1', $4, $5, $6, $7, $8)`, [claimId, org, runId, side, kind, signature, message, at]);
        await row('c1', 'org-a', 'run-w', 'pr', 'workload_state', 'app:oom_killed:137:0', 'service app oom killed', '2026-12-03T10:00:00Z');
        await row('c1', 'org-a', 'run-w', 'pr', 'workload_state', 'cgroup:oom_kill:3', 'the kernel OOM-killed 3', '2026-12-03T10:01:00Z');
        await row('c2', 'org-a', 'run-w', 'base', 'workload_state', 'db:exited:1:0', 'service db exited', '2026-12-03T10:02:00Z');
        await row('c3', 'org-a', 'run-w', 'pr', 'security_violation', 'canary', 'x', '2026-12-03T10:03:00Z');
        await row('c4', 'org-a', 'run-other', 'pr', 'workload_state', 'app:exited:1:0', 'another run', '2026-12-03T10:04:00Z');
        await row('c5', 'org-b', 'run-w', 'pr', 'workload_state', 'app:exited:1:0', 'another org', '2026-12-03T10:05:00Z');
        expect(await claims.workloadStatesOfRun('org-a', 'run-w', 8)).toEqual([
            { side: 'pr', signature: 'app:oom_killed:137:0', message: 'service app oom killed' },
            { side: 'pr', signature: 'cgroup:oom_kill:3', message: 'the kernel OOM-killed 3' },
            { side: 'base', signature: 'db:exited:1:0', message: 'service db exited' },
        ]);
        expect(await claims.workloadStatesOfRun('org-a', 'run-w', 2)).toHaveLength(2);
        expect(await claims.workloadStatesOfRun('org-a', 'run-none', 8)).toEqual([]);
    });
});
