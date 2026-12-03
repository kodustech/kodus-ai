import { ClaimConflictError } from '../domain/errors/claim-conflict.error';
import { RecordedJobFailure } from '../domain/errors/recorded-job-failure.error';
import { runWithTimeout } from './run-with-timeout';
import { JobProcessorRouterService } from './job-processor-router.service';
import { SlicePreemptedError } from '@libs/core/workflow/domain/errors/slice-preempted.error';
import { WorkflowType } from '@libs/core/workflow/domain/enums/workflow-type.enum';

describe('runWithTimeout (router core)', () => {
    afterEach(() => {
        jest.useRealTimers();
    });

    it('aborts the AbortSignal when the deadline hits', async () => {
        jest.useFakeTimers();
        let capturedSignal: AbortSignal | undefined;
        const work = (signal: AbortSignal) => {
            capturedSignal = signal;
            return new Promise<void>(() => {}); // never resolves
        };

        const racing = runWithTimeout(
            work,
            105 * 60 * 1000,
            'timeout after 6300000ms',
        );
        // Suppress unhandled rejection — we assert on it below
        racing.catch(() => {});

        await jest.advanceTimersByTimeAsync(105 * 60 * 1000 + 1);

        await expect(racing).rejects.toThrow('timeout after 6300000ms');
        expect(capturedSignal?.aborted).toBe(true);
        expect(capturedSignal?.reason.name).toBe('AbortError');
    });

    it('returns the work result without aborting when it finishes in time', async () => {
        let capturedSignal: AbortSignal | undefined;
        const work = async (signal: AbortSignal) => {
            capturedSignal = signal;
            return 'done';
        };

        const result = await runWithTimeout(work, 1_000, 'should not fire');

        expect(result).toBe('done');
        expect(capturedSignal?.aborted).toBe(false);
    });

    it('propagates errors from the work without aborting the signal', async () => {
        let capturedSignal: AbortSignal | undefined;
        const work = async (signal: AbortSignal) => {
            capturedSignal = signal;
            throw new Error('processor exploded');
        };

        await expect(runWithTimeout(work, 1_000, 'unused')).rejects.toThrow(
            'processor exploded',
        );
        expect(capturedSignal?.aborted).toBe(false);
    });

    it('clears the timer in the finally block so no orphan timeouts leak', async () => {
        jest.useFakeTimers();
        const clearSpy = jest.spyOn(global, 'clearTimeout');

        await runWithTimeout(async () => 'ok', 1_000, 'unused');

        expect(clearSpy).toHaveBeenCalled();
        clearSpy.mockRestore();
    });
});

describe('JobProcessorRouterService slice preempt', () => {
    it('does not mark the job FAILED when the slice was preempted', async () => {
        const jobRepository = {
            findOne: jest.fn().mockResolvedValue({
                workflowType: WorkflowType.SECURITY_SCAN,
            }),
            update: jest.fn(),
        };
        const securityScanProcessor = {
            process: jest.fn().mockRejectedValue(new SlicePreemptedError()),
        };
        const unused = {} as never;
        const router = new JobProcessorRouterService(
            jobRepository as never,
            unused,
            unused,
            unused,
            unused,
            unused,
            unused,
            securityScanProcessor as never,
        );

        await expect(router.process('job-1')).rejects.toBeInstanceOf(
            SlicePreemptedError,
        );
        expect(jobRepository.update).not.toHaveBeenCalled();
    });
});

it.each([
    new RecordedJobFailure('Repository graph build failed temporarily'),
    new ClaimConflictError(),
])(
    'preserves the graph processor state when the router receives %p',
    async (error) => {
        const jobs = {
            findOne: jest.fn().mockResolvedValue({
                workflowType: WorkflowType.AST_GRAPH_BUILD,
            }),
            update: jest.fn(),
        };
        const unused = {} as never;
        const router = new JobProcessorRouterService(
            jobs as never,
            unused,
            unused,
            unused,
            {
                process: async () => {
                    throw error;
                },
            } as never,
            unused,
            unused,
            unused,
        );
        await expect(router.process('job-1')).rejects.toBe(error);
        expect(jobs.update).not.toHaveBeenCalled();
    },
);

describe('JobProcessorRouterService attempts and deletion guard', () => {
    const unused = {} as never;
    const build = (opts: {
        job: Record<string, unknown>;
        process: jest.Mock;
        deleting?: boolean;
    }) => {
        const jobs = {
            findOne: jest.fn().mockResolvedValue(opts.job),
            update: jest.fn().mockResolvedValue({}),
        };
        const attempts = {
            start: jest.fn().mockResolvedValue(undefined),
            settle: jest.fn().mockResolvedValue(undefined),
        };
        const guard = {
            isDeleting: jest.fn().mockResolvedValue(Boolean(opts.deleting)),
        };
        const router = new JobProcessorRouterService(
            jobs as never,
            { process: opts.process } as never,
            unused,
            unused,
            unused,
            unused,
            unused,
            unused,
            attempts as never,
            guard as never,
        );
        return { router, jobs, attempts, guard };
    };

    it('records an attempt and settles it when the processor finishes', async () => {
        const { router, attempts } = build({
            job: {
                uuid: 'job-1',
                workflowType: WorkflowType.CODE_REVIEW,
                organizationId: 'org-1',
            },
            process: jest.fn().mockResolvedValue(undefined),
        });

        await router.process('job-1');

        expect(attempts.start).toHaveBeenCalledWith(
            expect.objectContaining({
                jobId: 'job-1',
                organizationId: 'org-1',
                workflowType: WorkflowType.CODE_REVIEW,
                executorId: expect.any(String),
            }),
        );
        const attemptId = attempts.start.mock.calls[0][0].uuid;
        expect(attempts.settle).toHaveBeenCalledWith(attemptId);
    });

    it('settles an attempt only when work that ignored the timeout really stops', async () => {
        jest.useFakeTimers();
        let finish: () => void = () => undefined;
        const { router, attempts, jobs } = build({
            job: {
                uuid: 'job-2',
                workflowType: WorkflowType.CODE_REVIEW,
                organizationId: 'org-1',
            },
            // Ignores the abort signal and keeps going past the deadline.
            process: jest.fn(
                () => new Promise<void>((resolve) => (finish = resolve)),
            ),
        });

        const running = router.process('job-2');
        running.catch(() => undefined);
        await jest.advanceTimersByTimeAsync(2 * 60 * 60 * 1000);
        await expect(running).rejects.toThrow(/timeout after/);
        expect(jobs.update).toHaveBeenCalledWith(
            'job-2',
            expect.objectContaining({ status: 'FAILED' }),
        );
        expect(attempts.settle).not.toHaveBeenCalled();

        finish();
        await jest.advanceTimersByTimeAsync(0);
        expect(attempts.settle).toHaveBeenCalledTimes(1);
        jest.useRealTimers();
    });

    it('settles an attempt whose processor fails', async () => {
        const { router, attempts } = build({
            job: {
                uuid: 'job-3',
                workflowType: WorkflowType.CODE_REVIEW,
                organizationId: 'org-1',
            },
            process: jest.fn().mockRejectedValue(new Error('boom')),
        });

        await expect(router.process('job-3')).rejects.toThrow('boom');
        expect(attempts.settle).toHaveBeenCalledTimes(1);
    });

    it("cancels a deleting organization's job without running it", async () => {
        const process = jest.fn();
        const { router, jobs, attempts } = build({
            job: {
                uuid: 'job-4',
                workflowType: WorkflowType.CODE_REVIEW,
                organizationId: 'org-gone',
            },
            process,
            deleting: true,
        });

        await router.process('job-4');

        expect(process).not.toHaveBeenCalled();
        expect(attempts.start).not.toHaveBeenCalled();
        expect(jobs.update).toHaveBeenCalledWith(
            'job-4',
            expect.objectContaining({ status: 'CANCELLED' }),
        );
    });

    it('still runs the job when recording the attempt fails', async () => {
        const process = jest.fn().mockResolvedValue(undefined);
        const { router, attempts } = build({
            job: {
                uuid: 'job-5',
                workflowType: WorkflowType.CODE_REVIEW,
                organizationId: 'org-1',
            },
            process,
        });
        attempts.start.mockRejectedValue(new Error('db down'));

        await router.process('job-5');

        expect(process).toHaveBeenCalled();
    });
});
