import { getHeapStatistics } from 'v8';

import { createLogger } from '@libs/core/log/logger';
import {
    isSlicePreemptedError,
    SlicePreemptedError,
} from '@libs/core/workflow/domain/errors/slice-preempted.error';
import {
    IJobProcessorService,
    JOB_PROCESSOR_SERVICE_TOKEN,
} from '@libs/core/workflow/domain/contracts/job-processor.service.contract';
import { SECURITY_SCAN_SLICE_EXIT_PREEMPTED } from '@libs/core/workflow/infrastructure/security-scan-runtime';
import type {
    SliceHostCommand,
    SliceHostReply,
} from '@libs/core/workflow/infrastructure/security-scan-slice.runner';

const logger = createLogger('SecurityScanSliceProcess');

export type SliceAppContext = {
    get<T>(token: unknown): T;
    close(): Promise<void>;
};

export type SliceHostProcess = {
    on(event: 'message', listener: (message: SliceHostCommand) => void): void;
    once(event: string, listener: () => void): void;
    removeAllListeners(event: string): void;
    send?(message: SliceHostReply): boolean;
};

/**
 * Slice host entry: run every slice the parent sends, side by side, in
 * this one Nest context. An abort from the parent, or SIGTERM, stops a
 * slice with SlicePreemptedError so it releases its sandbox and leaves
 * the scan RUNNING. The host stops when the parent goes away or on
 * SIGTERM, once the slices it holds answered. Returns the exit code.
 */
export function runSecurityScanSliceHost(
    appContext: SliceAppContext,
    options?: {
        process?: SliceHostProcess;
        onError?: (error: Error, jobId: string) => void;
        /** How often the host tells the parent its heap; 0 turns it off. */
        heapReportMs?: number;
    },
): Promise<number> {
    const proc = options?.process ?? (process as unknown as SliceHostProcess);
    const processor = appContext.get<IJobProcessorService>(
        JOB_PROCESSOR_SERVICE_TOKEN,
    );
    const running = new Map<string, AbortController>();
    let stopping = false;

    return new Promise<number>((resolveExit) => {
        let closed = false;
        // The parent admits a slice only where the heap has room, and
        // replaces a host that grew too much.
        const reportHeap = () => {
            const heap = getHeapStatistics();
            try {
                proc.send?.({
                    type: 'heap',
                    used: heap.used_heap_size,
                    limit: heap.heap_size_limit,
                });
            } catch {
                // The parent is gone; the host stops on disconnect.
            }
        };
        const heapReportMs = options?.heapReportMs ?? 5_000;
        const heapTimer =
            heapReportMs > 0
                ? setInterval(reportHeap, heapReportMs)
                : undefined;
        heapTimer?.unref();
        const closeWhenIdle = () => {
            if (!stopping || running.size > 0 || closed) return;
            closed = true;
            clearInterval(heapTimer);
            proc.removeAllListeners('message');
            void closeQuietly(appContext).then(() => resolveExit(0));
        };

        const reply = (runId: string, code: number) => {
            try {
                proc.send?.({ type: 'exit', runId, code });
            } catch (error) {
                // The parent is gone; its slices are already requeued or
                // stealable from their claim.
                logger.warn({
                    message: 'Security-scan slice host could not reply',
                    context: 'SecurityScanSliceProcess',
                    error,
                    metadata: { runId, code },
                });
            }
        };

        const start = async (runId: string, jobId: string) => {
            const abort = new AbortController();
            running.set(runId, abort);
            if (stopping) abort.abort(new SlicePreemptedError());
            let code = 0;
            try {
                await processor.process(jobId, abort.signal);
            } catch (error) {
                const err =
                    error instanceof Error ? error : new Error(String(error));
                options?.onError?.(err, jobId);
                code = isSlicePreemptedError(err)
                    ? SECURITY_SCAN_SLICE_EXIT_PREEMPTED
                    : 1;
            } finally {
                running.delete(runId);
            }
            reply(runId, code);
            reportHeap();
            closeWhenIdle();
        };

        proc.on('message', (command) => {
            if (command?.type === 'run') {
                void start(command.runId, command.jobId);
                return;
            }
            if (command?.type === 'abort') {
                running.get(command.runId)?.abort(new SlicePreemptedError());
            }
        });

        const stop = () => {
            stopping = true;
            for (const abort of running.values()) {
                abort.abort(new SlicePreemptedError());
            }
            closeWhenIdle();
        };
        proc.once('SIGTERM', stop);
        proc.once('SIGINT', stop);
        proc.once('disconnect', stop);
    });
}

async function closeQuietly(appContext: SliceAppContext): Promise<void> {
    try {
        await appContext.close();
    } catch (error) {
        logger.error({
            message: 'Security-scan slice host failed to close Nest',
            context: 'SecurityScanSliceProcess',
            error,
        });
    }
}
