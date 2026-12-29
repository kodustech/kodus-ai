import { AUTO_EXECUTOR_ID, type WorkerConfig } from '../../shared/config';
import { EXECUTOR_HEARTBEAT_MS, EXECUTOR_LIVE_TTL_MS, EXECUTOR_SELF_FENCE_MS, type ExecutorRegistry, type ExecutorRow, type SlotPeer } from '../../shared/persistence/executor-registry';
import { PROTECTION_MINUTES, PROTECTION_RENEW_MS, type TaskProtection } from './ecs-protection';

// One worker task's life as a DBOS executor (docs/runtime/run-path.md, "Deploys and dead executors"):
// - its row in runtime.runtime_executors, written before DBOS launches, and a heartbeat every 15 s on a timer of its own
//   from then on (never behind the drain, never on the workflow path);
// - with RUNTIME_EXECUTOR_ID=@auto only (peers recover a dead task's workflows):
//   - fencing: a launch whose row another launch took over, whose last heartbeat was sent more than
//     EXECUTOR_SELF_FENCE_MS ago (a minute before peers read it dead), or that is drained, exits before its next step;
//   - drain: when a newer task of another release in its slot is up (it launched and beat since), it stops taking work
//     at once (broker consumers, DBOS dispatch, its timers, then its row marked draining), finishes its own PENDING
//     workflows and reads as dead; it moves nothing: the newer release's sweep is the one mover of its queued work and,
//     once it is drained, of its fork gates; past DRAIN_MAX_MINUTES it exits and lets the peers have the rest. If the task
//     it drains for dies first, it takes its intake back. Tasks of one release in a slot never drain each other;
//   - the maintenance gate: a draining, stale or older-release task does not run the maintenance tick.
// With a fixed RUNTIME_EXECUTOR_ID the row is a record only: no drain, no fence, a failed registration is logged and the
// worker goes on, and maintenance runs whenever the lock is won.

export const RUN_ENGINE_EXECUTORS = Symbol('RUN_ENGINE_EXECUTORS');

/** What the drain asks of the engine (RunEngineService implements it). */
export interface DrainTarget {
    /** The latest DBOS application version (DBOS.getLatestApplicationVersion). */
    latestRelease(): Promise<string>;
    /** Stops this replica's queue line and sweeper timers. */
    stopTimers(): void;
    /** What this executor still has to finish before it may go: its own PENDING workflows, fork gates apart. */
    outstandingWork(): Promise<number>;
    /** Stops DBOS queue dispatch (idempotent; resolves once no dequeue is in flight). */
    stopDispatch(): Promise<void>;
    /** Undoes a drain whose successor died: this release made the latest again, DBOS dispatch and the timers back on. */
    resume(): Promise<void>;
}

/** The broker side: stop taking deliveries (in-flight ones finish), take them again, and how many are being handled. */
export interface Intake {
    stop(): Promise<void>;
    resume(): Promise<void>;
    outstanding(): number;
}

export interface ExecutorIdentity {
    executorId: string;
    slot: string;
    release: string;
    /** RUNTIME_EXECUTOR_ID=@auto: peers recover this task's workflows when its heartbeat lapses, so a lapse fences it. */
    auto: boolean;
}

/**
 * This task's identity from its config: with auto, the slot resolveExecutorIdentity read from the task metadata (the ECS
 * service name); with a fixed id, the id itself. An auto config whose slot was not resolved is refused: falling back to
 * the id would make every task its own slot and drain would silently never run.
 */
export function executorLifecycleIdentity(config: Pick<WorkerConfig, 'executorId' | 'executorAuto' | 'releaseVersion'>): ExecutorIdentity {
    if (config.executorAuto) {
        if (!config.executorId || !config.executorAuto.slot) throw new Error(`RUNTIME_EXECUTOR_ID=${AUTO_EXECUTOR_ID}: the executor id and slot were not resolved from the ECS task metadata before start`);
        return { executorId: config.executorId, slot: config.executorAuto.slot, release: config.releaseVersion, auto: true };
    }
    const executorId = config.executorId ?? 'local';
    return { executorId, slot: executorId, release: config.releaseVersion, auto: false };
}

type Log = (fields: { msg: string } & Record<string, unknown>) => void;

/**
 * How long a draining worker waits for its own workflows (a Run's longest path, boot to publish, fits well inside it);
 * past it, the task fences itself, marks its row drained and exits, and its peers recover or end what it still ran.
 */
export const DRAIN_MAX_MINUTES = 150;

/** One drain call (a registry query, a DBOS or broker call) that has not answered by then fails the drain step. */
export const DRAIN_CALL_TIMEOUT_MS = 60_000;

/** While the maintenance tick is refused, the refusal is said again this often (and at once on every change of reason). */
export const MAINTENANCE_REFUSED_LOG_EVERY_MS = 5 * 60_000;

export interface ExecutorLifecycleOptions {
    /** DRAIN_MAX_MINUTES in production; a spec passes its own. */
    drainMaxMs: number;
    protection: TaskProtection;
    intake: Intake;
    log: Log;
    /** A refusal or a failure someone must see (Nest's warn level in production); defaults to log. */
    warn?: Log;
    /** process.exit in production; a spec passes its own. */
    exit?: (code: number) => void;
    /** A monotonic clock in ms (performance.now) in production: a wall clock step never fences nor ends a drain. */
    now?: () => number;
}

type FenceReason = 'row_lost' | 'heartbeat_gap' | 'drained';

export class ExecutorLifecycle {
    private launchedAt?: string;
    /** When the last heartbeat the database took was sent (or the registration): the row's heartbeat_at is no older. */
    private lastBeatAt = 0;
    /** start() ran (DBOS launched, queues registered): with auto, beats from now on mark the launch started. */
    private started = false;
    /** The drain under way: since when, the task it drains for, and whether every stop step has succeeded once. */
    private drain?: { since: number; newer: ExecutorRow; ready: boolean };
    /** Drained (done or capped): every step fences from here. */
    private drainedState = false;
    private drainedMarked = false;
    private fencedState = false;
    private target?: DrainTarget;
    private timers: NodeJS.Timeout[] = [];
    private beating?: Promise<void>;
    private stepping?: Promise<void>;
    private samePeers = '';
    /** The drain's last count, for drain.cap_reached. */
    private lastLeft?: number;
    private readonly now: () => number;
    private readonly exit: (code: number) => void;
    private readonly warn: Log;

    constructor(
        private readonly registry: ExecutorRegistry,
        readonly identity: ExecutorIdentity,
        private readonly opts: ExecutorLifecycleOptions,
    ) {
        this.now = opts.now ?? (() => performance.now());
        this.exit = opts.exit ?? ((code) => process.exit(code));
        this.warn = opts.warn ?? opts.log;
    }

    get drained(): boolean {
        return this.drainedState;
    }

    /** A drain is under way (also while its stop steps are still being retried). */
    get draining(): boolean {
        return this.drain !== undefined;
    }

    /**
     * Writes this executor's row and starts its heartbeat. Before DBOS launches, so every workflow it claims already has
     * a live row behind it, and a slow launch never lapses the row. With auto a failure stops the boot: peers would read
     * this task as dead and recover its workflows. With a fixed id nothing reads the row (the sweep and maintenance work
     * as without it), so the failure is logged and the worker goes on without a row, as before the table.
     */
    async register(): Promise<void> {
        const sentAt = this.now();
        let launchedAt: string;
        try {
            ({ launchedAt } = await this.registry.register({ executorId: this.identity.executorId, app: 'worker', slot: this.identity.slot, release: this.identity.release }));
        } catch (e) {
            if (this.identity.auto) throw e;
            this.warn({ msg: 'executor.register_failed', executorId: this.identity.executorId, release: this.identity.release, error: (e as Error)?.message });
            return;
        }
        this.launchedAt = launchedAt;
        this.lastBeatAt = sentAt;
        this.opts.log({ msg: 'executor.registered', executorId: this.identity.executorId, slot: this.identity.slot, release: this.identity.release, auto: this.identity.auto });
        this.every(EXECUTOR_HEARTBEAT_MS, () => void this.beat());
    }

    /**
     * Once the engine is up: the task protection and its renewal, and with auto the drain timer, and the next beat marks
     * the launch started (older tasks of the slot drain for it only after a beat follows that one).
     */
    start(target: DrainTarget): void {
        this.target = target;
        this.started = true;
        void this.opts.protection.enable(PROTECTION_MINUTES);
        this.every(PROTECTION_RENEW_MS, () => {
            if (!this.drainedState) void this.opts.protection.enable(PROTECTION_MINUTES);
        });
        if (!this.identity.auto) return;
        this.every(EXECUTOR_HEARTBEAT_MS, () => void this.drainTick());
        void this.beat();
    }

    stop(): void {
        for (const t of this.timers) clearInterval(t);
        this.timers = [];
    }

    private every(ms: number, fn: () => void): void {
        const t = setInterval(fn, ms);
        t.unref?.();
        this.timers.push(t);
    }

    /** The live executors' rows, for the sweep; `serving` is false for one that drains (its dispatch is off). */
    async liveRows(): Promise<Array<{ executorId: string; release: string; serving: boolean }>> {
        return (await this.registry.live('worker', EXECUTOR_LIVE_TTL_MS)).map((r) => ({ executorId: r.executorId, release: r.release, serving: r.drainingSince === null }));
    }

    /** Whether this id has a live row now: the sweep asks again right before it recovers it. */
    isLive(executorId: string): Promise<boolean> {
        return this.registry.isLive(executorId, EXECUTOR_LIVE_TTL_MS);
    }

    /**
     * With auto, only the latest release's executors maintain the cluster, and not one that drains or whose heartbeat
     * lapsed: an old task left running beside a new one must not sweep the new one's work, nor its own peers'. With a
     * fixed id there is no gate (one task per id; maintenance runs whenever the lock is won, as before the table).
     * A refusal also skips the reaper, retention and the stuck pass, so it is never quiet: `maintenance.refused` at warn
     * on every change of reason and every MAINTENANCE_REFUSED_LOG_EVERY_MS while it lasts, and the caller counts the
     * pass as `refused`.
     */
    async maySweep(): Promise<boolean> {
        if (!this.identity.auto) return true;
        const reason = await this.sweepRefusal();
        const now = this.now();
        if (reason) {
            if (reason !== this.refusal?.reason) this.refusal = { reason, since: now, loggedAt: -Infinity };
            if (now - this.refusal.loggedAt >= MAINTENANCE_REFUSED_LOG_EVERY_MS) {
                this.refusal.loggedAt = now;
                this.warn({ msg: 'maintenance.refused', executorId: this.identity.executorId, release: this.identity.release, reason, refusedForMs: now - this.refusal.since });
            }
        } else if (this.refusal) {
            this.opts.log({ msg: 'maintenance.resumed', executorId: this.identity.executorId, refusedForMs: now - this.refusal.since });
            this.refusal = undefined;
        }
        return reason === undefined;
    }

    private refusal?: { reason: string; since: number; loggedAt: number };

    private async sweepRefusal(): Promise<string | undefined> {
        if (this.fencedState) return 'fenced';
        if (this.drain || this.drainedState) return 'draining';
        if (!this.target) return 'not_started';
        if (this.selfFenceDue()) return 'heartbeat_stale';
        try {
            return (await this.target.latestRelease()) === this.identity.release ? undefined : 'not_latest';
        } catch (e) {
            this.warn({ msg: 'executor.latest_unknown', executorId: this.identity.executorId, error: (e as Error)?.message });
            return 'latest_unknown';
        }
    }

    /**
     * Called before every workflow step. With auto, an executor that is drained, or whose last heartbeat was sent more
     * than EXECUTOR_SELF_FENCE_MS ago, may have its workflows recovered by a peer: it exits instead of running the step.
     * DBOS also refuses the step's checkpoint from a superseded execution (owner_xid), but not the step's own side effects.
     */
    assertOwned(): void {
        if (this.fencedState) return this.exit(1);
        if (!this.identity.auto) return;
        if (this.drainedState) return this.fence('drained');
        if (this.selfFenceDue()) this.fence('heartbeat_gap');
    }

    private selfFenceDue(): boolean {
        return this.identity.auto && this.launchedAt !== undefined && this.now() - this.lastBeatAt > EXECUTOR_SELF_FENCE_MS;
    }

    /** One heartbeat, on its own timer from the registration on. One at a time (the query times out in 5 s). */
    beat(): Promise<void> {
        this.beating ??= this.beatOnce().finally(() => (this.beating = undefined));
        return this.beating;
    }

    private async beatOnce(): Promise<void> {
        if (this.fencedState || !this.launchedAt) return;
        if (this.selfFenceDue()) return this.fence('heartbeat_gap');
        const sentAt = this.now();
        let owned: boolean;
        try {
            owned = await this.registry.heartbeat(this.identity.executorId, this.launchedAt, this.identity.auto && this.started);
        } catch (e) {
            this.warn({ msg: 'executor.heartbeat_failed', executorId: this.identity.executorId, error: (e as Error)?.message });
            return;
        }
        if (!owned) return this.rowLost();
        this.lastBeatAt = Math.max(this.lastBeatAt, sentAt);
    }

    /** One drain step (auto only), on its own timer: the check for a newer task, or the drain's progress. One at a time. */
    drainTick(): Promise<void> {
        if (!this.identity.auto) return Promise.resolve();
        this.stepping ??= this.drainOnce()
            .catch((e) => this.warn({ msg: 'drain.tick_failed', executorId: this.identity.executorId, error: (e as Error)?.message }))
            .finally(() => (this.stepping = undefined));
        return this.stepping;
    }

    /** A drain call bounded by DRAIN_CALL_TIMEOUT_MS: a hung query or broker call fails the step, which runs again next tick. */
    private call<T>(p: Promise<T>): Promise<T> {
        let timer: NodeJS.Timeout | undefined;
        const timeout = new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error(`drain call timed out after ${DRAIN_CALL_TIMEOUT_MS} ms`)), DRAIN_CALL_TIMEOUT_MS);
            timer.unref?.();
        });
        return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
    }

    private async drainOnce(): Promise<void> {
        if (this.fencedState || !this.target || !this.launchedAt) return;
        // The heartbeat fences a stale task: the drain does nothing in between.
        if (this.selfFenceDue()) return;
        if (this.drainedState) {
            if (!this.drainedMarked) await this.finishDone();
            // A broker reconnect re-attaches consumers: keep them off until ECS stops the task.
            await this.call(this.opts.intake.stop()).catch((e) => this.warn({ msg: 'drain.intake_stop_failed', executorId: this.identity.executorId, error: (e as Error)?.message }));
            return;
        }
        const peers = await this.call(this.registry.startedInSlot('worker', this.identity.slot, this.launchedAt, EXECUTOR_LIVE_TTL_MS));
        this.noteSameReleasePeers(peers);
        // Only a task of another release: tasks of one release in a slot are peers (desired count > 1), never successors.
        const newer = peers.find((p) => p.newer && p.release !== this.identity.release && p.executorId !== this.identity.executorId);
        if (!this.drain) {
            if (!newer) return;
            this.drain = { since: this.now(), newer, ready: false };
            this.opts.log({ msg: 'drain.started', executorId: this.identity.executorId, release: this.identity.release, newerExecutorId: newer.executorId, newerRelease: newer.release });
        } else if (!newer) {
            return this.undrain();
        } else {
            this.drain.newer = newer;
        }
        // The cap before any other step: a step or a count that keeps failing never holds the task past it.
        if (this.now() - this.drain.since >= this.opts.drainMaxMs) return this.capReached();
        if (!(await this.stopTaking())) return;
        if (!this.drain.ready) {
            this.drain.ready = true;
            this.opts.log({ msg: 'drain.intake_stopped', executorId: this.identity.executorId });
        }
        await this.progress();
    }

    /**
     * Same-release tasks of this slot (desired count > 1, or a redeploy under the same release name): none drains
     * another, so a deploy that keeps the release name leaves the old task running. Said at warn on every change.
     */
    private noteSameReleasePeers(peers: SlotPeer[]): void {
        const same = peers.filter((p) => p.executorId !== this.identity.executorId && p.release === this.identity.release).map((p) => p.executorId).sort();
        const key = same.join(',');
        if (key === this.samePeers) return;
        this.samePeers = key;
        if (same.length) this.warn({ msg: 'drain.same_release_peers', executorId: this.identity.executorId, release: this.identity.release, slot: this.identity.slot, peers: same });
    }

    /**
     * Every drain step until the task is drained, each idempotent: broker consumers cancelled (a reconnect re-attaches
     * them), timers and DBOS dispatch off, and once dispatch is off the row marked draining (a failed broker stop does
     * not hold the row back). A draining row serves no release, so from then on the newer release's sweep moves or ends
     * this release's queued work (a Run of this release may still enqueue a child of it): with dispatch already off, this
     * task never dequeues what the sweep moves. Fork gates stay until this task is drained, then the sweep moves them.
     * False when a step failed (said at warn; the next tick runs them all again).
     */
    private async stopTaking(): Promise<boolean> {
        const target = this.target!;
        let ok = true;
        const failed = (msg: string) => (e: unknown) => {
            ok = false;
            this.warn({ msg, executorId: this.identity.executorId, error: (e as Error)?.message });
        };
        await this.call(this.opts.intake.stop()).catch(failed('drain.intake_stop_failed'));
        target.stopTimers();
        let dispatchOff = true;
        await this.call(target.stopDispatch()).catch((e) => ((dispatchOff = false), failed('drain.dispatch_stop_failed')(e)));
        // Only dispatch gates the row: a Run a broker delivery still enqueues afterwards is the sweep's to move.
        if (!dispatchOff) return false;
        if (!(await this.call(this.registry.markDraining(this.identity.executorId, this.launchedAt!)))) {
            this.rowLost();
            return false;
        }
        return ok;
    }

    private leftover(): Promise<number> {
        return this.call(this.target!.outstandingWork()).then((n) => n + this.opts.intake.outstanding());
    }

    /** Drained only when the count is 0 twice, the second time after dispatch was stopped again. */
    private async progress(): Promise<void> {
        const left = (this.lastLeft = await this.leftover());
        if (left > 0) return this.opts.log({ msg: 'drain.waiting', executorId: this.identity.executorId, left });
        // Nothing left: dispatch off once more (it resolves once no dequeue is in flight), then count again.
        await this.call(this.target!.stopDispatch());
        const after = (this.lastLeft = await this.leftover());
        if (after > 0) return this.opts.log({ msg: 'drain.waiting', executorId: this.identity.executorId, left: after });
        this.drainedState = true;
        await this.finishDone();
    }

    /** The row drained (from then on the sweep reads it as dead), then protection off: ECS may stop the task. */
    private async finishDone(): Promise<void> {
        if (!(await this.call(this.registry.markDrained(this.identity.executorId, this.launchedAt!)))) return this.rowLost();
        this.drainedMarked = true;
        await this.opts.protection.clear();
        const minutes = this.drain ? Math.round((this.now() - this.drain.since) / 60_000) : undefined;
        this.opts.log({ msg: 'drain.done', executorId: this.identity.executorId, release: this.identity.release, minutes, left: 0 });
    }

    /**
     * Past DRAIN_MAX_MINUTES: fenced first (no step runs from here), protection off, the row drained, and the process
     * exits, so the peers recover what it still ran (a live executor of its release) or end it as the deploy's.
     */
    private async capReached(): Promise<void> {
        // Said first, with the last count (no fresh one: a step that reaches the fence below exits the process).
        const minutes = Math.round((this.now() - this.drain!.since) / 60_000);
        this.warn({ msg: 'drain.cap_reached', executorId: this.identity.executorId, release: this.identity.release, minutes, left: this.lastLeft });
        this.drainedState = true;
        // Protection before the row: once the row reads drained, the process exits at once.
        await this.opts.protection.clear();
        await this.call(this.registry.markDrained(this.identity.executorId, this.launchedAt!)).catch((e) =>
            this.warn({ msg: 'drain.mark_drained_failed', executorId: this.identity.executorId, error: (e as Error)?.message }),
        );
        this.fencedState = true;
        this.exit(1);
    }

    /**
     * The task it drained for is gone (dead past the TTL, or drained) before this one was drained: it takes its intake
     * back. The row first (peers read it as serving again), then this release the latest, dispatch and timers on, the
     * broker consumers, and protection. A step that fails is retried next tick.
     */
    private async undrain(): Promise<void> {
        const { newer, since } = this.drain!;
        if (!(await this.call(this.registry.undrain(this.identity.executorId, this.launchedAt!)))) return this.rowLost();
        await this.call(this.target!.resume());
        await this.call(this.opts.intake.resume());
        void this.opts.protection.enable(PROTECTION_MINUTES);
        this.drain = undefined;
        this.warn({ msg: 'drain.resumed', executorId: this.identity.executorId, release: this.identity.release, newerExecutorId: newer.executorId, newerRelease: newer.release, drainedForMs: this.now() - since });
    }

    /**
     * Another launch of this id took the row over. With auto it may run this task's workflows: fence. With a fixed id two
     * launches of one id overlap in a deploy as they did before the table (DBOS recovers by id and release, the sweep by
     * release): this one keeps running, says so once, and never drains.
     */
    private rowLost(): void {
        if (this.identity.auto) return this.fence('row_lost');
        if (this.supersededLogged) return;
        this.supersededLogged = true;
        this.warn({ msg: 'executor.superseded', executorId: this.identity.executorId, release: this.identity.release });
    }

    private supersededLogged = false;

    private fence(reason: FenceReason): void {
        this.fencedState = true;
        this.warn({ msg: 'executor.fenced', executorId: this.identity.executorId, release: this.identity.release, reason });
        this.exit(1);
    }
}

/**
 * The broker intake of golevelup's AmqpConnection (9.3.0: `consumerTags`, `cancelConsumer`, `resumeConsumer`, the
 * in-flight handler set). The worker's subscriptions take broker-made tags, so a reconnect subscribes again under new
 * ones: `stop` cancels each tag once, a new one too, and `resume` resumes only the tags it cancelled (resuming an active
 * consumer would subscribe it twice).
 */
export function amqpIntake(amqp: { consumerTags: string[]; cancelConsumer(tag: string): Promise<void>; resumeConsumer(tag: string): Promise<unknown> }): Intake {
    const cancelled = new Set<string>();
    return {
        stop: async () => {
            for (const tag of amqp.consumerTags) {
                if (cancelled.has(tag)) continue;
                await amqp.cancelConsumer(tag);
                cancelled.add(tag);
            }
        },
        resume: async () => {
            for (const tag of amqp.consumerTags) {
                if (!cancelled.has(tag)) continue;
                await amqp.resumeConsumer(tag);
                cancelled.delete(tag);
            }
            cancelled.clear();
        },
        outstanding: () => (amqp as unknown as { outstandingMessageProcessing?: Set<unknown> }).outstandingMessageProcessing?.size ?? 0,
    };
}
