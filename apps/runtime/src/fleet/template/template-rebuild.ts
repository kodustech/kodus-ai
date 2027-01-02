import type { HostImagePort } from '@libs/runtime/fleet/host-provider';
import { cellBaseOf, type HostPool } from '@libs/runtime/fleet/pool';
import type { EnvironmentSetupRecord } from '@libs/runtime/run';

import type { DistributedLocks } from '../../shared/persistence/locks';
import type { FleetMetrics } from '../fleet-metrics';
import { bakeFingerprintOf, setupAtOf } from './bake-probe';
import type { SetupCandidatesReader } from './setup-candidates-store';
import { TEMPLATE_FAILURE_BACKOFF_MS, type TemplateStore } from './template-store';
import { shapedPools, type ImagePool, type TemplateBuildTrigger } from './template-trigger';
import { staleReason, type TemplateFreshnessPolicy } from './template-freshness';
import { staleBuild } from './template-watchdog';

// Nothing in the fleet process hears a setup finish (the setup runs in runtime-worker), so a periodic pass finds the
// environments whose default-branch setup baked a fingerprint no template holds yet and hands them to
// `TemplateBuildTrigger.onSetupFinished` (docs/runtime/host-providers.md §8.2). One replica runs it at a time.

export const TEMPLATE_REBUILD_LOCK = 'fleet.template_rebuild';
/** How far back a finished setup is looked at. */
export const REBUILD_WINDOW_MS = 24 * 3_600_000;
/** A fingerprint whose build failed this recently is left alone, so a broken bake is not rebuilt on every pass (the trigger uses the same bound). */
export const REBUILD_FAILURE_BACKOFF_MS = TEMPLATE_FAILURE_BACKOFF_MS;
const BATCH = 200;
/** Stranded snapshots deleted per pass: a backlog drains over a few minutes without a burst of provider calls. */
export const STRANDED_PER_PASS = 5;

/** A template build's own setup (bound key `template:`) is never a reason to build again; nor is a setup that is not active on the default branch. */
const eligible = (rec: EnvironmentSetupRecord) => rec.state === 'active' && rec.refSource === 'default_branch' && !rec.key.startsWith('template:');

export interface TemplateRebuildDeps {
    setups: SetupCandidatesReader;
    templates: Pick<TemplateStore, 'holds' | 'building' | 'failStale' | 'readyOfKey' | 'noteMain' | 'refreshInFlight' | 'strandedSnapshots' | 'markSnapshotGone' | 'savedSnapshots' | 'retireOtherPools'>;
    /** When a ready template of an unchanged key is rebuilt anyway (host-providers.md §8.2.2). Absent: never. */
    freshness?: TemplateFreshnessPolicy;
    /** The setup host ids the provider lists as alive; null when it could not be asked. Absent: the watchdog never judges by the host. */
    liveSetupHosts?(): Promise<Set<string> | null>;
    /** The image provider's perRun pools of the fleet, with the orgs each admits and each pool's account ceiling (`maxHosts`), so the shape rule reads what placement reads. */
    imagePools(): Promise<ImagePool[]>;
    trigger: Pick<TemplateBuildTrigger, 'onSetupFinished' | 'onMainKept'>;
    /** The image provider's saved templates. Absent: stranded snapshots are left where they are. */
    images?: Pick<HostImagePort, 'remove' | 'get'>;
    /** Absent: no metric. */
    metrics?: Pick<FleetMetrics, 'savedSnapshots'>;
    now(): number;
    log?(msg: string, fields: Record<string, unknown>): void;
}

export class TemplateRebuildPass {
    private running = false;
    /** The count last logged, so `template.snapshots_saved` says each change once, not every minute. */
    private lastSaved: number | null = null;
    /** The provider's revision of each cell base, read once per pass. */
    private baseRevisions = new Map<string, string | null>();
    constructor(
        private readonly locks: DistributedLocks,
        private readonly d: TemplateRebuildDeps,
    ) {}

    /** One pass under the cluster lock; a failure is logged and the next pass runs. */
    async tick(): Promise<void> {
        if (this.running) return;
        this.running = true;
        try {
            await this.locks.tryWithLock(TEMPLATE_REBUILD_LOCK, () => this.run());
        } catch (e) {
            this.d.log?.('template.rebuild_pass_failed', { error: (e as Error).message });
        } finally {
            this.running = false;
        }
    }

    async run(): Promise<number> {
        const pools = await this.d.imagePools();
        // Housekeeping: a store that cannot answer it (a migration mid-rollout) never stops the builds below.
        const housekeeping = () => this.deleteStranded().catch((e) => this.d.log?.('template.stranded_pass_failed', { error: (e as Error).message }));
        if (pools.length === 0) {
            // Nothing to build for, and the snapshots queued for removal still go: an organization whose own pool was the
            // last image pool leaves them in the queue when it is purged.
            await housekeeping();
            return 0;
        }
        this.baseRevisions = new Map();
        await this.reapStaleBuilds(pools);
        await housekeeping();
        const admitted = (p: { pool: HostPool }, org: string) => !p.pool.admission || p.pool.admission.allowOrgs.includes(org);
        const orgs = pools.some((p) => !p.pool.admission) ? null : [...new Set(pools.flatMap((p) => p.pool.admission?.allowOrgs ?? []))];
        const now = this.d.now();
        const candidates = await this.d.setups.activeSince(new Date(now - REBUILD_WINDOW_MS), orgs, BATCH);
        let triggered = 0;
        for (const rec of candidates) {
            if (!eligible(rec)) continue;
            // Only the pools of the environment's shape: a pool of another shape never holds its template, and read as `new`
            // every pass it hid the freshness of the template the Runs boot from.
            const shaped = shapedPools(rec, pools.filter((p) => admitted(p, rec.organizationId)));
            await this.retireOtherPools(rec, shaped);
            const why = await this.needsBuild(rec, shaped, now);
            if (!why) {
                // The template is kept although main moved: the main commit still gets its baseline suite run (e2e-suites.md section 2.1).
                await this.d.trigger.onMainKept(rec);
                continue;
            }
            triggered++;
            await this.d.trigger.onSetupFinished(rec, why === 'new' ? undefined : { refresh: why });
        }
        return triggered;
    }

    /** An environment that moved to another machine size leaves its template on the old size's pool: housekeeping, never in the way of a build. */
    private async retireOtherPools(rec: EnvironmentSetupRecord, shaped: ImagePool[]): Promise<void> {
        if (shaped.length === 0) return;
        try {
            const retired = await this.d.templates.retireOtherPools(rec.organizationId, rec.environmentId, shaped.map((p) => p.poolId));
            if (retired) this.d.log?.('template.other_pools_retired', { environmentId: rec.environmentId, retired });
        } catch (e) {
            this.d.log?.('template.other_pools_retire_failed', { environmentId: rec.environmentId, error: (e as Error).message });
        }
    }

    /**
     * Deletes the saved snapshots no template serves (TemplateStore.strandedSnapshots): a replaced template's whose delete
     * failed, or one a failed build saved. Each held a slot of the account's saved snapshots and a daily charge until now.
     * A delete that fails is tried again on a later pass. Then says how many the templates hold, when that changed.
     */
    private async deleteStranded(): Promise<void> {
        if (this.d.images) {
            for (const name of await this.d.templates.strandedSnapshots(STRANDED_PER_PASS)) {
                try {
                    await this.d.images.remove(name);
                    await this.d.templates.markSnapshotGone(name);
                    this.d.log?.('template.stranded_deleted', { name });
                } catch (e) {
                    this.d.log?.('template.stranded_delete_failed', { name, error: (e as Error).message });
                }
            }
        }
        const saved = await this.d.templates.savedSnapshots();
        this.d.metrics?.savedSnapshots(saved);
        if (saved !== this.lastSaved) this.d.log?.('template.snapshots_saved', { saved });
        this.lastSaved = saved;
    }

    /**
     * Ends the `building` rows whose build died (a fleet restart drops the in-process build) or whose pool moved to another cell
     * base, so the normal pass below builds them again at once. A row of a pool this fleet does not control is left alone.
     */
    private async reapStaleBuilds(pools: Array<{ poolId: string; pool: HostPool }>): Promise<void> {
        const rows = await this.d.templates.building();
        if (rows.length === 0) return;
        const liveSetupHosts = (await this.d.liveSetupHosts?.()) ?? null;
        for (const row of rows) {
            const p = pools.find((x) => x.poolId === row.poolId);
            if (!p) continue;
            const reason = staleBuild(row, { poolCellBase: cellBaseOf(p.pool.hostClass) ?? '', liveSetupHosts });
            if (!reason) continue;
            if (await this.d.templates.failStale(row, row.setupHostId, reason))
                this.d.log?.('template.build_reaped', { environmentId: row.environmentId, poolId: row.poolId, reason, setupHostId: row.setupHostId, idleMs: row.idleMs });
        }
    }

    /**
     * 'new': a pool holds no template of this key (a build input changed, or none was ever built). A stale reason: the pool's ready
     * template of this key is past the freshness bound and no rebuild of it is under way, so it is built again beside the older one,
     * which keeps serving until the new one is promoted. Null: nothing to build. Also counts the main commit the setup shows.
     */
    private async needsBuild(rec: EnvironmentSetupRecord, pools: Array<{ poolId: string; pool: HostPool }>, now: number): Promise<'new' | 'max_age' | 'max_main_commits' | 'base_revision' | null> {
        const fingerprint = bakeFingerprintOf(rec);
        if (!fingerprint) return null;
        const failedAfter = new Date(now - REBUILD_FAILURE_BACKOFF_MS);
        const setupAt = setupAtOf(rec);
        let stale: 'max_age' | 'max_main_commits' | 'base_revision' | null = null;
        // A template of the pool's former cell base holds nothing: the pool moved to a new cell, and the template is built again on it.
        for (const p of pools) {
            const cellBase = cellBaseOf(p.pool.hostClass) ?? '';
            // A build that failed on an older revision of this base holds nothing back: the base rebuilt under its name may fix it.
            const current = await this.baseRevisionOf(cellBase);
            if (!(await this.d.templates.holds({ organizationId: rec.organizationId, environmentId: rec.environmentId, poolId: p.poolId, fingerprint, cellBase, baseRevision: current }, failedAfter, setupAt))) return 'new';
            if (!this.d.freshness && !this.d.images) continue;
            const key = { organizationId: rec.organizationId, environmentId: rec.environmentId, poolId: p.poolId, cellBase, inputKey: fingerprint };
            const ready = await this.d.templates.readyOfKey(key);
            if (!ready) continue;
            if (this.d.freshness && rec.sha) await this.d.templates.noteMain(key, rec.sha);
            // The base rebuilt under the same name: the template holds the old cell code (dev 2026-12-04, three hand-made `replaced`).
            const reason = current && ready.baseRevision && current !== ready.baseRevision ? 'base_revision' : this.d.freshness ? staleReason(ready, this.d.freshness) : null;
            if (reason && !(await this.d.templates.refreshInFlight({ ...key, baseRevision: current }, failedAfter, setupAt))) stale ??= reason;
        }
        return stale;
    }

    /** The provider's revision of the cell base template, or null when unknown (no name, no image port, a read that failed). */
    private async baseRevisionOf(cellBase: string): Promise<string | null> {
        if (!cellBase || !this.d.images) return null;
        if (!this.baseRevisions.has(cellBase)) this.baseRevisions.set(cellBase, (await this.d.images.get(cellBase).catch((e: unknown) => {
            this.d.log?.('template.base_revision_unreadable', { cellBase, error: (e as Error).message });
            return null;
        }))?.revision ?? null);
        return this.baseRevisions.get(cellBase) ?? null;
    }
}
