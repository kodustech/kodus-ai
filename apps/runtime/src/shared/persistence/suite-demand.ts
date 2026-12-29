import type { Pool } from 'pg';

import { boundKeyOfSuite } from '@libs/runtime/placement/candidate-pools';

import { recordPoolDemand } from './cell-directory';

/**
 * The demand a suite run makes on a perRun pool (docs/runtime/e2e-suites.md section 5): one `runtime_pool_demand` row
 * per shard, keyed `suite:<org>/<suiteRun>/<shard>`, so the fleet starts every host at once and each shard's cell is
 * bound to its own key. The worker writes the rows (the fleet only reads them and records a failure on them). A row
 * lives `POOL_DEMAND_TTL_SECONDS` (cell-directory.ts) unless the suite asks again, so the engine asks while the run lives, which keeps the
 * host through the gap between a shard's first pass and its re-run; `end` ends it at once.
 */
/**
 * `queued`: the fleet has not made the shard's host yet (no host on the demand row), because the account is full of
 * other Kodus work (a Run, a template build). `starting`: its host is on its way.
 */
export type SuiteShardHostState = 'queued' | 'starting' | 'ready' | 'failed';

export interface SuiteShardHost {
    shard: number;
    state: SuiteShardHostState;
    failure?: string;
}

export class PgSuiteDemand {
    constructor(private readonly pool: Pick<Pool, 'query'>) {}

    /** Makes or refreshes one demand row per shard; a shard whose host the fleet could not make is told by `status`. */
    async request(d: { poolId: string; organizationId: string; environmentId: string; suiteRunId: string; shards: readonly number[]; sizeMb?: number }): Promise<void> {
        for (const shard of d.shards) {
            await recordPoolDemand(this.pool, {
                poolId: d.poolId,
                boundKey: boundKeyOfSuite(d.organizationId, d.suiteRunId, shard),
                organizationId: d.organizationId,
                environmentId: d.environmentId,
                runId: d.suiteRunId,
                sizeMb: d.sizeMb,
            });
        }
    }

    /** Each shard of the run that has demand: its host's cell is connected (`ready`), the fleet failed it (`failed`), its host is on its way (`starting`), or the fleet has not made it yet (`queued`). */
    async status(organizationId: string, suiteRunId: string): Promise<SuiteShardHost[]> {
        const prefix = `suite:${organizationId}/${suiteRunId}/`;
        const r = await this.pool.query(
            `SELECT d.bound_key, d.failed_at, d.failure, d.host_id,
                    EXISTS (SELECT 1 FROM runtime.runtime_cell_sessions s WHERE s.bound_key = d.bound_key AND s.disconnected_at IS NULL) AS connected
               FROM runtime.runtime_pool_demand d
              WHERE d.organization_id = $1 AND left(d.bound_key, length($2::text)) = $2::text`,
            [organizationId, prefix],
        );
        return r.rows
            .map((x): SuiteShardHost => {
                const shard = Number((x.bound_key as string).slice(prefix.length));
                if (x.failed_at) return { shard, state: 'failed', failure: String(x.failure ?? 'failed') };
                return { shard, state: x.connected ? 'ready' : x.host_id ? 'starting' : 'queued' };
            })
            .sort((a, b) => a.shard - b.shard);
    }

    /**
     * An org's load on a pool, the input of a suite's fair share: how many other organizations have open demand (live, not failed)
     * on it, and how many open demand rows the org itself has there outside this suite run (its other suites, its Runs, its setups).
     */
    async orgLoad(poolId: string, organizationId: string, suiteRunId: string): Promise<{ otherOrgs: number; ownElsewhere: number }> {
        const prefix = `suite:${organizationId}/${suiteRunId}/`;
        const r = await this.pool.query(
            `SELECT count(DISTINCT organization_id) FILTER (WHERE organization_id <> $2)::int AS other_orgs,
                    count(*) FILTER (WHERE organization_id = $2 AND left(bound_key, length($3::text)) <> $3::text)::int AS own_elsewhere
               FROM runtime.runtime_pool_demand
              WHERE pool_id = $1 AND failed_at IS NULL AND expires_at > now()`,
            [poolId, organizationId, prefix],
        );
        return { otherOrgs: Number(r.rows[0]?.other_orgs ?? 0), ownElsewhere: Number(r.rows[0]?.own_elsewhere ?? 0) };
    }

    async endShard(organizationId: string, suiteRunId: string, shard: number): Promise<void> {
        await this.pool.query(
            `UPDATE runtime.runtime_pool_demand SET expires_at = now() WHERE organization_id = $1 AND bound_key = $2 AND expires_at > now()`,
            [organizationId, boundKeyOfSuite(organizationId, suiteRunId, shard)],
        );
    }

    /** Ends the run's demand now: the fleet retires its hosts as soon as no claim holds them. */
    async end(organizationId: string, suiteRunId: string): Promise<void> {
        const prefix = `suite:${organizationId}/${suiteRunId}/`;
        await this.pool.query(
            `UPDATE runtime.runtime_pool_demand SET expires_at = now() WHERE organization_id = $1 AND left(bound_key, length($2::text)) = $2::text AND expires_at > now()`,
            [organizationId, prefix],
        );
    }
}
