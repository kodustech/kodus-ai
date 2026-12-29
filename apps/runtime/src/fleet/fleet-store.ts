import { createHash } from 'crypto';

import type { Pool } from 'pg';

import { FIRST_PASS_SUITE_KEY_PATTERN } from '@libs/runtime/fleet/warm-host';
import { PR_IMAGE_PUSH_HOLD_MS } from '@libs/runtime/fleet/image-store';
import { HostPoolSchema, type HostPool } from '@libs/runtime/fleet/pool';
import { LIVE_CLAIM_STATES } from '@libs/runtime/contracts/enums';
import { TERMINAL_STATES } from '@libs/runtime/run/run-state';
import { DIAGNOSIS_HOST_FAILURES } from '@libs/runtime/run/host-failure-words';
import { PREVIEW_HOST_KEY_PATTERN } from '@libs/runtime/placement/candidate-pools';

// What runtime-fleet reads and writes in the Runtime database
// (docs/runtime/host-providers.md §5.2): pools (status only; the spec is
// applied), hosts and their events, and the answer to the worker's demand.
// It reads cells, sessions and claims; it never writes them (the hub does).

export const HOST_STATES = ['requested', 'provisioning', 'bootstrapping', 'ready', 'draining', 'terminating', 'terminated', 'failed'] as const;
export type HostState = (typeof HOST_STATES)[number];

/** Why a host moved: a closed set, as claims have ClaimReason. */
export const HOST_REASONS = ['demand', 'created', 'running', 'registered', 'served', 'expired', 'abandoned', 'failed', 'destroyed', 'orphan', 'bound'] as const;
export type HostReason = (typeof HOST_REASONS)[number];

/** Why a host could not serve its Run: what the Run's blocker names (host_unavailable). One list with the words users read. */
export const HOST_FAILURES = DIAGNOSIS_HOST_FAILURES;
export type HostFailure = (typeof HOST_FAILURES)[number];

export interface StoredPool {
    poolId: string;
    pool: HostPool;
    status: PoolStatus;
}

export interface PoolStatus {
    scalable?: boolean;
    consecutiveFailures?: number;
    lastFailureAt?: string;
    lastError?: string;
    reason?: string;
    /** What one host of the pool's class holds, from the provider adapter: placement splits a Run's sides across hosts when the pair does not fit one. */
    hostClass?: { memoryMb: number; cpus: number };
    /** The hosts of the pool's class the provider account holds awake at once (agent37: its memory limit over one host's memory); null: no limit. */
    maxHosts?: number | null;
}

export interface Demand {
    poolId: string;
    boundKey: string;
    organizationId: string;
    environmentId: string | null;
    runId: string | null;
    hostId: string | null;
}

export interface HostRow {
    hostId: string;
    poolId: string;
    provider: string;
    providerId: string | null;
    state: HostState;
    boundKey: string | null;
    organizationId: string | null;
    /** The cell base the provider made the machine from (the pool's, read by its per-run workflow); absent: not recorded or none. */
    cellBase?: string | null;
}

/** What went wrong on a host, read before it is destroyed: the claims that ran on it and why its logs are worth keeping. */
export interface HostTrouble {
    /** Every claim on the host's cell (newest last, at most 200). */
    claimIds: string[];
    /**
     * Empty on a clean host. `run_probe_inconclusive`: a Run one of its claims served has an inconclusive probe in its report,
     * which is where a round the cell answered with no probe result (transport_lost, a browser round it could not play) lands
     * (gate rule 5), with every claim released cleanly.
     */
    reasons: Array<'claim_blocked' | 'claim_failed' | 'workload_state_blocker' | 'pr_image_failed' | 'run_probe_inconclusive'>;
}

export interface FleetStore {
    /** Pools a controller drives (provider not static) whose spec parses; a spec that does not is skipped and named. */
    controlledPools(): Promise<{ pools: StoredPool[]; invalid: string[] }>;
    pool(poolId: string): Promise<StoredPool | null>;
    setPoolStatus(poolId: string, status: PoolStatus): Promise<void>;
    /** One host failed (or served): the breaker's count, reset by a host that registered. */
    recordPoolOutcome(poolId: string, outcome: { ok: true } | { ok: false; reason: string }): Promise<void>;
    /** Demand that is live (not expired) and not failed. */
    openDemand(poolId: string): Promise<Demand[]>;
    /** The organizations and environments whose Runs asked this pool for a host within `withinMs` (warm hosts are kept for these only). */
    recentEnvironments(poolId: string, withinMs: number): Promise<Array<{ organizationId: string; environmentId: string }>>;
    /**
     * Moves a host's bound key from `from` to `to`, once, and only while the host is `ready` (registered, never moved on):
     * the arbiter between a Run taking a warm host and the host's idle expiry. False when it did not move.
     */
    rebindHost(hostId: string, from: string, to: string): Promise<boolean>;
    /** Ends a warm host nobody took: `ready` and still bound to `boundKey` becomes `terminating`; false when a Run took it first. */
    expireWarmHost(hostId: string, boundKey: string): Promise<boolean>;
    /** Binds a demand to its host once; false when another replica already did. */
    claimDemand(poolId: string, boundKey: string, hostId: string): Promise<boolean>;
    /** Moves the demand from the host it names to another, only while it still names `fromHostId`: one replica wins. */
    rebindDemand(poolId: string, boundKey: string, fromHostId: string, toHostId: string): Promise<boolean>;
    /** Whether the Run still asks for its host (its demand not expired). */
    demandLive(poolId: string, boundKey: string): Promise<boolean>;
    failDemand(poolId: string, boundKey: string, failure: HostFailure): Promise<void>;
    /** Inserts the host row before any provider call; a second insert of the same host is a no-op. */
    insertHost(h: Omit<HostRow, 'state' | 'providerId'> & { usdPerHour?: number }): Promise<void>;
    host(hostId: string): Promise<HostRow | null>;
    /** Moves a host and records the event; never moves a terminated one. `cellBase`: the base the machine was made from (written with `created`). */
    moveHost(hostId: string, to: HostState, reason: HostReason, patch?: { providerId?: string; lastError?: string; cellBase?: string }): Promise<void>;
    liveHosts(poolId?: string): Promise<HostRow[]>;
    /** The cell a fleet host registered and whether it is connected now. */
    hostCell(hostId: string): Promise<{ cellId: string; connected: boolean } | null>;
    /** Live claims on the host's cell. */
    liveClaimsOnHost(hostId: string): Promise<number>;
    /**
     * Whether a template build holds the host (§8.2.4): a `building` row of `runtime_env_templates` names it as its setup host. The
     * host's per-run workflow keeps it up while this is true; the row ends (ready, failed, or the watchdog's) and the workflow ends the host.
     */
    templateBuildOnHost(hostId: string): Promise<boolean>;
    /**
     * Whether a host bound to this key is still up and could serve (not terminating, terminated or failed): an environment setup's own host.
     * `provider`: only a host of that provider counts (a setup host of a pool the build cannot adopt is never waited for).
     */
    hostLiveForBoundKey(boundKey: string, provider?: string): Promise<boolean>;
    /**
     * PR image pushes still running from the host's cell: a pending PR image whose builder claim on this host was released after
     * its boot, within the hub's push hold (PR_IMAGE_PUSH_HOLD_MS). The cell pushes after the release, so a host destroyed then
     * ends the push and every suite shard waiting for that image.
     */
    prPushesOnHost(hostId: string): Promise<number>;
    /**
     * Whether a Run is waiting for a host in this pool: a live demand (not expired, not failed) of a Run key (`run:`) that no host
     * was made for. Per-run hosts are never rebound, so such a Run gets room only when a host of the pool ends.
     */
    runWaitingForRoom(poolId: string): Promise<boolean>;
    /**
     * Ends the pending PR image pushes `prPushesOnHost` counts for this host (state `failed`, `reason`), so the suite shards that
     * wait for the image stop at once instead of at the end of the hold. Written here and not by the hub on purpose: the push dies
     * with the host this fleet destroys next, and the hub's sweep would only fail it when the hold ends. Returns how many ended.
     */
    abandonPrPushesOnHost(hostId: string, reason: string): Promise<number>;
    /**
     * Whether the Run or suite run the host's bound key names (`run:<org>/<run>[/<side>]`, `suite:<org>/<suiteRun>/<shard>`)
     * ended at least `graceMs` ago, and no claim on the host is held for diagnosis (its machines are evidence). A key of any
     * other kind (a setup, a template) is never ended here. Read-only: it only lets the fleet stop keeping a host for claims
     * nobody released.
     */
    consumerEnded(hostId: string, boundKey: string, graceMs: number): Promise<boolean>;
    /**
     * Whether something went wrong on the host: a claim on its cell ended blocked or failed, a `workload_state` blocker row, or a
     * PR image whose builder claim ran on it ended failed. `reasons` is empty for a clean host. Read-only.
     */
    hostTrouble(hostId: string): Promise<HostTrouble>;
}

/**
 * The host a Run's demand on a pool gets: derived, so every replica and every retry names the same host. `after`: the host it
 * replaces, when the first one ended while its Run still asks (each replacement gets its own id, its own row and workflow).
 */
export const fleetHostId = (poolId: string, boundKey: string, after?: string) =>
    `host-${createHash('sha256').update(after ? `${poolId}\n${boundKey}\n${after}` : `${poolId}\n${boundKey}`).digest('hex').slice(0, 24)}`;

export class PgFleetStore implements FleetStore {
    constructor(private readonly db: Pick<Pool, 'query'>) {}

    async controlledPools() {
        const rows = (await this.db.query(`SELECT pool_id, spec, status FROM runtime.runtime_host_pools WHERE provider <> 'static' ORDER BY pool_id`)).rows;
        const pools: StoredPool[] = [];
        const invalid: string[] = [];
        for (const r of rows) {
            const parsed = HostPoolSchema.safeParse(r.spec);
            if (parsed.success) pools.push({ poolId: r.pool_id, pool: parsed.data, status: r.status ?? {} });
            else invalid.push(r.pool_id);
        }
        return { pools, invalid };
    }

    async pool(poolId: string) {
        const r = (await this.db.query(`SELECT pool_id, spec, status FROM runtime.runtime_host_pools WHERE pool_id = $1`, [poolId])).rows[0];
        const parsed = r ? HostPoolSchema.safeParse(r.spec) : undefined;
        return r && parsed?.success ? { poolId: r.pool_id, pool: parsed.data, status: r.status ?? {} } : null;
    }

    async setPoolStatus(poolId: string, status: PoolStatus) {
        // The reconcile's view replaces the last one: a reason it no longer gives is dropped, so a pool taking hosts again
        // does not keep saying why it would not. The failure counters (recordPoolOutcome) are kept.
        await this.db.query(`UPDATE runtime.runtime_host_pools SET status = (status - 'reason') || $2::jsonb, updated_at = now() WHERE pool_id = $1`, [poolId, JSON.stringify(status)]);
    }

    async recordPoolOutcome(poolId: string, outcome: { ok: true } | { ok: false; reason: string }) {
        if (outcome.ok === true) {
            await this.db.query(`UPDATE runtime.runtime_host_pools SET status = status || '{"consecutiveFailures": 0}'::jsonb, updated_at = now() WHERE pool_id = $1`, [poolId]);
            return;
        }
        const reason = outcome.ok === false ? outcome.reason : 'failed';
        await this.db.query(
            `UPDATE runtime.runtime_host_pools SET status = status || jsonb_build_object('consecutiveFailures', COALESCE((status->>'consecutiveFailures')::int, 0) + 1,
               'lastFailureAt', to_jsonb(now()), 'lastError', $2::text), updated_at = now() WHERE pool_id = $1`,
            [poolId, reason],
        );
    }

    /** When the newest demand still without a host was made; null: every demand has one. The fleet reads it to run a pass at once (FleetReconciler). */
    async newestOpenDemand(): Promise<string | null> {
        const r = await this.db.query(`SELECT max(since)::text AS at FROM runtime.runtime_pool_demand WHERE host_id IS NULL AND failed_at IS NULL AND expires_at > now()`);
        return (r.rows[0]?.at as string | null | undefined) ?? null;
    }

    async openDemand(poolId: string) {
        const r = await this.db.query(
            `SELECT pool_id, bound_key, organization_id, environment_id, run_id, host_id FROM runtime.runtime_pool_demand
              WHERE pool_id = $1 AND failed_at IS NULL AND expires_at > now() ORDER BY since LIMIT 500`,
            [poolId],
        );
        return r.rows.map((x) => ({ poolId: x.pool_id, boundKey: x.bound_key, organizationId: x.organization_id, environmentId: x.environment_id, runId: x.run_id, hostId: x.host_id }));
    }

    async recentEnvironments(poolId: string, withinMs: number) {
        const r = await this.db.query(
            `SELECT DISTINCT organization_id, environment_id FROM runtime.runtime_pool_demand
              WHERE pool_id = $1 AND environment_id IS NOT NULL AND ((bound_key LIKE 'run:%' AND bound_key !~ $4) OR bound_key ~ $3) AND since > now() - ($2::double precision * interval '1 millisecond')
              ORDER BY organization_id, environment_id LIMIT 200`,
            [poolId, withinMs, FIRST_PASS_SUITE_KEY_PATTERN, PREVIEW_HOST_KEY_PATTERN],
        );
        return r.rows.map((x) => ({ organizationId: x.organization_id as string, environmentId: x.environment_id as string }));
    }

    async rebindHost(hostId: string, from: string, to: string) {
        const r = await this.db.query(`UPDATE runtime.runtime_hosts SET bound_key = $3, updated_at = now() WHERE host_id = $1 AND bound_key = $2 AND state = 'ready' RETURNING pool_id`, [hostId, from, to]);
        if (r.rowCount !== 1) return false;
        await this.event(hostId, r.rows[0].pool_id, 'ready', 'ready', 'bound', to);
        return true;
    }

    async expireWarmHost(hostId: string, boundKey: string) {
        const r = await this.db.query(`UPDATE runtime.runtime_hosts SET state = 'terminating', updated_at = now() WHERE host_id = $1 AND bound_key = $2 AND state = 'ready' RETURNING pool_id`, [hostId, boundKey]);
        if (r.rowCount !== 1) return false;
        await this.event(hostId, r.rows[0].pool_id, 'ready', 'terminating', 'expired');
        return true;
    }

    async claimDemand(poolId: string, boundKey: string, hostId: string) {
        const r = await this.db.query(`UPDATE runtime.runtime_pool_demand SET host_id = $3 WHERE pool_id = $1 AND bound_key = $2 AND host_id IS NULL`, [poolId, boundKey, hostId]);
        return r.rowCount === 1;
    }

    async rebindDemand(poolId: string, boundKey: string, fromHostId: string, toHostId: string) {
        const r = await this.db.query(`UPDATE runtime.runtime_pool_demand SET host_id = $4 WHERE pool_id = $1 AND bound_key = $2 AND host_id = $3`, [poolId, boundKey, fromHostId, toHostId]);
        return r.rowCount === 1;
    }

    async demandLive(poolId: string, boundKey: string) {
        const r = await this.db.query(`SELECT 1 FROM runtime.runtime_pool_demand WHERE pool_id = $1 AND bound_key = $2 AND failed_at IS NULL AND expires_at > now()`, [poolId, boundKey]);
        return (r.rowCount ?? 0) > 0;
    }

    async failDemand(poolId: string, boundKey: string, failure: HostFailure) {
        await this.db.query(`UPDATE runtime.runtime_pool_demand SET failed_at = COALESCE(failed_at, now()), failure = COALESCE(failure, $3) WHERE pool_id = $1 AND bound_key = $2`, [poolId, boundKey, failure]);
    }

    async insertHost(h: Omit<HostRow, 'state' | 'providerId'> & { usdPerHour?: number }) {
        const r = await this.db.query(
            `INSERT INTO runtime.runtime_hosts (host_id, pool_id, provider, state, bound_key, organization_id, usd_per_hour) VALUES ($1, $2, $3, 'requested', $4, $5, $6) ON CONFLICT DO NOTHING`,
            [h.hostId, h.poolId, h.provider, h.boundKey, h.organizationId, h.usdPerHour ?? null],
        );
        if (r.rowCount === 1) await this.event(h.hostId, h.poolId, null, 'requested', 'demand');
    }

    async host(hostId: string) {
        const x = (await this.db.query(`SELECT * FROM runtime.runtime_hosts WHERE host_id = $1`, [hostId])).rows[0];
        return x ? rowOf(x) : null;
    }

    async moveHost(hostId: string, to: HostState, reason: HostReason, patch: { providerId?: string; lastError?: string; cellBase?: string } = {}) {
        const r = await this.db.query(
            `WITH prev AS (SELECT host_id, pool_id, state FROM runtime.runtime_hosts WHERE host_id = $1 FOR UPDATE)
             UPDATE runtime.runtime_hosts h SET state = $2, provider_id = COALESCE($3, h.provider_id), last_error = COALESCE($4, h.last_error), cell_base = COALESCE($5, h.cell_base), updated_at = now(),
               ready_at = CASE WHEN $2 = 'ready' THEN COALESCE(h.ready_at, now()) ELSE h.ready_at END,
               terminated_at = CASE WHEN $2 = 'terminated' THEN now() ELSE h.terminated_at END
              FROM prev WHERE h.host_id = prev.host_id AND prev.state <> 'terminated' AND prev.state IS DISTINCT FROM $2
             RETURNING prev.pool_id, prev.state AS from_state`,
            [hostId, to, patch.providerId ?? null, patch.lastError ?? null, patch.cellBase ?? null],
        );
        const moved = r.rows[0];
        if (moved) await this.event(hostId, moved.pool_id, moved.from_state, to, reason, patch.lastError);
    }

    async liveHosts(poolId?: string) {
        const r = await this.db.query(`SELECT * FROM runtime.runtime_hosts WHERE state <> 'terminated' AND ($1::text IS NULL OR pool_id = $1) ORDER BY created_at`, [poolId ?? null]);
        return r.rows.map(rowOf);
    }

    async hostCell(hostId: string) {
        const r = await this.db.query(
            `SELECT c.cell_id, (s.cell_id IS NOT NULL AND s.disconnected_at IS NULL AND s.last_heartbeat_at > now() - interval '30 seconds') AS connected
               FROM runtime.runtime_cells c LEFT JOIN runtime.runtime_cell_sessions s ON s.cell_id = c.cell_id
              WHERE c.host_id = $1 AND c.status <> 'revoked' LIMIT 1`,
            [hostId],
        );
        return r.rows[0] ? { cellId: r.rows[0].cell_id as string, connected: r.rows[0].connected === true } : null;
    }

    async liveClaimsOnHost(hostId: string) {
        const r = await this.db.query(
            `SELECT count(*)::int AS n FROM runtime.runtime_claims k JOIN runtime.runtime_cells c ON c.cell_id = k.cell_id
              WHERE c.host_id = $1 AND k.released_at IS NULL AND k.state = ANY($2::text[]) AND k.hard_expires_at > now()`,
            [hostId, [...LIVE_CLAIM_STATES]],
        );
        return Number(r.rows[0]?.n ?? 0);
    }

    async templateBuildOnHost(hostId: string) {
        const r = await this.db.query(`SELECT EXISTS (SELECT 1 FROM runtime.runtime_env_templates WHERE setup_host_id = $1 AND state = 'building') AS building`, [hostId]);
        return r.rows[0]?.building === true;
    }

    async hostLiveForBoundKey(boundKey: string, provider?: string) {
        const r = await this.db.query(`SELECT EXISTS (SELECT 1 FROM runtime.runtime_hosts WHERE bound_key = $1 AND ($2::text IS NULL OR provider = $2) AND state IN ('requested', 'provisioning', 'bootstrapping', 'ready')) AS live`, [boundKey, provider ?? null]);
        return r.rows[0]?.live === true;
    }

    async prPushesOnHost(hostId: string) {
        const r = await this.db.query(
            `SELECT count(*)::int AS n FROM runtime.runtime_pr_images p
               JOIN runtime.runtime_claims k ON k.claim_id = p.builder_claim
               JOIN runtime.runtime_cells c ON c.cell_id = k.cell_id
              WHERE c.host_id = $1 AND p.state = 'pending' AND p.expires_at > now()
                AND k.state = 'released' AND k.ready_at IS NOT NULL
                AND COALESCE(k.released_at, k.state_changed_at) > now() - ($2::double precision * interval '1 millisecond')`,
            [hostId, PR_IMAGE_PUSH_HOLD_MS],
        );
        return Number(r.rows[0]?.n ?? 0);
    }

    async runWaitingForRoom(poolId: string) {
        const r = await this.db.query(
            `SELECT EXISTS (SELECT 1 FROM runtime.runtime_pool_demand WHERE pool_id = $1 AND bound_key LIKE 'run:%' AND bound_key !~ $2 AND host_id IS NULL AND failed_at IS NULL AND expires_at > now()) AS waiting`,
            [poolId, PREVIEW_HOST_KEY_PATTERN],
        );
        return r.rows[0]?.waiting === true;
    }

    async abandonPrPushesOnHost(hostId: string, reason: string) {
        const r = await this.db.query(
            `UPDATE runtime.runtime_pr_images p SET state = 'failed', reason = $3
              WHERE p.state = 'pending' AND p.expires_at > now()
                AND p.builder_claim IN (
                    SELECT k.claim_id FROM runtime.runtime_claims k JOIN runtime.runtime_cells c ON c.cell_id = k.cell_id
                     WHERE c.host_id = $1 AND k.state = 'released' AND k.ready_at IS NOT NULL
                       AND COALESCE(k.released_at, k.state_changed_at) > now() - ($2::double precision * interval '1 millisecond'))`,
            [hostId, PR_IMAGE_PUSH_HOLD_MS, reason],
        );
        return r.rowCount ?? 0;
    }

    async consumerEnded(hostId: string, boundKey: string, graceMs: number) {
        const [kind, rest] = [boundKey.slice(0, boundKey.indexOf(':')), boundKey.slice(boundKey.indexOf(':') + 1)];
        const [organizationId, consumerId] = rest.split('/');
        if (!organizationId || !consumerId) return false;
        const ago = `now() - ($3::double precision * interval '1 millisecond')`;
        const ended =
            kind === 'run'
                ? { sql: `SELECT 1 FROM runtime.runtime_runs WHERE run_id = $2 AND organization_id = $1 AND state = ANY($5::text[]) AND COALESCE(finished_at, updated_at) < ${ago}`, extra: [[...TERMINAL_STATES]] }
                : kind === 'suite'
                  ? { sql: `SELECT 1 FROM runtime.runtime_suite_runs WHERE suite_run_id = $2 AND organization_id = $1 AND finished_at IS NOT NULL AND finished_at < ${ago}`, extra: [] }
                  : undefined;
        if (!ended) return false;
        const r = await this.db.query(
            `SELECT EXISTS (${ended.sql}) AND NOT EXISTS (
                SELECT 1 FROM runtime.runtime_claims k JOIN runtime.runtime_cells c ON c.cell_id = k.cell_id
                 WHERE c.host_id = $4 AND k.released_at IS NULL AND k.state = 'held' AND k.hard_expires_at > now()) AS ended`,
            [organizationId, consumerId, graceMs, hostId, ...ended.extra],
        );
        return r.rows[0]?.ended === true;
    }

    async hostTrouble(hostId: string): Promise<HostTrouble> {
        const r = await this.db.query(
            `WITH k AS (
                SELECT k.claim_id, k.state, k.run_id FROM runtime.runtime_claims k JOIN runtime.runtime_cells c ON c.cell_id = k.cell_id
                 WHERE c.host_id = $1 ORDER BY k.created_at, k.claim_id LIMIT 200)
             SELECT COALESCE((SELECT array_agg(claim_id) FROM k), '{}') AS claim_ids,
                    EXISTS (SELECT 1 FROM k WHERE state = 'blocked') AS blocked,
                    EXISTS (SELECT 1 FROM k WHERE state = 'failed') AS failed,
                    EXISTS (SELECT 1 FROM runtime.runtime_claim_blockers b WHERE b.claim_id IN (SELECT claim_id FROM k) AND b.kind = 'workload_state') AS workload,
                    EXISTS (SELECT 1 FROM runtime.runtime_pr_images p WHERE p.state = 'failed' AND p.builder_claim IN (SELECT claim_id FROM k)) AS pr_failed,
                    EXISTS (SELECT 1 FROM runtime.runtime_runs r WHERE r.run_id IN (SELECT run_id FROM k WHERE run_id IS NOT NULL)
                             AND jsonb_path_exists(r.report, '$.probes[*] ? (@.verdict == "inconclusive")')) AS inconclusive`,
            [hostId],
        );
        const x = r.rows[0] ?? {};
        const reasons: HostTrouble['reasons'] = [];
        if (x.blocked === true) reasons.push('claim_blocked');
        if (x.failed === true) reasons.push('claim_failed');
        if (x.workload === true) reasons.push('workload_state_blocker');
        if (x.pr_failed === true) reasons.push('pr_image_failed');
        if (x.inconclusive === true) reasons.push('run_probe_inconclusive');
        return { claimIds: (x.claim_ids as string[] | undefined) ?? [], reasons };
    }

    private async event(hostId: string, poolId: string, from: string | null, to: string, reason: HostReason, detail?: string) {
        await this.db.query(`INSERT INTO runtime.runtime_host_events (host_id, pool_id, from_state, to_state, reason, detail) VALUES ($1, $2, $3, $4, $5, $6)`, [hostId, poolId, from, to, reason, detail ?? null]);
    }
}

const rowOf = (x: any): HostRow => ({
    hostId: x.host_id,
    poolId: x.pool_id,
    provider: x.provider,
    providerId: x.provider_id ?? null,
    state: x.state,
    boundKey: x.bound_key ?? null,
    organizationId: x.organization_id ?? null,
    cellBase: x.cell_base ?? null,
});
