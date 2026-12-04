import type { Pool } from 'pg';

// Kept build hosts (docs/runtime/host-providers.md §8.2.3): the template setup host of an environment, stopped after a good
// build and resumed for that environment's next one, so its Docker images and build cache survive. One row per organization,
// environment and pool: the key itself, so a host is never offered to another organization or environment and an environment
// never has two. A row exists from the moment a host is taken or kept until it is dropped; runtime-fleet is the only writer.

export type KeptState = 'in_use' | 'stopping' | 'stopped';

export interface KeptBuildHostKey {
    organizationId: string;
    environmentId: string;
    poolId: string;
}

export interface KeptBuildHost extends KeptBuildHostKey {
    providerId: string;
    /** The provider's `host` tag: the id the host was created with. A resumed host keeps it; the hub enrolls the build under a new id. */
    hostTag: string;
    /** The hub host id of the build running on it now (in_use); null otherwise. */
    buildHostId: string | null;
    cellBase: string;
    state: KeptState;
}

/** A stopping row older than this never settled (the fleet restarted mid-wait); an in_use row older than this is a build that died. */
export const KEPT_STUCK_MS = 6 * 3_600_000;

export interface KeptBuildHostStore {
    /**
     * Claims the environment's stopped host for a build, once: `stopped` on this cell base and kept less than `idleMs` becomes
     * `in_use` under `buildHostId`. null when there is none, it is busy (in_use, stopping), too old or of another cell base.
     */
    take(key: KeptBuildHostKey, cellBase: string, buildHostId: string, idleMs: number): Promise<KeptBuildHost | null>;
    /**
     * Records the host of a build that ended well as kept (`stopping`), unless the pool already keeps `maxHosts` other hosts or
     * the environment has another row. true: the caller stops the host; false: the caller destroys it.
     */
    keep(k: Omit<KeptBuildHost, 'state' | 'buildHostId'>, maxHosts: number): Promise<boolean>;
    /** The provider said `stopped`: the host may be resumed from now on. False when the row is no longer this host's. */
    markStopped(key: KeptBuildHostKey, providerId: string): Promise<boolean>;
    /** Removes the row of this host. */
    drop(key: KeptBuildHostKey, providerId: string): Promise<void>;
    /** The rows the sweep must end: unused longer than `idleMs` (per pool), stuck, of a cell base the pool left, or of a pool that no longer keeps hosts. */
    expired(pools: Array<{ poolId: string; idleMs: number; cellBase: string }>): Promise<KeptBuildHost[]>;
    /** Every row (host tags the orphan pass spares, and the build host ids the watchdog counts as live). */
    all(): Promise<KeptBuildHost[]>;
}

const rowOf = (x: any): KeptBuildHost => ({ organizationId: x.org_id, environmentId: x.environment_id, poolId: x.pool_id, providerId: x.provider_id, hostTag: x.host_tag, buildHostId: x.build_host_id ?? null, cellBase: x.cell_base, state: x.state });

export class PgKeptBuildHostStore implements KeptBuildHostStore {
    constructor(private readonly db: Pick<Pool, 'query'>) {}

    async take(k: KeptBuildHostKey, cellBase: string, buildHostId: string, idleMs: number) {
        const r = await this.db.query(
            `UPDATE runtime.runtime_kept_build_hosts SET state = 'in_use', build_host_id = $5, updated_at = now()
             WHERE org_id = $1 AND environment_id = $2 AND pool_id = $3 AND state = 'stopped' AND cell_base = $4 AND updated_at > now() - ($6::bigint * interval '1 millisecond')
             RETURNING *`,
            [k.organizationId, k.environmentId, k.poolId, cellBase, buildHostId, idleMs],
        );
        return r.rows[0] ? rowOf(r.rows[0]) : null;
    }

    async keep(h: Omit<KeptBuildHost, 'state' | 'buildHostId'>, maxHosts: number) {
        const r = await this.db.query(
            `INSERT INTO runtime.runtime_kept_build_hosts AS t (org_id, environment_id, pool_id, provider_id, host_tag, cell_base, state, updated_at)
             SELECT $1, $2, $3, $4, $5, $6, 'stopping', now()
             WHERE (SELECT count(*) FROM runtime.runtime_kept_build_hosts WHERE pool_id = $3 AND NOT (org_id = $1 AND environment_id = $2)) < $7
             ON CONFLICT (org_id, environment_id, pool_id) DO UPDATE SET state = 'stopping', build_host_id = NULL, cell_base = EXCLUDED.cell_base, updated_at = now()
               WHERE t.provider_id = EXCLUDED.provider_id
             RETURNING 1`,
            [h.organizationId, h.environmentId, h.poolId, h.providerId, h.hostTag, h.cellBase, maxHosts],
        );
        return (r.rowCount ?? 0) === 1;
    }

    async markStopped(k: KeptBuildHostKey, providerId: string) {
        const r = await this.db.query(`UPDATE runtime.runtime_kept_build_hosts SET state = 'stopped', updated_at = now() WHERE org_id = $1 AND environment_id = $2 AND pool_id = $3 AND provider_id = $4 AND state = 'stopping'`, [k.organizationId, k.environmentId, k.poolId, providerId]);
        return (r.rowCount ?? 0) === 1;
    }

    async drop(k: KeptBuildHostKey, providerId: string) {
        await this.db.query(`DELETE FROM runtime.runtime_kept_build_hosts WHERE org_id = $1 AND environment_id = $2 AND pool_id = $3 AND provider_id = $4`, [k.organizationId, k.environmentId, k.poolId, providerId]);
    }

    async expired(pools: Array<{ poolId: string; idleMs: number; cellBase: string }>) {
        const rows = (await this.db.query(`SELECT *, (extract(epoch FROM now() - updated_at) * 1000)::bigint AS age_ms FROM runtime.runtime_kept_build_hosts`)).rows;
        return rows.filter((x) => expiredRow(rowOf(x), Number(x.age_ms), pools)).map(rowOf);
    }

    async all() {
        return (await this.db.query(`SELECT * FROM runtime.runtime_kept_build_hosts`)).rows.map(rowOf);
    }
}

/** The one rule of the sweep, shared by the Postgres store and the fake. */
export function expiredRow(h: KeptBuildHost, ageMs: number, pools: Array<{ poolId: string; idleMs: number; cellBase: string }>): boolean {
    const p = pools.find((q) => q.poolId === h.poolId);
    // A pool that is gone, no longer keeps hosts, or moved to another cell base holds none of its rows.
    if (!p || h.cellBase !== p.cellBase) return true;
    return h.state === 'stopped' ? ageMs > p.idleMs : ageMs > KEPT_STUCK_MS;
}
