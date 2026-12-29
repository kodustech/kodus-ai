import type { DistributedLocks } from '../shared/persistence/locks';
import { reconcileOnce, type ReconcileDeps } from './reconcile';

// The fleet controller's timer (docs/runtime/host-providers.md §7.0): every
// interval, under the cluster lock, one reconcile pass; every tenth pass also
// lists the providers for orphans. A pass that fails is logged and the next
// one runs: the rows are the state, not this process.

export const FLEET_LOCK = 'fleet.reconcile';
const ORPHAN_EVERY = 10;

/** How often the fleet looks for a demand no pass has seen yet: one indexed read, so a claim waits a second for its host's request and not a whole interval. */
export const DEMAND_POLL_MS = 1_000;

/** How often the fleet's DBOS history is pruned, at most (as the worker's maintenance tick does its own). */
export const FLEET_HISTORY_PRUNE_EVERY_MS = 3_600_000;

/** The fleet's DBOS history past its age (v-core N10): one bounded pass, never a live host's workflow. */
export interface FleetHistory {
    prune(now: Date): Promise<{ deleted: number; kept: number; more: boolean }>;
}

export class FleetReconciler {
    private timer?: NodeJS.Timeout;
    private passes = 0;
    private running = false;
    private prunedAt = -Infinity;
    private demandTimer?: NodeJS.Timeout;
    private seenDemand: string | null = null;

    constructor(
        private readonly locks: DistributedLocks,
        private readonly deps: ReconcileDeps,
        private readonly intervalMs: number,
        private readonly history?: FleetHistory,
        /** The newest demand with no host yet (any value that changes with it), null when there is none. */
        private readonly newestDemand?: () => Promise<string | null>,
    ) {}

    start() {
        this.timer = setInterval(() => void this.tick(), this.intervalMs);
        this.timer.unref?.();
        if (this.newestDemand) {
            this.demandTimer = setInterval(() => void this.wakeOnDemand(), DEMAND_POLL_MS);
            this.demandTimer.unref?.();
        }
        void this.tick();
    }

    stop() {
        if (this.timer) clearInterval(this.timer);
        if (this.demandTimer) clearInterval(this.demandTimer);
    }

    /** Runs a pass now for a demand the last one did not see. While a pass runs it waits for the next look; a failed read waits for the timer. */
    async wakeOnDemand(): Promise<void> {
        if (this.running || !this.newestDemand) return;
        let newest: string | null;
        try {
            newest = await this.newestDemand();
        } catch (e) {
            this.deps.log('fleet.demand_read_failed', { error: (e as Error).name });
            return;
        }
        if (newest === null || newest === this.seenDemand || this.running) return;
        // Another replica's pass may have started before this demand: only a pass of this one counts as having seen it. A pass
        // that failed counts too, and the timer tries again.
        if (await this.tick({ woken: true })) this.seenDemand = newest;
    }

    /** `woken`: a pass between two of the timer's, which leaves the orphan sweep's pace alone. Answers whether the pass ran here: not while another one does, or another replica holds the lock. */
    async tick({ woken = false }: { woken?: boolean } = {}): Promise<boolean> {
        if (this.running) return false;
        this.running = true;
        let ran = false;
        try {
            const orphans = !woken && this.passes++ % ORPHAN_EVERY === 0;
            await this.locks.tryWithLock(FLEET_LOCK, async () => {
                ran = true;
                try {
                    await reconcileOnce(this.deps, { orphans });
                } finally {
                    await this.pruneHistory();
                }
            });
        } catch (e) {
            this.deps.log('fleet.reconcile_failed', { error: (e as Error).name });
        } finally {
            this.running = false;
        }
        return ran;
    }

    /** Hourly, under the reconcile lock; a failure is logged and the next hour tries again. */
    private async pruneHistory(): Promise<void> {
        const now = this.deps.now();
        if (!this.history || now - this.prunedAt < FLEET_HISTORY_PRUNE_EVERY_MS) return;
        this.prunedAt = now;
        try {
            const r = await this.history.prune(new Date(now));
            if (r.deleted || r.more) this.deps.log('fleet.retention.workflows', { deleted: r.deleted, kept: r.kept, more: r.more });
        } catch (e) {
            this.deps.log('fleet.retention.workflows_failed', { error: (e as Error).name });
        }
    }
}
