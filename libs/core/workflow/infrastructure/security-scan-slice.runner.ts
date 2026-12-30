import { fork, type ChildProcess } from 'child_process';
import { readFileSync } from 'fs';
import { totalmem } from 'os';

import { createLogger } from '@libs/core/log/logger';
import {
    isSliceChildExitError,
    SliceChildExitError,
} from '@libs/core/workflow/domain/errors/slice-child-exit.error';

import {
    SECURITY_SCAN_ADMIT_WAIT_MS,
    SECURITY_SCAN_PARENT_WAIT_MS,
    SECURITY_SCAN_SLICE_EXIT_HOST_LOST,
    SECURITY_SCAN_SLICE_EXIT_PREEMPTED,
    SECURITY_SCAN_SLICE_HOST_ENV,
} from './security-scan-runtime';

const logger = createLogger('SecurityScanSliceRunner');

/** Parent to host: start a slice, or stop one. */
export type SliceHostCommand =
    | { type: 'run'; runId: string; jobId: string }
    | { type: 'abort'; runId: string };

/**
 * Host to parent: a slice ended with this code (0, 1, or preempted), or
 * how much of its heap the host holds.
 */
export type SliceHostReply =
    | { type: 'exit'; runId: string; code: number }
    | { type: 'heap'; used: number; limit: number };

export type ForkSliceHost = (
    scriptPath: string,
    args: readonly string[],
    options: {
        env: NodeJS.ProcessEnv;
        execPath: string;
        execArgv: string[];
        stdio: 'inherit';
    },
) => ChildProcess;

export interface RunSecurityScanSliceChildOptions {
    abortSignal?: AbortSignal;
    parentWaitMs?: number;
}

export interface SliceHostOptions {
    fork?: ForkSliceHost;
    env?: NodeJS.ProcessEnv;
    execPath?: string;
    scriptPath?: string;
    /** How long an aborted slice may take to answer before it is given up. */
    abortGraceMs?: number;
    /** The host's V8 heap ceiling, so hosts together fit the task. */
    heapMb?: number;
    /** Slices a host starts before it is replaced by a fresh one. */
    recycleAfter?: number;
    /** Heap share past which a host takes no slice and is replaced. */
    recycleHeapRatio?: number;
    /** Label in logs: which host of the pool, or an isolated one. */
    name?: string;
}

type PendingSlice = {
    jobId: string;
    resolve: () => void;
    reject: (error: unknown) => void;
};

function workerScriptPath(): string {
    const script = process.argv[1];
    if (!script) {
        throw new Error(
            'Cannot fork the security-scan slice host: process.argv[1] is empty',
        );
    }
    return script;
}

export function parseSliceChildExit(error: unknown): string | undefined {
    if (!isSliceChildExitError(error)) return undefined;
    if (error.code != null) return String(error.code);
    return error.signal ?? undefined;
}

/** A slice ended with a code or signal the parent must classify. */
export function isSliceChildNonZeroExit(error: unknown): boolean {
    return isSliceChildExitError(error);
}

export function isSliceChildPreemptedExit(error: unknown): boolean {
    return (
        isSliceChildExitError(error) &&
        error.code === SECURITY_SCAN_SLICE_EXIT_PREEMPTED
    );
}

/**
 * The host the slice ran in died under it (out of memory, a crash in any
 * slice it held). Not the slice's fault yet: it goes back to its queue.
 */
export function isSliceHostLostExit(error: unknown): boolean {
    return (
        isSliceChildExitError(error) &&
        error.code === SECURITY_SCAN_SLICE_EXIT_HOST_LOST
    );
}

/**
 * One child process of the same worker entry that runs slices side by
 * side. Before, each slice forked its own child, and each child booted
 * the whole worker (~1 GB): ten slices were ten heaps. The engine itself
 * costs a few MB per scan, so the heap is paid once per host.
 *
 * The parent keeps the AMQP consumer, the inbox heartbeats and the ECS
 * health probe on its own event loop, as before (#2601). A slice the
 * parent aborts is stopped inside the host, not by killing it, so the
 * other slices go on. A host that dies fails every slice it held with
 * SECURITY_SCAN_SLICE_EXIT_HOST_LOST, and its next slice forks a new host.
 */
export class SecurityScanSliceHost {
    private child?: ChildProcess;
    private readonly pending = new Map<string, PendingSlice>();
    private nextRunId = 0;
    private started = 0;
    private heap?: { used: number; limit: number };
    /** Takes no slice; forks fresh once the ones it holds end. */
    private retiring = false;

    constructor(private readonly options: SliceHostOptions = {}) {}

    get inFlight(): number {
        return this.pending.size;
    }

    /** Share of its heap ceiling the host last reported, 0 before it did. */
    get heapRatio(): number {
        return this.heap && this.heap.limit > 0
            ? this.heap.used / this.heap.limit
            : 0;
    }

    /** Whether a new slice may start here now. */
    accepts(admitHeapRatio: number): boolean {
        return !this.retiring && this.heapRatio < admitHeapRatio;
    }

    run(
        jobId: string,
        options: RunSecurityScanSliceChildOptions = {},
    ): Promise<void> {
        const runId = String(++this.nextRunId);
        const requestedWaitMs = options.parentWaitMs ?? 0;
        const parentWaitMs =
            requestedWaitMs > 0
                ? requestedWaitMs
                : SECURITY_SCAN_PARENT_WAIT_MS;
        const abortGraceMs = this.options.abortGraceMs ?? 30_000;

        return new Promise<void>((resolve, reject) => {
            let graceTimer: NodeJS.Timeout | undefined;
            const finish = (fn: () => void) => {
                if (!this.pending.delete(runId)) return;
                clearTimeout(waitTimer);
                clearTimeout(graceTimer);
                options.abortSignal?.removeEventListener('abort', onAbort);
                fn();
                this.stopIfRetired();
            };
            const stop = () => {
                this.send({ type: 'abort', runId });
                // The host answers once the slice released its sandbox. One
                // that never answers must not hold the AMQP delivery.
                graceTimer ??= setTimeout(
                    () =>
                        finish(() =>
                            reject(
                                new SliceChildExitError({
                                    jobId,
                                    code: SECURITY_SCAN_SLICE_EXIT_PREEMPTED,
                                    signal: null,
                                }),
                            ),
                        ),
                    abortGraceMs,
                );
                graceTimer.unref();
            };
            const onAbort = () => stop();

            const waitTimer = setTimeout(() => {
                this.send({ type: 'abort', runId });
                finish(() =>
                    reject(
                        new Error(
                            `Security scan slice exceeded ${parentWaitMs}ms for job ${jobId}`,
                        ),
                    ),
                );
            }, parentWaitMs);
            waitTimer.unref();

            this.pending.set(runId, {
                jobId,
                resolve: () => finish(resolve),
                reject: (error) => finish(() => reject(error)),
            });

            try {
                this.ensureChild();
            } catch (error) {
                finish(() => reject(error));
                return;
            }

            this.started += 1;
            if (this.started >= (this.options.recycleAfter ?? Infinity)) {
                this.retire('slice count');
            }
            logger.log({
                message: `Running security-scan slice for job ${jobId} in the slice host`,
                context: 'SecurityScanSliceRunner',
                metadata: {
                    jobId,
                    runId,
                    host: this.options.name,
                    inFlight: this.pending.size,
                    hostPid: this.child?.pid,
                    heapRatio: Number(this.heapRatio.toFixed(2)),
                },
            });
            this.send({ type: 'run', runId, jobId });

            options.abortSignal?.addEventListener('abort', onAbort, {
                once: true,
            });
            if (options.abortSignal?.aborted) onAbort();
        });
    }

    /** No new slice; a fresh host replaces this one once its slices end. */
    retire(reason: string): void {
        if (this.retiring || !this.child) return;
        this.retiring = true;
        logger.log({
            message: `Security-scan slice host retires (${reason})`,
            context: 'SecurityScanSliceRunner',
            metadata: {
                host: this.options.name,
                hostPid: this.child.pid,
                started: this.started,
                heapRatio: Number(this.heapRatio.toFixed(2)),
                inFlight: this.pending.size,
            },
        });
        this.stopIfRetired();
    }

    private stopIfRetired(): void {
        if (!this.retiring || this.pending.size > 0) return;
        const child = this.child;
        this.forget();
        // The host stops on disconnect, once the slices it holds answered;
        // it holds none here.
        if (child?.connected) child.disconnect();
    }

    private forget(): void {
        this.child = undefined;
        this.retiring = false;
        this.started = 0;
        this.heap = undefined;
    }

    private ensureChild(): void {
        if (this.child) return;
        const forkImpl: ForkSliceHost =
            this.options.fork ?? (fork as unknown as ForkSliceHost);
        const scriptPath = this.options.scriptPath ?? workerScriptPath();
        const child = forkImpl(scriptPath, [], {
            env: {
                ...(this.options.env ?? process.env),
                [SECURITY_SCAN_SLICE_HOST_ENV]: '1',
            },
            execPath: this.options.execPath ?? process.execPath,
            // Not the parent's flags: a dev parent's --inspect port is
            // taken. The heap ceiling wins over NODE_OPTIONS' own.
            execArgv: this.options.heapMb
                ? [`--max-old-space-size=${this.options.heapMb}`]
                : [],
            stdio: 'inherit',
        });
        this.child = child;

        logger.log({
            message: 'Forked the security-scan slice host',
            context: 'SecurityScanSliceRunner',
            metadata: {
                host: this.options.name,
                hostPid: child.pid,
                heapMb: this.options.heapMb,
                scriptPath,
            },
        });

        child.on('message', (message: SliceHostReply) => {
            if (this.child !== child) return;
            if (message?.type === 'heap') {
                this.heap = { used: message.used, limit: message.limit };
                if (
                    this.heapRatio >=
                    (this.options.recycleHeapRatio ?? Infinity)
                ) {
                    this.retire('heap');
                }
                return;
            }
            if (message?.type !== 'exit') return;
            const slice = this.pending.get(message.runId);
            if (!slice) return;
            if (message.code === 0) {
                slice.resolve();
                return;
            }
            slice.reject(
                new SliceChildExitError({
                    jobId: slice.jobId,
                    code: message.code,
                    signal: null,
                }),
            );
        });

        const lost = (code: number | null, signal: string | null) => {
            if (this.child !== child) return;
            const held = [...this.pending.values()];
            this.forget();
            if (held.length === 0) return;
            logger.error({
                message: `Security-scan slice host ended (${code ?? signal}) holding ${held.length} slices`,
                context: 'SecurityScanSliceRunner',
                metadata: {
                    host: this.options.name,
                    hostPid: child.pid,
                    code,
                    signal,
                    jobIds: held.map((slice) => slice.jobId),
                },
            });
            for (const slice of held) {
                slice.reject(
                    new SliceChildExitError({
                        jobId: slice.jobId,
                        code: SECURITY_SCAN_SLICE_EXIT_HOST_LOST,
                        signal:
                            signal ?? (code == null ? null : `exit ${code}`),
                    }),
                );
            }
        };
        child.once('exit', lost);
        child.once('error', (error) => {
            logger.error({
                message: 'Security-scan slice host failed',
                context: 'SecurityScanSliceRunner',
                error,
                metadata: { host: this.options.name, hostPid: child.pid },
            });
            lost(null, 'host-error');
        });
    }

    private send(command: SliceHostCommand): void {
        const child = this.child;
        if (!child?.connected) return;
        child.send(command, (error) => {
            if (!error) return;
            logger.error({
                message: `Security-scan slice host did not take ${command.type}`,
                context: 'SecurityScanSliceRunner',
                error,
                metadata: { host: this.options.name, runId: command.runId },
            });
        });
    }
}

export interface SlicePoolOptions extends SliceHostOptions {
    /** Slice hosts that share this worker's slices. */
    hosts?: number;
    /** Heap share under which a host takes a new slice. */
    admitHeapRatio?: number;
    /** How long a slice waits for room before it goes back to its queue. */
    admitWaitMs?: number;
    admitPollMs?: number;
    /** Suspects a quarantine host runs at once. */
    quarantineSize?: number;
    /** The quarantine host; a test passes its own. */
    quarantineHost?: () => SecurityScanSliceHost;
}

/**
 * The slices of one worker, spread over a few slice hosts so one host
 * that dies stops a share of them, not all.
 *
 * A host that dies sends its slices back to their queue: each scan goes
 * on from its last unit. Which slice killed it is not known, so each one
 * it held becomes a suspect, and runs next in one quarantine host, a few
 * at a time, beside no healthy scan. A suspect whose quarantine host dies
 * too runs there alone, one at a time; one that kills the host alone is
 * the cause, and only that slice fails. A slice that ends is cleared. So a
 * crash costs at most one extra process, and never fails a bystander.
 *
 * A host takes a slice only under admitHeapRatio of its heap ceiling; a
 * slice that finds no room waits, and past admitWaitMs goes back to its
 * queue. A host is replaced after recycleAfter slices, or past
 * recycleHeapRatio, once the slices it holds end: whatever the earlier
 * slices left behind goes with it.
 */
export class SecurityScanSlicePool {
    private readonly hosts: SecurityScanSliceHost[];
    private quarantine?: SecurityScanSliceHost;
    /** A suspect runs alone in quarantine: nothing else starts there. */
    private aloneInQuarantine = false;
    /** Hosts lost under each job's slice, while it is a suspect. */
    private readonly suspects = new Map<string, number>();

    constructor(private readonly options: SlicePoolOptions = {}) {
        const count = Math.max(1, options.hosts ?? 1);
        this.hosts = Array.from(
            { length: count },
            (_, i) =>
                new SecurityScanSliceHost({ ...options, name: `host-${i}` }),
        );
    }

    get inFlight(): number {
        return (
            this.hosts.reduce((sum, host) => sum + host.inFlight, 0) +
            (this.quarantine?.inFlight ?? 0)
        );
    }

    async run(
        jobId: string,
        options: RunSecurityScanSliceChildOptions = {},
    ): Promise<void> {
        const lost = this.suspects.get(jobId) ?? 0;
        if (lost > 0) return this.runQuarantined(jobId, lost >= 2, options);
        const ratio = this.options.admitHeapRatio ?? 0.7;
        try {
            await this.withRoom(
                jobId,
                options.abortSignal,
                () => {
                    const open = this.hosts.filter((h) => h.accepts(ratio));
                    return open.length
                        ? open.reduce((a, b) =>
                              b.inFlight < a.inFlight ? b : a,
                          )
                        : undefined;
                },
                (host) => host.run(jobId, options),
            );
        } catch (error) {
            if (isSliceHostLostExit(error)) this.suspect(jobId);
            throw error;
        }
    }

    private async runQuarantined(
        jobId: string,
        alone: boolean,
        options: RunSecurityScanSliceChildOptions,
    ): Promise<void> {
        const size = this.options.quarantineSize ?? 4;
        const ratio = this.options.admitHeapRatio ?? 0.7;
        let entered = false;
        try {
            await this.withRoom(
                jobId,
                options.abortSignal,
                () => {
                    const q = this.quarantineHost();
                    if (this.aloneInQuarantine || !q.accepts(ratio)) return;
                    if (alone ? q.inFlight > 0 : q.inFlight >= size) return;
                    return q;
                },
                (host) => {
                    entered = true;
                    if (alone) this.aloneInQuarantine = true;
                    logger.warn({
                        message: `Security-scan slice for job ${jobId} runs in quarantine${alone ? ', alone' : ''}: its host died under it before`,
                        context: 'SecurityScanSliceRunner',
                        metadata: { jobId, alone, inQuarantine: host.inFlight },
                    });
                    return host.run(jobId, options);
                },
            );
            this.suspects.delete(jobId);
        } catch (error) {
            if (!isSliceHostLostExit(error)) throw error;
            if (!alone) {
                // Still not known which slice it was: next time, alone.
                this.suspect(jobId);
                throw error;
            }
            // Alone in its host, and the host died again: this slice is
            // what kills it. It fails, the other scans go on.
            this.suspects.delete(jobId);
            throw new SliceChildExitError({
                jobId,
                code: null,
                signal: error.signal ?? 'host-lost-alone',
            });
        } finally {
            if (alone && entered) this.aloneInQuarantine = false;
        }
    }

    private quarantineHost(): SecurityScanSliceHost {
        this.quarantine ??=
            this.options.quarantineHost?.() ??
            new SecurityScanSliceHost({ ...this.options, name: 'quarantine' });
        return this.quarantine;
    }

    private suspect(jobId: string): void {
        this.suspects.set(jobId, (this.suspects.get(jobId) ?? 0) + 1);
        // A slice that never comes back (scan cancelled) must not keep its
        // entry forever.
        if (this.suspects.size > 10_000) {
            const oldest = this.suspects.keys().next().value;
            if (oldest) this.suspects.delete(oldest);
        }
    }

    /**
     * Wait until pick() names a host, then start the slice there in the
     * same tick: two slices never take the same last seat.
     */
    private async withRoom(
        jobId: string,
        abortSignal: AbortSignal | undefined,
        pick: () => SecurityScanSliceHost | undefined,
        start: (host: SecurityScanSliceHost) => Promise<void>,
    ): Promise<void> {
        const waitMs = this.options.admitWaitMs ?? SECURITY_SCAN_ADMIT_WAIT_MS;
        const pollMs = this.options.admitPollMs ?? 2_000;
        const until = Date.now() + waitMs;
        let logged = false;
        for (;;) {
            const host = abortSignal?.aborted ? undefined : pick();
            if (host) return start(host);
            if (abortSignal?.aborted || Date.now() >= until) {
                // Back to its queue, as a preempted slice: no host had room.
                throw new SliceChildExitError({
                    jobId,
                    code: SECURITY_SCAN_SLICE_EXIT_PREEMPTED,
                    signal: abortSignal?.aborted ? null : 'no-room',
                });
            }
            if (!logged) {
                logged = true;
                logger.warn({
                    message: `Security-scan slice for job ${jobId} waits: no slice host has room`,
                    context: 'SecurityScanSliceRunner',
                    metadata: { jobId, inFlight: this.inFlight },
                });
            }
            await new Promise((resolve) => setTimeout(resolve, pollMs));
        }
    }
}

/**
 * Memory this container may use: the cgroup's limit (ECS task, compose
 * mem_limit), else the machine's.
 */
export function containerMemoryBytes(
    read: (path: string) => string = (path) => readFileSync(path, 'utf8'),
    machine: number = totalmem(),
): number {
    for (const path of [
        '/sys/fs/cgroup/memory.max',
        '/sys/fs/cgroup/memory/memory.limit_in_bytes',
    ]) {
        try {
            const value = Number(read(path).trim());
            // cgroup v1 writes a huge number for "no limit".
            if (Number.isFinite(value) && value > 0 && value < machine) {
                return value;
            }
        } catch {
            // Not this cgroup version.
        }
    }
    return machine;
}

/**
 * Heap ceiling per host: the hosts share 60% of the container; the rest is
 * the parent (~450 MB), a quarantine host after a crash (a few slices, near
 * its boot size) and what V8 holds beyond the heap.
 */
export function sliceHostHeapMb(memoryBytes: number, hosts: number): number {
    const share = (memoryBytes * 0.6) / Math.max(1, hosts) / 2 ** 20;
    return Math.max(512, Math.floor(share));
}

function envInt(name: string, fallback: number): number {
    const value = Number(process.env[name]);
    return Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

let sharedPool: SecurityScanSlicePool | undefined;

/** Run one slice in this worker's pool of slice hosts. */
export function runSecurityScanSliceChild(
    jobId: string,
    options: RunSecurityScanSliceChildOptions = {},
): Promise<void> {
    if (!sharedPool) {
        const hosts = envInt('SECURITY_SCAN_SLICE_HOSTS', 2);
        sharedPool = new SecurityScanSlicePool({
            hosts,
            heapMb: sliceHostHeapMb(containerMemoryBytes(), hosts),
            recycleAfter: envInt('SECURITY_SCAN_SLICE_HOST_RECYCLE_AFTER', 500),
            recycleHeapRatio: 0.85,
            admitHeapRatio: 0.7,
        });
    }
    return sharedPool.run(jobId, options);
}
