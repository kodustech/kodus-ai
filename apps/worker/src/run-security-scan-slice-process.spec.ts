import { EventEmitter } from 'events';

import { JOB_PROCESSOR_SERVICE_TOKEN } from '@libs/core/workflow/domain/contracts/job-processor.service.contract';
import {
    isSlicePreemptedError,
    SlicePreemptedError,
} from '@libs/core/workflow/domain/errors/slice-preempted.error';
import { SECURITY_SCAN_SLICE_EXIT_PREEMPTED } from '@libs/core/workflow/infrastructure/security-scan-runtime';

import {
    runSecurityScanSliceHost,
    type SliceAppContext,
    type SliceHostProcess,
} from './run-security-scan-slice-process';

/** A processor whose slices stay open until finished or aborted. */
function controllableProcessor() {
    const open = new Map<string, () => void>();
    const processor = {
        process: jest.fn(
            (jobId: string, signal: AbortSignal) =>
                new Promise<void>((resolve, reject) => {
                    open.set(jobId, resolve);
                    signal.addEventListener('abort', () =>
                        reject(
                            isSlicePreemptedError(signal.reason)
                                ? signal.reason
                                : new Error('aborted'),
                        ),
                    );
                }),
        ),
    };
    return { processor, finish: (jobId: string) => open.get(jobId)?.() };
}

function fakeProcess() {
    const proc = new EventEmitter() as EventEmitter & SliceHostProcess;
    const replies: unknown[] = [];
    const heaps: unknown[] = [];
    proc.send = jest.fn((message) => {
        (message.type === 'heap' ? heaps : replies).push(message);
        return true;
    });
    return { proc, replies, heaps };
}

function context(processor: unknown): SliceAppContext {
    return {
        get: jest.fn((token) => {
            expect(token).toBe(JOB_PROCESSOR_SERVICE_TOKEN);
            return processor;
        }) as SliceAppContext['get'],
        close: jest.fn().mockResolvedValue(undefined),
    };
}

const flush = () => new Promise((r) => setImmediate(r));

describe('runSecurityScanSliceHost', () => {
    it('runs slices side by side and replies for each', async () => {
        const { processor, finish } = controllableProcessor();
        const { proc, replies } = fakeProcess();
        const app = context(processor);

        void runSecurityScanSliceHost(app, { process: proc });
        proc.emit('message', { type: 'run', runId: '1', jobId: 'job-1' });
        proc.emit('message', { type: 'run', runId: '2', jobId: 'job-2' });
        expect(processor.process).toHaveBeenCalledTimes(2);

        finish('job-2');
        await flush();
        expect(replies).toEqual([{ type: 'exit', runId: '2', code: 0 }]);
        finish('job-1');
        await flush();
        expect(replies).toContainEqual({ type: 'exit', runId: '1', code: 0 });
        expect(app.close).not.toHaveBeenCalled();
    });

    it('preempts only the slice the parent aborts', async () => {
        const { processor, finish } = controllableProcessor();
        const { proc, replies } = fakeProcess();
        const onError = jest.fn();

        void runSecurityScanSliceHost(context(processor), {
            process: proc,
            onError,
        });
        proc.emit('message', { type: 'run', runId: '1', jobId: 'job-1' });
        proc.emit('message', { type: 'run', runId: '2', jobId: 'job-2' });
        proc.emit('message', { type: 'abort', runId: '1' });
        await flush();

        expect(replies).toEqual([
            {
                type: 'exit',
                runId: '1',
                code: SECURITY_SCAN_SLICE_EXIT_PREEMPTED,
            },
        ]);
        expect(onError).toHaveBeenCalledWith(
            expect.any(SlicePreemptedError),
            'job-1',
        );
        finish('job-2');
        await flush();
        expect(replies).toContainEqual({ type: 'exit', runId: '2', code: 0 });
    });

    it('tells the parent its heap after each slice', async () => {
        const processor = { process: jest.fn().mockResolvedValue(undefined) };
        const { proc, heaps } = fakeProcess();

        void runSecurityScanSliceHost(context(processor), {
            process: proc,
            heapReportMs: 0,
        });
        proc.emit('message', { type: 'run', runId: '1', jobId: 'job-1' });
        await flush();

        expect(heaps).toEqual([
            {
                type: 'heap',
                used: expect.any(Number),
                limit: expect.any(Number),
            },
        ]);
    });

    it('replies 1 for a slice that failed', async () => {
        const processor = {
            process: jest.fn().mockRejectedValue(new Error('boom')),
        };
        const { proc, replies } = fakeProcess();

        void runSecurityScanSliceHost(context(processor), { process: proc });
        proc.emit('message', { type: 'run', runId: '1', jobId: 'job-1' });
        await flush();

        expect(replies).toEqual([{ type: 'exit', runId: '1', code: 1 }]);
    });

    it('on SIGTERM preempts every slice, then closes and exits 0', async () => {
        const { processor } = controllableProcessor();
        const { proc, replies } = fakeProcess();
        const app = context(processor);

        const done = runSecurityScanSliceHost(app, { process: proc });
        proc.emit('message', { type: 'run', runId: '1', jobId: 'job-1' });
        proc.emit('message', { type: 'run', runId: '2', jobId: 'job-2' });
        proc.emit('SIGTERM');

        await expect(done).resolves.toBe(0);
        expect(replies).toEqual([
            {
                type: 'exit',
                runId: '1',
                code: SECURITY_SCAN_SLICE_EXIT_PREEMPTED,
            },
            {
                type: 'exit',
                runId: '2',
                code: SECURITY_SCAN_SLICE_EXIT_PREEMPTED,
            },
        ]);
        expect(app.close).toHaveBeenCalledTimes(1);
    });

    it('stops when the parent disconnects, even when close throws', async () => {
        const processor = { process: jest.fn() };
        const { proc } = fakeProcess();
        const app = context(processor);
        (app.close as jest.Mock).mockRejectedValue(new Error('langfuse flush'));

        const done = runSecurityScanSliceHost(app, { process: proc });
        proc.emit('disconnect');

        await expect(done).resolves.toBe(0);
        expect(app.close).toHaveBeenCalled();
    });
});
