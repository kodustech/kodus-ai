import type { Pool } from 'pg';

// Which DBOS executors are alive (runtime.runtime_executors, migration 86). OSS DBOS keeps no executor heartbeat, so
// a live executor cannot be told from a dead one through DBOS: each worker writes its row before DBOS launches and a
// heartbeat every EXECUTOR_HEARTBEAT_MS, off the workflow path. The sweep reads the live rows to find orphans (workflows
// whose executor is gone) and the drain reads the started rows of its slot (worker/drain). All times are the database
// clock.

/** How often a worker writes its heartbeat. */
export const EXECUTOR_HEARTBEAT_MS = 15_000;
/** An executor whose heartbeat is older than this is dead: its workflows are orphans for the sweep. */
export const EXECUTOR_LIVE_TTL_MS = 3 * 60_000;
/**
 * An auto executor whose last heartbeat the database took was sent this long ago stops itself (worker/drain): a minute
 * before its peers read it as dead and recover its workflows. Read on a monotonic clock, from when that beat was sent.
 */
export const EXECUTOR_SELF_FENCE_MS = 2 * 60_000;
/**
 * A heartbeat or registration query that has no answer by then fails (node-postgres query_timeout, client side, so a
 * half-open connection cannot hold it; pg-pool then drops that connection). Well under EXECUTOR_HEARTBEAT_MS, so the next
 * beat retries; a registration that fails stops an auto boot and is logged by a fixed-id one, which goes on. Taking a
 * connection is bounded apart, by the pool (RUNTIME_PG_CONNECTION_TIMEOUT_MS).
 */
export const EXECUTOR_HEARTBEAT_TIMEOUT_MS = 5_000;
/** Rows of executors gone this long are deleted at the next boot: an absent row reads as dead, as a stale one. */
export const EXECUTOR_ROW_RETENTION_DAYS = 7;

export type ExecutorApp = 'worker' | 'fleet';

/** One executor as its row says. `launchedAt` is the launch token: the exact database text of launched_at. */
export interface ExecutorRow {
    executorId: string;
    app: ExecutorApp;
    slot: string;
    release: string;
    launchedAt: string;
    drainingSince: string | null;
    /** When a heartbeat first said this launch is up (DBOS launched, queues registered); null before. */
    startedAt: string | null;
}

/** A started row of a slot, and whether it launched after the launch that asked. */
export type SlotPeer = ExecutorRow & { newer: boolean };

export interface ExecutorRegistry {
    /** Writes (or takes over) this executor's row, live and not draining; returns its launch token. */
    register(e: { executorId: string; app: ExecutorApp; slot: string; release: string }): Promise<{ launchedAt: string }>;
    /**
     * The heartbeat; with `started`, it also marks the launch started (once). False when the row is no longer this
     * launch's (another launch of the same id took it over).
     */
    heartbeat(executorId: string, launchedAt: string, started?: boolean): Promise<boolean>;
    /** Marks this launch draining (draining_since), once. False when the row is no longer this launch's. */
    markDraining(executorId: string, launchedAt: string): Promise<boolean>;
    /** Marks this launch drained: from then on it reads as dead, whatever its heartbeat. */
    markDrained(executorId: string, launchedAt: string): Promise<boolean>;
    /** Clears draining_since of a launch that is not drained. False when the row is no longer this launch's, or drained. */
    undrain(executorId: string, launchedAt: string): Promise<boolean>;
    /** The live executors of an app: heartbeat under ttlMs old and not drained (a draining one is live). */
    live(app: ExecutorApp, ttlMs: number): Promise<ExecutorRow[]>;
    /** Whether this id has a live row now (as `live`): the sweep asks again right before it recovers an id. */
    isLive(executorId: string, ttlMs: number): Promise<boolean>;
    /**
     * The live rows of a slot whose launch has started and beaten since (heartbeat_at after started_at), newest launch
     * first: what a drain may act on. A row written before DBOS.launch, or of a launch that died before its next beat,
     * is not one.
     */
    startedInSlot(app: ExecutorApp, slot: string, launchedAt: string, ttlMs: number): Promise<SlotPeer[]>;
}

const COLUMNS = `executor_id, app, slot, release, launched_at::text AS launched_at, draining_since::text AS draining_since, started_at::text AS started_at`;

type Raw = { executor_id: string; app: ExecutorApp; slot: string; release: string; launched_at: string; draining_since: string | null; started_at: string | null };
const rowOf = (r: Raw): ExecutorRow => ({
    executorId: r.executor_id,
    app: r.app,
    slot: r.slot,
    release: r.release,
    launchedAt: r.launched_at,
    drainingSince: r.draining_since,
    startedAt: r.started_at,
});

export class PgExecutorRegistry implements ExecutorRegistry {
    constructor(private readonly pool: Pick<Pool, 'query'>) {}

    async register(e: { executorId: string; app: ExecutorApp; slot: string; release: string }): Promise<{ launchedAt: string }> {
        // Before DBOS launches: a database that does not answer fails the boot step in seconds, it never holds it.
        await this.pool.query({
            text: `DELETE FROM runtime.runtime_executors WHERE heartbeat_at < now() - make_interval(days => $1)`,
            values: [EXECUTOR_ROW_RETENTION_DAYS],
            query_timeout: EXECUTOR_HEARTBEAT_TIMEOUT_MS,
        });
        // clock_timestamp: two launches of one id in one transaction-less burst still get distinct tokens.
        const r = await this.pool.query({
            text: `INSERT INTO runtime.runtime_executors (executor_id, app, slot, release, launched_at, heartbeat_at)
             VALUES ($1, $2, $3, $4, clock_timestamp(), clock_timestamp())
             ON CONFLICT (executor_id) DO UPDATE SET app = EXCLUDED.app, slot = EXCLUDED.slot, release = EXCLUDED.release,
                 launched_at = EXCLUDED.launched_at, heartbeat_at = EXCLUDED.heartbeat_at, draining_since = NULL, drained_at = NULL,
                 started_at = NULL
             RETURNING launched_at::text AS launched_at`,
            values: [e.executorId, e.app, e.slot, e.release],
            query_timeout: EXECUTOR_HEARTBEAT_TIMEOUT_MS,
        });
        return { launchedAt: r.rows[0].launched_at };
    }

    async heartbeat(executorId: string, launchedAt: string, started = false): Promise<boolean> {
        const r = await this.pool.query({
            // started_at takes this beat's time once; the next beat is after it, and from then on the launch counts as up.
            text: started
                ? `UPDATE runtime.runtime_executors SET heartbeat_at = now(), started_at = COALESCE(started_at, now()) WHERE executor_id = $1 AND launched_at = $2::timestamptz`
                : `UPDATE runtime.runtime_executors SET heartbeat_at = now() WHERE executor_id = $1 AND launched_at = $2::timestamptz`,
            values: [executorId, launchedAt],
            query_timeout: EXECUTOR_HEARTBEAT_TIMEOUT_MS,
        });
        return r.rowCount === 1;
    }

    async markDraining(executorId: string, launchedAt: string): Promise<boolean> {
        const r = await this.pool.query(
            `UPDATE runtime.runtime_executors SET draining_since = COALESCE(draining_since, now()) WHERE executor_id = $1 AND launched_at = $2::timestamptz`,
            [executorId, launchedAt],
        );
        return r.rowCount === 1;
    }

    async markDrained(executorId: string, launchedAt: string): Promise<boolean> {
        const r = await this.pool.query(
            `UPDATE runtime.runtime_executors SET drained_at = COALESCE(drained_at, now()), draining_since = COALESCE(draining_since, now())
              WHERE executor_id = $1 AND launched_at = $2::timestamptz`,
            [executorId, launchedAt],
        );
        return r.rowCount === 1;
    }

    async undrain(executorId: string, launchedAt: string): Promise<boolean> {
        const r = await this.pool.query(
            `UPDATE runtime.runtime_executors SET draining_since = NULL WHERE executor_id = $1 AND launched_at = $2::timestamptz AND drained_at IS NULL`,
            [executorId, launchedAt],
        );
        return r.rowCount === 1;
    }

    async live(app: ExecutorApp, ttlMs: number): Promise<ExecutorRow[]> {
        const r = await this.pool.query(
            `SELECT ${COLUMNS} FROM runtime.runtime_executors
              WHERE app = $1 AND drained_at IS NULL AND heartbeat_at > now() - make_interval(secs => $2)`,
            [app, ttlMs / 1000],
        );
        return r.rows.map(rowOf);
    }

    async isLive(executorId: string, ttlMs: number): Promise<boolean> {
        const r = await this.pool.query(
            `SELECT 1 FROM runtime.runtime_executors WHERE executor_id = $1 AND drained_at IS NULL AND heartbeat_at > now() - make_interval(secs => $2)`,
            [executorId, ttlMs / 1000],
        );
        return (r.rowCount ?? 0) > 0;
    }

    async startedInSlot(app: ExecutorApp, slot: string, launchedAt: string, ttlMs: number): Promise<SlotPeer[]> {
        const r = await this.pool.query(
            `SELECT ${COLUMNS}, launched_at > $3::timestamptz AS newer FROM runtime.runtime_executors
              WHERE app = $1 AND slot = $2 AND started_at IS NOT NULL AND heartbeat_at > started_at
                AND drained_at IS NULL AND heartbeat_at > now() - make_interval(secs => $4)
              ORDER BY launched_at DESC`,
            [app, slot, launchedAt, ttlMs / 1000],
        );
        return r.rows.map((row: Raw & { newer: boolean }) => ({ ...rowOf(row), newer: row.newer }));
    }
}

/**
 * Who runs what, for the sweep: an executor runs a workflow while a live row has the workflow's executor id and
 * release. Keyed on both because a fixed RUNTIME_EXECUTOR_ID is shared by every release: after a deploy the new
 * release's row carries the old release's id. This executor always counts as live (a heartbeat it missed never makes
 * it sweep its own work).
 */
export class ExecutorLiveness {
    private constructor(private readonly rule: { runs(executorId: string, release: string): boolean; holdsId(executorId: string): boolean; serves(release: string): boolean }) {}

    /**
     * The live rows, plus this executor. A row that is not `serving` (its executor drains: dispatch off) still runs its
     * own PENDING workflows, but dequeues nothing: it serves no release.
     */
    static of(rows: ReadonlyArray<{ executorId: string; release: string; serving?: boolean }>, self: { executorId: string; release: string }): ExecutorLiveness {
        const all = [...rows, self];
        const pairs = new Set(all.map((r) => `${r.release}\u0000${r.executorId}`));
        const ids = new Set(all.map((r) => r.executorId));
        const releases = new Set([...rows.filter((r) => r.serving !== false), self].map((r) => r.release));
        return new ExecutorLiveness({ runs: (id, release) => pairs.has(`${release}\u0000${id}`), holdsId: (id) => ids.has(id), serves: (release) => releases.has(release) });
    }

    /**
     * No liveness table read (no registry wired): this executor's release is served by every executor id, and no id
     * is ever recovered. That is the rule from before the table: a workflow of another release has no executor. With
     * no release at all, nothing is an orphan.
     */
    static releaseOnly(release: string | undefined): ExecutorLiveness {
        if (!release) return new ExecutorLiveness({ runs: () => true, holdsId: () => true, serves: () => true });
        return new ExecutorLiveness({ runs: (_id, r) => r === release, holdsId: () => true, serves: (r) => r === release });
    }

    /** A live executor of this id runs this release. */
    runs(executorId: string, release: string): boolean {
        return this.rule.runs(executorId, release);
    }

    /** A live executor holds this id, under any release (DBOS recovers an id across every release). */
    holdsId(executorId: string): boolean {
        return this.rule.holdsId(executorId);
    }

    /** Some live executor that is not draining runs this release: it dequeues that release's queued workflows and can resume a recovered one. */
    serves(release: string): boolean {
        return this.rule.serves(release);
    }
}
