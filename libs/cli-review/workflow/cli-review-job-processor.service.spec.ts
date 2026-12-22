import { CliReviewJobProcessorService } from './cli-review-job-processor.service';
import { JobStatus } from '@libs/core/workflow/domain/enums/job-status.enum';
import { ErrorClassification } from '@libs/core/workflow/domain/enums/error-classification.enum';

describe('CliReviewJobProcessorService', () => {
    const job = {
        id: 'job-1',
        correlationId: 'corr-1',
        workflowType: 'cli_code_review',
        payload: {
            organizationAndTeamData: {
                organizationId: 'org-1',
                teamId: 'team-1',
            },
            input: { diff: '--- a\n+++ b' },
        },
        metadata: {},
    };

    let jobRepository: { findOne: jest.Mock; update: jest.Mock };
    let executeCliReviewUseCase: { execute: jest.Mock };
    let rateLimitGate: { check: jest.Mock };
    let byokGate: { tryEnter: jest.Mock; deferJob: jest.Mock };
    let processor: CliReviewJobProcessorService;

    beforeEach(() => {
        jobRepository = {
            findOne: jest.fn(async () => job),
            update: jest.fn(async () => undefined),
        };
        executeCliReviewUseCase = {
            execute: jest.fn(async () => ({ ok: true })),
        };
        rateLimitGate = { check: jest.fn(async () => undefined) };
        byokGate = {
            tryEnter: jest.fn(async () => ({ kind: 'unlimited' })),
            deferJob: jest.fn(async () => undefined),
        };
        processor = new CliReviewJobProcessorService(
            jobRepository as any,
            executeCliReviewUseCase as any,
            rateLimitGate as any,
            byokGate as any,
        );
    });

    it('runs the review and completes when the gate is unlimited', async () => {
        await processor.process('job-1');

        expect(executeCliReviewUseCase.execute).toHaveBeenCalledTimes(1);
        expect(jobRepository.update).toHaveBeenCalledWith(
            'job-1',
            expect.objectContaining({ status: JobStatus.COMPLETED }),
        );
    });

    // #2234/F1: a CLI review originates BYOK calls like a PR review does;
    // it used to bypass the concurrency gate entirely.
    describe('BYOK concurrency gate', () => {
        it('defers the job when no slot is free, without running the review', async () => {
            byokGate.tryEnter.mockResolvedValue({
                kind: 'deferred',
                delayMs: 15_000,
                deferredCount: 1,
            });

            await processor.process('job-1');

            expect(byokGate.deferJob).toHaveBeenCalledTimes(1);
            expect(executeCliReviewUseCase.execute).not.toHaveBeenCalled();
            expect(jobRepository.update).not.toHaveBeenCalled();
        });

        it('fails the job when the gate exhausts, without running the review', async () => {
            byokGate.tryEnter.mockResolvedValue({
                kind: 'exhausted',
                deferredCount: 11,
            });

            await processor.process('job-1');

            expect(executeCliReviewUseCase.execute).not.toHaveBeenCalled();
            expect(jobRepository.update).toHaveBeenCalledWith(
                'job-1',
                expect.objectContaining({
                    status: JobStatus.FAILED,
                    errorClassification: ErrorClassification.PERMANENT,
                    lastError: expect.stringContaining(
                        'No BYOK concurrency slot',
                    ),
                }),
            );
        });

        it('releases the slot when the review completes', async () => {
            const release = jest.fn(async () => undefined);
            byokGate.tryEnter.mockResolvedValue({
                kind: 'acquired',
                lock: { release, isReleased: () => false },
            });

            await processor.process('job-1');

            expect(release).toHaveBeenCalledTimes(1);
        });

        it('releases the slot when the review fails', async () => {
            const release = jest.fn(async () => undefined);
            byokGate.tryEnter.mockResolvedValue({
                kind: 'acquired',
                lock: { release, isReleased: () => false },
            });
            executeCliReviewUseCase.execute.mockRejectedValue(
                new Error('boom'),
            );

            await expect(processor.process('job-1')).rejects.toThrow('boom');

            expect(release).toHaveBeenCalledTimes(1);
        });

        // The PROCESSING status update sits inside the try: a throw from it
        // must still release the acquired slot. The lock carries no TTL, so
        // a skipped release would leak the slot for the life of the process.
        it('releases the slot when the PROCESSING status update throws', async () => {
            const release = jest.fn(async () => undefined);
            byokGate.tryEnter.mockResolvedValue({
                kind: 'acquired',
                lock: { release, isReleased: () => false },
            });
            jobRepository.update.mockRejectedValueOnce(new Error('db down'));

            await expect(processor.process('job-1')).rejects.toThrow('db down');

            expect(release).toHaveBeenCalledTimes(1);
            expect(executeCliReviewUseCase.execute).not.toHaveBeenCalled();
        });
    });
});
