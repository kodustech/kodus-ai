import { fork, type ChildProcess } from 'child_process';

import { createLogger } from '@libs/core/log/logger';
import {
    isSliceChildExitError,
    SliceChildExitError,
} from '@libs/core/workflow/domain/errors/slice-child-exit.error';

import {
    SECURITY_SCAN_PARENT_WAIT_MS,
    SECURITY_SCAN_SLICE_EXIT_PREEMPTED,
    SECURITY_SCAN_SLICE_HOST_ENV,
} from './security-scan-runtime';

const logger = createLogger('SecurityScanSliceRunner');

/** Parent to host: start a slice, or stop one. */
export type SliceHostCommand =
    | { type: 'run'; runId: string; jobId: string }
    | { type: 'abort'; runId: string };

/** Host to parent: a slice ended with this code (0, 1, or preempted). */
export type SliceHostReply = { type: 'exit'; runId: string; code: number };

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
 * One child process of the same worker entry runs every slice this worker
 * holds, side by side. Before, each slice forked its own child, and each
 * child booted the whole worker (~1 GB): ten slices were ten heaps. The
 * engine itself costs a few MB per scan, so the heap is paid once here.
 *
 * The parent keeps the AMQP consumer, the inbox heartbeats and the ECS
 * health probe on its own event loop, as before (#2601). A slice the
 * parent aborts is stopped inside the host, not by killing it, so the
 * other slices go on. A host that dies fails every slice it held the way
 * a dead child did, and the next slice forks a new host.
 */
export class SecurityScanSliceHost {
    private child?: ChildProcess;
    private readonly pending = new Map<string, PendingSlice>();
    private nextRunId = 0;

    constructor(private readonly options: SliceHostOptions = {}) {}

    get inFlight(): number {
        return this.pending.size;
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

            logger.log({
                message: `Running security-scan slice for job ${jobId} in the slice host`,
                context: 'SecurityScanSliceRunner',
                metadata: {
                    jobId,
                    runId,
                    inFlight: this.pending.size,
                    hostPid: this.child?.pid,
                },
            });
            this.send({ type: 'run', runId, jobId });

            options.abortSignal?.addEventListener('abort', onAbort, {
                once: true,
            });
            if (options.abortSignal?.aborted) onAbort();
        });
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
            // Not the parent's flags: a dev parent's --inspect port is taken.
            execArgv: [],
            stdio: 'inherit',
        });
        this.child = child;

        logger.log({
            message: 'Forked the security-scan slice host',
            context: 'SecurityScanSliceRunner',
            metadata: { hostPid: child.pid, scriptPath },
        });

        child.on('message', (message: SliceHostReply) => {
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
            this.child = undefined;
            const held = [...this.pending.values()];
            logger.error({
                message: `Security-scan slice host ended (${code ?? signal}) holding ${held.length} slices`,
                context: 'SecurityScanSliceRunner',
                metadata: { hostPid: child.pid, code, signal },
            });
            for (const slice of held) {
                slice.reject(
                    new SliceChildExitError({
                        jobId: slice.jobId,
                        // A host that exits 0 while it holds slices still
                        // lost them; never report that as a success.
                        code: code === 0 ? null : code,
                        signal: signal ?? (code === 0 ? 'host-exited' : null),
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
                metadata: { hostPid: child.pid },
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
                metadata: { runId: command.runId },
            });
        });
    }
}

let sharedHost: SecurityScanSliceHost | undefined;

/** Run one slice in this worker's slice host, forking it on first use. */
export function runSecurityScanSliceChild(
    jobId: string,
    options: RunSecurityScanSliceChildOptions = {},
): Promise<void> {
    sharedHost ??= new SecurityScanSliceHost();
    return sharedHost.run(jobId, options);
}
