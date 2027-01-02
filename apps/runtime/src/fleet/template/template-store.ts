import type { Pool } from 'pg';

import { BAKE_FAILURE_REASONS } from '@libs/runtime/protocol/messages';

import type { TemplateResolver } from '../per-run-host';
import { WATCHDOG_FAILURE_PREFIX } from './template-watchdog';

/** How long a fingerprint whose build failed is left alone, by the rebuild pass and by a Run's demand alike: a broken bake is not rebuilt on every pass or every Run. */
export const TEMPLATE_FAILURE_BACKOFF_MS = 30 * 60_000;
/**
 * The start of the failure of a build the provider's account refused (quota, credit, credentials: build-template.ts). Another
 * try 30 minutes later pays a setup host for the same refusal, so such a fingerprint is left alone for
 * PROVIDER_BLOCKED_BACKOFF_HOURS instead.
 */
export const PROVIDER_BLOCKED_FAILURE = 'provider_blocked' as const;
export const PROVIDER_BLOCKED_BACKOFF_HOURS = 2;
/**
 * A build whose bake was fine but whose snapshot the provider did not save (a provider cancelled the save, dev 2026-12-03) says
 * nothing about the environment: it backs off minutes, not the half hour a broken bake does. The daily setup limit still bounds it.
 */
export const SAVE_FAILED_PREFIX = 'save_failed' as const;
export const SAVE_FAILED_BACKOFF_MINUTES = 2;
/**
 * A build the provider answered with a passing error (`try_again`, a host mesh not ready: ProviderError kind `transient`). It
 * says nothing about the environment and backs off SAVE_FAILED_BACKOFF_MINUTES, not the half hour a broken bake does: on dev
 * 2026-12-11 a rebuild for a new cell base asked before the base's snapshot was ready, got `try_again`, and held the
 * environment's next build (the setup host it could have adopted included) for 30 minutes.
 */
export const PROVIDER_TRANSIENT_FAILURE = 'provider_transient' as const;
/**
 * A build that fails this many times in a row for the same fingerprint on the same cell base is not tried again by itself
 * (dev 2026-12-04: a cell that never registered failed `bake_failed` every 65 minutes all night, each try paying a host).
 * It resumes on a new cell base (the count starts over there), a new fingerprint (a row of its own) or `releaseStopped`.
 * A save the provider failed, a provider refusal and a watchdog-ended build are not counted: they say nothing about the bake.
 */
export const TEMPLATE_STOP_AFTER_FAILURES = 3;
/**
 * The start of the failure of a build whose setup the product refused before it booted anything (bake-probe.ts
 * `SETUP_REFUSED_SIGNATURES`: the repository download token could not be issued, no commit to build, a recipe that cannot be
 * read). No other pool, cell base or retry changes that answer (dev 2026-12-16: a token refusal paid a setup host on every pool,
 * build after build), so it stops at once (`retries_stopped:1:setup_refused:<cause>`) and `holds` keeps every pool of the
 * environment held until the environment's setup runs again or an admin asks for the template again.
 */
export const SETUP_REFUSED_FAILURE = 'setup_refused' as const;
/** The start of the failure the build that reached the limit stores: `retries_stopped:<n>:<its own failure>`, what the environment screen shows. */
export const RETRIES_STOPPED_PREFIX = 'retries_stopped' as const;
const NOT_COUNTED = [SAVE_FAILED_PREFIX, PROVIDER_TRANSIENT_FAILURE, PROVIDER_BLOCKED_FAILURE, WATCHDOG_FAILURE_PREFIX];
export const countsTowardStop = (reason: string) => !NOT_COUNTED.some((p) => reason.startsWith(p));
/**
 * The start of the failure of a build whose setup was ready and accepted for baking, and whose cell then ended the image bake
 * with no image (it refused cell.seal with `bake_failed_<reason>`, the cell's ImageBakeFailedBody reasons): a failure on Kodus's
 * side, not the environment's. Stored as `image_bake_failed:<reason>[: <detail>]`. Rows written before this word existed carry
 * the same failure as `bake_failed:<reason>[: <detail>]`, with one of those reasons; a blocked setup's cause is a blocker
 * `<signature>: <message>`, and no blocker signature is one of them, so both read apart.
 */
export const IMAGE_BAKE_FAILURE = 'image_bake_failed' as const;
/**
 * A failed image bake still counts toward TEMPLATE_STOP_AFTER_FAILURES (each try pays a host), but once stopped it is tried
 * again by itself this many hours after its last failure: the fault is Kodus's, so nothing the environment does would release it.
 */
export const PLATFORM_BAKE_RETRY_HOURS = 6;
/** The failure of a failed image bake, behind its `retries_stopped:<n>:` and before `@template`, in both the TS predicate and the SQL. */
const PLATFORM_BAKE_PATTERN = `(${IMAGE_BAKE_FAILURE}|bake_failed:(${BAKE_FAILURE_REASONS.join('|')})(:|@|$))`;
const PLATFORM_BAKE = new RegExp(`^(${RETRIES_STOPPED_PREFIX}:[0-9]+:)?${PLATFORM_BAKE_PATTERN}`);
/** Whether a stored failure is a failed image bake (Kodus's side), with or without the stop in front: never the environment's own. */
export const isPlatformBakeFailure = (failure: string) => PLATFORM_BAKE.test(failure);
/**
 * A failed image bake that stopped the retries: the only stopped failure a build begins again from by itself (BACKS_OFF releases it
 * after PLATFORM_BAKE_RETRY_HOURS). That build starts a fresh count, as an explicit retry does: otherwise a failure the stop does
 * not count (a save, a passing provider error) would leave the row at the stop count with no `retries_stopped` in front, a hold
 * no retry button and no admin retry can release.
 */
const STOPPED_PLATFORM_BAKE = new RegExp(`^${RETRIES_STOPPED_PREFIX}:[0-9]+:${PLATFORM_BAKE_PATTERN}`);
export const isStoppedPlatformBake = (failure: string) => STOPPED_PLATFORM_BAKE.test(failure);
/** A stored failure without the `retries_stopped:<n>:` its stop put in front: the build's own failure. */
export const ownFailureOf = (failure: string) => failure.replace(new RegExp(`^${RETRIES_STOPPED_PREFIX}:\\d+:`), '');
/** A failure that stops the retries at its first occurrence: nothing another try changes. */
export const stopsAtOnce = (reason: string) => reason.startsWith(SETUP_REFUSED_FAILURE);
/**
 * A stopped setup refusal of the environment ($1, $2) on any pool and cell base, newer than the environment's last setup ($3,
 * null: any): it holds every build of the environment. An admin's retry (count to 0) or a newer setup releases it.
 */
const SETUP_REFUSED_HOLD = `SELECT 1 FROM runtime.runtime_env_templates WHERE org_id = $1 AND environment_id = $2 AND state = 'failed' AND consecutive_failures > 0
    AND failure LIKE '${RETRIES_STOPPED_PREFIX}:%:${SETUP_REFUSED_FAILURE}%' AND ($3::timestamptz IS NULL OR updated_at > $3) LIMIT 1`;
/** A failed row of the pool's cell base ($6) that still backs a fingerprint off: failed after `failedAt` ($5) (a save the provider failed: in the last SAVE_FAILED_BACKOFF_MINUTES instead), or refused by the provider's account in the last PROVIDER_BLOCKED_BACKOFF_HOURS. A stopped failed image bake (isPlatformBakeFailure) holds only PLATFORM_BAKE_RETRY_HOURS. Never a watchdog-ended build; a failure on a former base never blocks the first build on the new one, and neither does one on a former revision of the same base ($7, the base's revision now; null: unknown, the row backs off): the base rebuilt under its name may fix what failed. */
const BACKS_OFF = `(state = 'failed' AND cell_base = $6 AND ($7::text IS NULL OR base_revision IS NULL OR base_revision = $7) AND ((consecutive_failures >= ${TEMPLATE_STOP_AFTER_FAILURES} AND NOT (coalesce(failure, '') ~ '${PLATFORM_BAKE.source}' AND updated_at <= now() - interval '${PLATFORM_BAKE_RETRY_HOURS} hours')) OR failure NOT LIKE '${WATCHDOG_FAILURE_PREFIX}%' AND ((updated_at > $5 AND failure NOT LIKE '${SAVE_FAILED_PREFIX}%' AND failure NOT LIKE '${PROVIDER_TRANSIENT_FAILURE}%') OR ((failure LIKE '${SAVE_FAILED_PREFIX}%' OR failure LIKE '${PROVIDER_TRANSIENT_FAILURE}%') AND updated_at > now() - interval '${SAVE_FAILED_BACKOFF_MINUTES} minutes') OR (failure LIKE '${PROVIDER_BLOCKED_FAILURE}%' AND updated_at > now() - interval '${PROVIDER_BLOCKED_BACKOFF_HOURS} hours'))))`;

// runtime_env_templates (docs/runtime/host-providers.md §8.2): which saved
// snapshot each environment's Run hosts start from, per pool. runtime-fleet
// is the only writer. One ready template per environment and pool; a newer
// one replaces the older, whose snapshot is then deleted at the provider.
// A template holds the cell of the base its setup host booted (`cellBase`):
// once the pool moves to another base it is no ready template, so Run hosts
// boot the new cell and the next build replaces it (migration 61).

export type TemplateState = 'building' | 'ready' | 'failed' | 'replaced';

export interface TemplateRow {
    organizationId: string;
    environmentId: string;
    poolId: string;
    fingerprint: string;
    name: string;
    state: TemplateState;
    /** The pool's cell base the template was built from; '' for a row from before migration 61. */
    cellBase: string;
    /** The key the build inputs name (host-providers.md §8.2.2); the fingerprint when absent (a row from before migration 64, or a first build of the key). */
    inputKey?: string;
    /** The provider's revision of the cell base template when the build started (migration 73); absent for a row from before or a provider that does not say. */
    baseRevision?: string;
}

/** The ready template of a key, as the freshness bound reads it (host-providers.md §8.2.2). */
export interface ReadyTemplate {
    /** The main commit its setup booted; null for a row from before migration 64. */
    mainSha: string | null;
    /** Milliseconds since it turned ready. */
    ageMs: number;
    /** Distinct main commits the rebuild pass has seen since `mainSha`. */
    commitsBehind: number;
    /** The revision of the cell base it was built from; null when unknown. */
    baseRevision: string | null;
}

type KeyOf = Pick<TemplateRow, 'organizationId' | 'environmentId' | 'poolId' | 'cellBase'> & { inputKey: string };

export interface BuildingTemplate extends Pick<TemplateRow, 'organizationId' | 'environmentId' | 'poolId' | 'fingerprint' | 'cellBase'> {
    setupHostId: string | null;
    /** ms since the row was last touched. */
    idleMs: number;
}

type TemplateKey = Pick<TemplateRow, 'organizationId' | 'environmentId' | 'poolId' | 'fingerprint'>;

export interface TemplateStore {
    find(organizationId: string, environmentId: string, poolId: string, fingerprint: string): Promise<TemplateRow | null>;
    /** The newest ready template built from `cellBase`, the pool's base now; one of another base is not served. */
    readyName(organizationId: string, environmentId: string, poolId: string, cellBase: string): Promise<string | null>;
    /** The cell base revision the newest ready template of this environment, pool and base was built from; null when none, or unknown. */
    readyBaseRevision(organizationId: string, environmentId: string, poolId: string, cellBase: string): Promise<string | null>;
    /**
     * Marks the template building on `setupHostId`, the setup host about to be created (written before it exists). A
     * ready row of another cell base is taken over too: its snapshot is kept as the one to delete once this one is promoted.
     * false: another build holds the row (building, not stale), or it is ready on this base; this one must not boot a host.
     */
    begin(t: Omit<TemplateRow, 'state'> & { setupHostId?: string }): Promise<boolean>;
    /** The ready template of this input key on the pool's cell base, with what the freshness bound needs; null when there is none. */
    readyOfKey(t: KeyOf): Promise<ReadyTemplate | null>;
    /**
     * A default-branch setup showed main at `sha` while the ready template of this key holds another main commit: counts it once
     * (the newest one seen is remembered), so `commitsBehind` is the number of main commits the template is behind.
     */
    noteMain(t: KeyOf, sha: string): Promise<void>;
    /** Whether a build of this key other than the ready one is under way, or failed after `failedAfter` (a watchdog-ended one never counts): a freshness rebuild is not started again. */
    refreshInFlight(t: KeyOf & { baseRevision?: string | null }, failedAfter: Date, setupAt?: Date): Promise<boolean>;
    /** The setup hosts of the templates building now (recently touched): the orphan pass spares them. */
    buildingSetupHosts(): Promise<string[]>;
    /** Ends the building row as failed; with `setupHostId`, only while the row still names that setup host. */
    fail(t: TemplateKey, reason: string, setupHostId?: string): Promise<{ stopped: number } | void>;
    /** Lets a fingerprint stopped by repeated failures (TEMPLATE_STOP_AFTER_FAILURES) be built again: the explicit retry. */
    releaseStopped(t: TemplateKey, cellBase: string): Promise<void>;
    /** Whether the row is still building on this setup host: false once the watchdog ended it or another build took it over. */
    stillBuilding(t: TemplateKey, setupHostId: string): Promise<boolean>;
    /** Marks this build's `building` row touched now: a build waiting for room in the provider's account is alive. */
    touch(t: TemplateKey, setupHostId: string): Promise<void>;
    /** Every template building now, with how long since its row was touched: what the rebuild pass's watchdog judges. */
    building(): Promise<BuildingTemplate[]>;
    /**
     * Ends the building row as failed with `reason`, only while it still names `setupHostId` (a build that took the row over since
     * is left alone). The reason starts with WATCHDOG_FAILURE_PREFIX, so `holds` does not back off from it.
     */
    failStale(t: TemplateKey, setupHostId: string | null, reason: string): Promise<boolean>;
    /**
     * Marks this template ready and every other ready one of its environment and pool replaced; the snapshots to delete (theirs, and the one this build took over).
     * `mainSha`: the main commit the template's setup booted, which the freshness bound counts from.
     */
    promote(t: TemplateKey, mainSha?: string): Promise<string[]>;
    /**
     * Marks replaced the ready templates an environment left on pools outside `poolIds`, the ones of the machine size it runs on now,
     * once one of those pools holds a newer ready one. No Run boots from them any more and no promotion on their own pool comes to
     * replace them, so each kept its snapshot, and its daily disk charge, for good. Returns how many.
     */
    retireOtherPools(organizationId: string, environmentId: string, poolIds: string[]): Promise<number>;
    /**
     * The failure text of the environment's newest build on this pool and cell base, when that build failed; null when it
     * is ready, replaced or building, or there is none. A build that started from the previous template marks its failure
     * (build-template.ts), so the next one can start from the cell base.
     */
    lastFailure(organizationId: string, environmentId: string, poolId: string, cellBase: string): Promise<string | null>;
    /**
     * Whether a build of the environment on this pool and cell base is under way: a `building` row touched within the takeover
     * bound (`begin`'s three hours; the watchdog ends an older one). A Run host waits for it (per-run-host.ts).
     */
    isBuilding(organizationId: string, environmentId: string, poolId: string, cellBase: string): Promise<boolean>;
    /**
     * The saved snapshots no template serves and none was seen deleted: a replaced template's whose delete failed, or one a
     * failed build may have saved. Only rows untouched for an hour, and never a name a ready or building row of any pool names
     * (a template's name has no pool in it), so a build that takes a row over is never cut under it. Also the names a purged
     * organization left (`runtime_snapshot_removals`, written by the purge before it deleted the template rows), once due and
     * under the same rule. At most `limit`.
     */
    strandedSnapshots(limit: number): Promise<string[]>;
    /** Whether a ready or building row of any pool names the snapshot: a template name carries no pool, so a retired one may still serve elsewhere. */
    nameInUse(name: string): Promise<boolean>;
    /**
     * Records that the snapshot is gone at the provider, on every replaced or failed row that names it, and ends a purged
     * organization's removal of that name (kept for one more removal when a build of it was in flight at the purge).
     */
    markSnapshotGone(name: string): Promise<void>;
    /** How many distinct snapshots the templates hold at the provider: served, being built, not yet seen deleted, or left by a purge. */
    savedSnapshots(): Promise<number>;
    /**
     * Whether this fingerprint needs no build now: a template ready or building on `cellBase` holds it, or its build failed after
     * `failedAfter`, or the provider's account refused it in the last PROVIDER_BLOCKED_BACKOFF_HOURS (a watchdog-ended build never backs off).
     * Also, on every pool and cell base, a stopped setup refusal of the environment newer than `setupAt` (the environment's last
     * setup finished; absent: any): SETUP_REFUSED_FAILURE. `baseRevision`: the cell base's revision now; a build that failed on
     * another revision of the base never backs off (null or absent: unknown, every failure counts).
     */
    holds(t: TemplateKey & { cellBase: string; baseRevision?: string | null }, failedAfter: Date, setupAt?: Date): Promise<boolean>;
}

export class PgTemplateStore implements TemplateStore {
    constructor(private readonly db: Pick<Pool, 'query'>) {}

    async find(organizationId: string, environmentId: string, poolId: string, fingerprint: string) {
        const x = (await this.db.query(`SELECT * FROM runtime.runtime_env_templates WHERE org_id = $1 AND environment_id = $2 AND pool_id = $3 AND fingerprint = $4`, [organizationId, environmentId, poolId, fingerprint])).rows[0];
        return x ? { organizationId: x.org_id, environmentId: x.environment_id, poolId: x.pool_id, fingerprint: x.fingerprint, name: x.snapshot_name, state: x.state, cellBase: x.cell_base ?? '', inputKey: x.input_key ?? x.fingerprint } : null;
    }

    async readyName(organizationId: string, environmentId: string, poolId: string, cellBase: string) {
        const r = await this.db.query(
            `SELECT snapshot_name FROM runtime.runtime_env_templates WHERE org_id = $1 AND environment_id = $2 AND pool_id = $3 AND state = 'ready' AND cell_base = $4 ORDER BY ready_at DESC LIMIT 1`,
            [organizationId, environmentId, poolId, cellBase],
        );
        return (r.rows[0]?.snapshot_name as string | undefined) ?? null;
    }

    async readyBaseRevision(organizationId: string, environmentId: string, poolId: string, cellBase: string) {
        const r = await this.db.query(
            `SELECT base_revision FROM runtime.runtime_env_templates WHERE org_id = $1 AND environment_id = $2 AND pool_id = $3 AND state = 'ready' AND cell_base = $4 ORDER BY ready_at DESC LIMIT 1`,
            [organizationId, environmentId, poolId, cellBase],
        );
        return (r.rows[0]?.base_revision as string | null | undefined) ?? null;
    }

    async begin(t: Omit<TemplateRow, 'state'> & { setupHostId?: string }) {
        const r = await this.db.query(
            `INSERT INTO runtime.runtime_env_templates (org_id, environment_id, pool_id, fingerprint, snapshot_name, state, setup_host_id, cell_base, input_key, base_revision) VALUES ($1, $2, $3, $4, $5, 'building', $6, $7, $8, $9)
             ON CONFLICT (org_id, environment_id, pool_id, fingerprint) DO UPDATE SET state = 'building', failure = NULL, snapshot_gone_at = NULL, setup_key = NULL, setup_requested_at = NULL, setup_host_id = EXCLUDED.setup_host_id,
                 snapshot_name = EXCLUDED.snapshot_name, cell_base = EXCLUDED.cell_base, input_key = EXCLUDED.input_key, base_revision = EXCLUDED.base_revision,
                 consecutive_failures = CASE WHEN runtime_env_templates.cell_base IS DISTINCT FROM EXCLUDED.cell_base OR (EXCLUDED.base_revision IS NOT NULL AND runtime_env_templates.base_revision IS DISTINCT FROM EXCLUDED.base_revision)
                     OR (runtime_env_templates.state = 'failed' AND coalesce(runtime_env_templates.failure, '') ~ '${STOPPED_PLATFORM_BAKE.source}') THEN 0 ELSE runtime_env_templates.consecutive_failures END,
                 retired_snapshot = CASE WHEN runtime_env_templates.state = 'ready' AND runtime_env_templates.snapshot_name <> EXCLUDED.snapshot_name THEN runtime_env_templates.snapshot_name ELSE runtime_env_templates.retired_snapshot END,
                 updated_at = now()
             WHERE runtime_env_templates.state IN ('failed', 'replaced')
                OR (runtime_env_templates.state = 'building' AND runtime_env_templates.updated_at < now() - interval '3 hours')
                OR (runtime_env_templates.state = 'ready' AND runtime_env_templates.cell_base IS DISTINCT FROM EXCLUDED.cell_base)
             RETURNING 1`,
            [t.organizationId, t.environmentId, t.poolId, t.fingerprint, t.name, t.setupHostId ?? null, t.cellBase, t.inputKey ?? t.fingerprint, t.baseRevision ?? null],
        );
        return (r.rowCount ?? 0) > 0;
    }

    async buildingSetupHosts() {
        // A build waits at most an hour for its bake (runtime-fleet.module.ts poll): an older building row is a dead
        // build, and its host is an orphan.
        const r = await this.db.query(
            `SELECT setup_host_id FROM runtime.runtime_env_templates WHERE state = 'building' AND setup_host_id IS NOT NULL AND updated_at > now() - interval '3 hours'`,
        );
        return r.rows.map((x: { setup_host_id: string }) => x.setup_host_id);
    }

    async fail(t: TemplateKey, reason: string, setupHostId?: string) {
        const counted = countsTowardStop(reason);
        const now = stopsAtOnce(reason);
        const r = await this.db.query(
            `UPDATE runtime.runtime_env_templates
                SET state = 'failed', updated_at = now(),
                    consecutive_failures = consecutive_failures + CASE WHEN $7 THEN 1 ELSE 0 END,
                    failure = CASE WHEN $7 AND ($8 OR consecutive_failures + 1 >= ${TEMPLATE_STOP_AFTER_FAILURES}) THEN '${RETRIES_STOPPED_PREFIX}:' || (consecutive_failures + 1) || ':' || $5 ELSE $5 END
              WHERE org_id = $1 AND environment_id = $2 AND pool_id = $3 AND fingerprint = $4 AND state = 'building' AND ($6::text IS NULL OR setup_host_id = $6)
              RETURNING consecutive_failures`,
            [t.organizationId, t.environmentId, t.poolId, t.fingerprint, reason, setupHostId ?? null, counted, now],
        );
        if (!r.rows[0]) return undefined;
        const n = Number(r.rows[0].consecutive_failures ?? 0);
        return counted && (now || n >= TEMPLATE_STOP_AFTER_FAILURES) ? { stopped: n } : undefined;
    }

    /** Whether a stopped setup refusal newer than `setupAt` holds the environment's builds on every pool (SETUP_REFUSED_HOLD). */
    private async setupRefused(organizationId: string, environmentId: string, setupAt?: Date): Promise<boolean> {
        const r = await this.db.query(SETUP_REFUSED_HOLD, [organizationId, environmentId, setupAt ?? null]);
        return r.rows.length > 0;
    }

    async releaseStopped(t: TemplateKey, cellBase: string) {
        await this.db.query(
            `UPDATE runtime.runtime_env_templates SET consecutive_failures = 0, updated_at = now() - interval '1 day'
              WHERE org_id = $1 AND environment_id = $2 AND pool_id = $3 AND fingerprint = $4 AND state = 'failed' AND cell_base = $5`,
            [t.organizationId, t.environmentId, t.poolId, t.fingerprint, cellBase],
        );
    }

    async stillBuilding(t: TemplateKey, setupHostId: string) {
        const r = await this.db.query(
            `SELECT 1 FROM runtime.runtime_env_templates WHERE org_id = $1 AND environment_id = $2 AND pool_id = $3 AND fingerprint = $4 AND state = 'building' AND setup_host_id = $5`,
            [t.organizationId, t.environmentId, t.poolId, t.fingerprint, setupHostId],
        );
        return r.rows.length > 0;
    }

    /** Marks a building row alive (its setup host's build still holds it): a build queued for room is not a dead one. */
    async touch(t: TemplateKey, setupHostId: string) {
        await this.db.query(
            `UPDATE runtime.runtime_env_templates SET updated_at = now() WHERE org_id = $1 AND environment_id = $2 AND pool_id = $3 AND fingerprint = $4 AND state = 'building' AND setup_host_id = $5`,
            [t.organizationId, t.environmentId, t.poolId, t.fingerprint, setupHostId],
        );
    }
    async building() {
        const r = await this.db.query(
            `SELECT org_id, environment_id, pool_id, fingerprint, cell_base, setup_host_id, (extract(epoch FROM (now() - updated_at)) * 1000)::bigint AS idle_ms FROM runtime.runtime_env_templates WHERE state = 'building'`,
        );
        return r.rows.map((x) => ({ organizationId: x.org_id, environmentId: x.environment_id, poolId: x.pool_id, fingerprint: x.fingerprint, cellBase: x.cell_base ?? '', setupHostId: x.setup_host_id ?? null, idleMs: Number(x.idle_ms) }));
    }

    async failStale(t: TemplateKey, setupHostId: string | null, reason: string) {
        const r = await this.db.query(
            `UPDATE runtime.runtime_env_templates SET state = 'failed', failure = $6, updated_at = now() WHERE org_id = $1 AND environment_id = $2 AND pool_id = $3 AND fingerprint = $4 AND state = 'building' AND setup_host_id IS NOT DISTINCT FROM $5`,
            [t.organizationId, t.environmentId, t.poolId, t.fingerprint, setupHostId, `${WATCHDOG_FAILURE_PREFIX}${reason}`],
        );
        return (r.rowCount ?? 0) > 0;
    }

    async lastFailure(organizationId: string, environmentId: string, poolId: string, cellBase: string) {
        const r = await this.db.query(
            `SELECT state, failure FROM runtime.runtime_env_templates WHERE org_id = $1 AND environment_id = $2 AND pool_id = $3 AND cell_base = $4 AND state IN ('failed', 'ready', 'replaced') ORDER BY updated_at DESC LIMIT 1`,
            [organizationId, environmentId, poolId, cellBase],
        );
        const row = r.rows[0] as { state: string; failure: string | null } | undefined;
        return row?.state === 'failed' ? (row.failure ?? '') : null;
    }

    async isBuilding(organizationId: string, environmentId: string, poolId: string, cellBase: string) {
        const r = await this.db.query(
            `SELECT 1 FROM runtime.runtime_env_templates WHERE org_id = $1 AND environment_id = $2 AND pool_id = $3 AND cell_base = $4 AND state = 'building' AND updated_at > now() - interval '3 hours' LIMIT 1`,
            [organizationId, environmentId, poolId, cellBase],
        );
        return (r.rowCount ?? 0) > 0;
    }

    async strandedSnapshots(limit: number) {
        // A purged organization's names first: nothing but their queue row finds them.
        const r = await this.db.query(
            `SELECT s.snapshot_name FROM (
                SELECT q.snapshot_name, 0 AS rank FROM runtime.runtime_snapshot_removals q WHERE q.remove_after <= now()
                UNION
                SELECT t.snapshot_name, 1 AS rank FROM runtime.runtime_env_templates t
                 WHERE t.state IN ('replaced', 'failed') AND t.snapshot_gone_at IS NULL AND t.updated_at < now() - interval '1 hour'
                UNION
                -- What a build on a new cell base took over, when that build failed: its row no longer names it as its own.
                SELECT t.retired_snapshot, 1 AS rank FROM runtime.runtime_env_templates t
                 WHERE t.state = 'failed' AND t.retired_snapshot IS NOT NULL AND t.updated_at < now() - interval '1 hour'
             ) s
              WHERE NOT EXISTS (SELECT 1 FROM runtime.runtime_env_templates o WHERE o.snapshot_name = s.snapshot_name AND o.state IN ('ready', 'building'))
              GROUP BY s.snapshot_name ORDER BY min(s.rank), s.snapshot_name
              LIMIT $1`,
            [limit],
        );
        return r.rows.map((x: { snapshot_name: string }) => x.snapshot_name);
    }

    async nameInUse(name: string) {
        const r = await this.db.query(`SELECT 1 FROM runtime.runtime_env_templates WHERE snapshot_name = $1 AND state IN ('ready', 'building') LIMIT 1`, [name]);
        return r.rows.length > 0;
    }

    async markSnapshotGone(name: string) {
        await this.db.query(`UPDATE runtime.runtime_env_templates SET snapshot_gone_at = now() WHERE snapshot_name = $1 AND state IN ('replaced', 'failed') AND snapshot_gone_at IS NULL`, [name]);
        await this.db.query(`UPDATE runtime.runtime_env_templates SET retired_snapshot = NULL WHERE retired_snapshot = $1 AND state <> 'building'`, [name]);
        // One statement, one snapshot: a row with again_at is moved to its second removal, any other is done.
        await this.db.query(
            `WITH again AS (UPDATE runtime.runtime_snapshot_removals SET remove_after = again_at, again_at = NULL WHERE snapshot_name = $1 AND again_at IS NOT NULL RETURNING 1)
             DELETE FROM runtime.runtime_snapshot_removals WHERE snapshot_name = $1 AND again_at IS NULL AND NOT EXISTS (SELECT 1 FROM again)`,
            [name],
        );
    }

    async savedSnapshots() {
        const r = await this.db.query(
            `SELECT count(DISTINCT s.snapshot_name)::int AS n FROM (
                SELECT snapshot_name FROM runtime.runtime_env_templates WHERE state IN ('ready', 'building') OR (state IN ('replaced', 'failed') AND snapshot_gone_at IS NULL)
                UNION ALL
                SELECT snapshot_name FROM runtime.runtime_snapshot_removals
             ) s`,
        );
        return Number(r.rows[0]?.n ?? 0);
    }

    async holds(t: TemplateKey & { cellBase: string; baseRevision?: string | null }, failedAfter: Date, setupAt?: Date) {
        if (await this.setupRefused(t.organizationId, t.environmentId, setupAt)) return true;
        const r = await this.db.query(
            `SELECT 1 FROM runtime.runtime_env_templates WHERE org_id = $1 AND environment_id = $2 AND pool_id = $3 AND COALESCE(input_key, fingerprint) = $4
               AND ((state = 'ready' AND cell_base = $6) OR (state = 'building' AND cell_base = $6 AND updated_at > now() - interval '3 hours') OR ${BACKS_OFF}) LIMIT 1`,
            [t.organizationId, t.environmentId, t.poolId, t.fingerprint, failedAfter, t.cellBase, t.baseRevision ?? null],
        );
        return r.rows.length > 0;
    }

    async readyOfKey(t: KeyOf) {
        const r = await this.db.query(
            `SELECT main_sha, main_commits_behind, base_revision, (extract(epoch FROM (now() - ready_at)) * 1000)::bigint AS age_ms FROM runtime.runtime_env_templates
              WHERE org_id = $1 AND environment_id = $2 AND pool_id = $3 AND COALESCE(input_key, fingerprint) = $4 AND state = 'ready' AND cell_base = $5 AND ready_at IS NOT NULL
              ORDER BY ready_at DESC LIMIT 1`,
            [t.organizationId, t.environmentId, t.poolId, t.inputKey, t.cellBase],
        );
        const x = r.rows[0];
        return x ? { mainSha: (x.main_sha as string | null) ?? null, ageMs: Number(x.age_ms), commitsBehind: Number(x.main_commits_behind), baseRevision: (x.base_revision as string | null) ?? null } : null;
    }

    async noteMain(t: KeyOf, sha: string) {
        await this.db.query(
            `UPDATE runtime.runtime_env_templates SET main_seen_sha = $6, main_commits_behind = main_commits_behind + 1
              WHERE org_id = $1 AND environment_id = $2 AND pool_id = $3 AND COALESCE(input_key, fingerprint) = $4 AND state = 'ready' AND cell_base = $5
                AND main_sha IS DISTINCT FROM $6 AND main_seen_sha IS DISTINCT FROM $6`,
            [t.organizationId, t.environmentId, t.poolId, t.inputKey, t.cellBase, sha],
        );
    }

    async refreshInFlight(t: KeyOf & { baseRevision?: string | null }, failedAfter: Date, setupAt?: Date) {
        if (await this.setupRefused(t.organizationId, t.environmentId, setupAt)) return true;
        const r = await this.db.query(
            `SELECT 1 FROM runtime.runtime_env_templates WHERE org_id = $1 AND environment_id = $2 AND pool_id = $3 AND COALESCE(input_key, fingerprint) = $4
               AND ((state = 'building' AND cell_base = $6 AND updated_at > now() - interval '3 hours') OR ${BACKS_OFF}) LIMIT 1`,
            [t.organizationId, t.environmentId, t.poolId, t.inputKey, failedAfter, t.cellBase, t.baseRevision ?? null],
        );
        return r.rows.length > 0;
    }

    async promote(t: TemplateKey, mainSha?: string) {
        // The snapshot of the other base this build took over (begin) goes with the replaced ones. No row names it from here on, so the
        // same statement queues it: a delete the caller defers (an adopted host) or the provider refuses is still made.
        const own = await this.db.query(
            `WITH own AS (UPDATE runtime.runtime_env_templates n SET state = 'ready', ready_at = now(), updated_at = now(), retired_snapshot = NULL, consecutive_failures = 0,
                    main_sha = $5, main_seen_sha = $5, main_commits_behind = 0
               FROM runtime.runtime_env_templates o
              WHERE n.org_id = $1 AND n.environment_id = $2 AND n.pool_id = $3 AND n.fingerprint = $4
                AND o.org_id = n.org_id AND o.environment_id = n.environment_id AND o.pool_id = n.pool_id AND o.fingerprint = n.fingerprint
              RETURNING o.retired_snapshot),
             queued AS (INSERT INTO runtime.runtime_snapshot_removals (snapshot_name, remove_after)
                SELECT retired_snapshot, now() + interval '1 hour' FROM own WHERE retired_snapshot IS NOT NULL ON CONFLICT (snapshot_name) DO NOTHING)
             SELECT retired_snapshot FROM own`,
            [t.organizationId, t.environmentId, t.poolId, t.fingerprint, mainSha ?? null],
        );
        const retired = (own.rows[0]?.retired_snapshot as string | null | undefined) ?? null;
        const r = await this.db.query(
            `UPDATE runtime.runtime_env_templates SET state = 'replaced', replaced_at = now(), updated_at = now()
              WHERE org_id = $1 AND environment_id = $2 AND pool_id = $3 AND fingerprint <> $4 AND state = 'ready' RETURNING snapshot_name`,
            [t.organizationId, t.environmentId, t.poolId, t.fingerprint],
        );
        return [...r.rows.map((x) => x.snapshot_name as string), ...(retired ? [retired] : [])];
    }

    async retireOtherPools(organizationId: string, environmentId: string, poolIds: string[]) {
        const r = await this.db.query(
            `UPDATE runtime.runtime_env_templates o SET state = 'replaced', replaced_at = now(), updated_at = now()
              WHERE o.org_id = $1 AND o.environment_id = $2 AND o.state = 'ready' AND o.pool_id <> ALL($3::text[])
                AND EXISTS (SELECT 1 FROM runtime.runtime_env_templates n
                             WHERE n.org_id = o.org_id AND n.environment_id = o.environment_id AND n.state = 'ready'
                               AND n.pool_id = ANY($3::text[]) AND n.ready_at > o.ready_at)`,
            [organizationId, environmentId, poolIds],
        );
        return r.rowCount ?? 0;
    }
}

/** What a Run host starts from: the environment's ready template on that pool. */
export class StoreTemplateResolver implements TemplateResolver {
    constructor(private readonly store: Pick<TemplateStore, 'readyName' | 'isBuilding' | 'lastFailure'>) {}

    async resolve(req: { organizationId: string; environmentId: string | null; poolId: string; cellBase?: string }) {
        return req.environmentId ? this.store.readyName(req.organizationId, req.environmentId, req.poolId, req.cellBase ?? '') : null;
    }

    peek(req: { organizationId: string; environmentId: string | null; poolId: string; cellBase?: string }) {
        return this.resolve(req);
    }

    async build(req: { organizationId: string; environmentId: string | null; poolId: string; cellBase?: string }) {
        if (!req.environmentId) return null;
        const cellBase = req.cellBase ?? '';
        if (await this.store.isBuilding(req.organizationId, req.environmentId, req.poolId, cellBase)) return 'building' as const;
        const failure = await this.store.lastFailure(req.organizationId, req.environmentId, req.poolId, cellBase);
        return failure === null ? null : { failed: failure };
    }
}
