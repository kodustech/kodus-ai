import { createLogger } from '@libs/core/log/logger';
import { Injectable, Inject } from '@nestjs/common';

import { JobStatus } from '@libs/core/workflow/domain/enums/job-status.enum';
import {
    WORKFLOW_JOB_REPOSITORY_TOKEN,
    IWorkflowJobRepository,
} from '@libs/core/workflow/domain/contracts/workflow-job.repository.contract';
import { IJobProcessorService } from '@libs/core/workflow/domain/contracts/job-processor.service.contract';
import { ErrorClassification } from '@libs/core/workflow/domain/enums/error-classification.enum';

import { ExecuteCliReviewUseCase } from '@libs/cli-review/application/use-cases/execute-cli-review.use-case';
import { CliReviewJobPayload } from './cli-review-job.types';
import { raceWithAbortSignal } from '@libs/core/workflow/infrastructure/abort-signal-race';
import {
    IRateLimitGateService,
    RATE_LIMIT_GATE_SERVICE_TOKEN,
} from '@libs/core/workflow/domain/contracts/rate-limit-gate.service.contract';
import { PlatformType } from '@libs/core/domain/enums/platform-type.enum';
import { classifyGitHubError } from '@libs/core/workflow/domain/errors/classify-github-error';
import { ByokConcurrencyGateService } from '@libs/code-review/workflow/byok-concurrency-gate.service';
import type { DistributedLock } from '@libs/core/workflow/infrastructure/distributed-lock.service';

@Injectable()
export class CliReviewJobProcessorService implements IJobProcessorService {
    private readonly logger = createLogger(CliReviewJobProcessorService.name);

    constructor(
        @Inject(WORKFLOW_JOB_REPOSITORY_TOKEN)
        private readonly jobRepository: IWorkflowJobRepository,
        private readonly executeCliReviewUseCase: ExecuteCliReviewUseCase,
        @Inject(RATE_LIMIT_GATE_SERVICE_TOKEN)
        private readonly rateLimitGate: IRateLimitGateService,
        private readonly byokConcurrencyGateService: ByokConcurrencyGateService,
    ) {}

    async process(jobId: string, signal?: AbortSignal): Promise<void> {
        const job = await this.jobRepository.findOne(jobId);
        if (!job) {
            throw new Error(`CLI review job ${jobId} not found`);
        }

        if (signal?.aborted) {
            throw new Error(`Job ${jobId} aborted before start`);
        }

        const payload = job.payload as CliReviewJobPayload;
        if (
            !payload?.organizationAndTeamData ||
            !payload?.input
        ) {
            throw new Error(
                `Invalid CLI review payload for job ${jobId}: missing required fields`,
            );
        }

        // Pre-check the GitHub rate-limit bucket. If exhausted, the gate
        // throws RateLimitError(resetAt) and the consumer error handler
        // republishes with a delay aligned to the bucket reset instead
        // of burning the full router timeout. Non-GitHub platforms pass
        // through silently inside the gate.
        //
        // No GitHub default here: the CLI leaves this undefined for hosts it
        // cannot recognize (any self-managed instance), and claiming GitHub
        // would make the gate probe the GitHub API for organizations that have
        // no GitHub integration at all (#1541).
        await this.rateLimitGate.check(
            payload.organizationAndTeamData,
            payload.gitContext?.inferredPlatform,
        );

        // #2234/F1: a CLI review originates BYOK calls like a PR review
        // does; it used to bypass the concurrency gate entirely, so an org
        // running its reviews under `maxConcurrentRequests = 1` could still
        // have CLI reviews pile onto the same endpoint.
        const admission =
            await this.byokConcurrencyGateService.tryEnter(job);

        if (admission.kind === 'deferred') {
            await this.byokConcurrencyGateService.deferJob(job, admission);
            return;
        }

        if (admission.kind === 'exhausted') {
            // The gate gave up: no BYOK slot ever came free. Record the
            // failure — the CLI waits on this job's status, so silence here
            // would be indistinguishable from a review that found nothing.
            const error = new Error(
                `No BYOK concurrency slot became available after ${admission.deferredCount} attempts. ` +
                    `The CLI review never ran.`,
            );
            error.name = 'ByokConcurrencySlotExhausted';
            this.logger.error({
                message: `CLI review job ${jobId} exhausted the BYOK concurrency gate`,
                error,
                context: CliReviewJobProcessorService.name,
                metadata: { jobId, correlationId: job.correlationId },
            });
            await this.handleFailure(jobId, error);
            return;
        }

        const acquiredLock: DistributedLock | undefined =
            admission.kind === 'acquired' ? admission.lock : undefined;

        try {
            // Inside the try: the slot is acquired above, and a throw from
            // this status update would skip the finally release. The lock
            // carries no TTL, so nothing would reclaim the slot for the life
            // of the process — the org would lose one concurrency slot
            // permanently.
            await this.jobRepository.update(jobId, {
                status: JobStatus.PROCESSING,
                startedAt: new Date(),
            });

            const result = await raceWithAbortSignal(
                this.executeCliReviewUseCase.execute({
                    organizationAndTeamData: payload.organizationAndTeamData,
                    input: payload.input,
                    isTrialMode: payload.isTrialMode,
                    userEmail: payload.userEmail,
                    gitContext: payload.gitContext,
                    cliAuth: payload.cliAuth,
                }),
                signal,
            );

            await this.markCompleted(jobId, result);
        } catch (rawError) {
            // Convert octokit 403/429 into RateLimitError so the
            // consumer error handler can apply the smart delay aligned
            // with the GitHub bucket reset.
            const error = classifyGitHubError(rawError) as Error;
            this.logger.error({
                message: `CLI review job ${jobId} failed`,
                error,
                context: CliReviewJobProcessorService.name,
                metadata: { jobId, correlationId: job.correlationId },
            });

            await this.handleFailure(jobId, error);
            throw error;
        } finally {
            if (acquiredLock && !acquiredLock.isReleased()) {
                try {
                    await acquiredLock.release();
                    this.logger.log({
                        message: `[BYOK-CONCURRENCY-GATE] released slot for CLI review job ${jobId}`,
                        context: CliReviewJobProcessorService.name,
                        metadata: { jobId, correlationId: job.correlationId },
                    });
                } catch (releaseError) {
                    this.logger.error({
                        message:
                            'Failed to release distributed BYOK concurrency slot',
                        error: releaseError,
                        context: CliReviewJobProcessorService.name,
                        metadata: { jobId, correlationId: job.correlationId },
                    });
                }
            }
        }
    }

    async handleFailure(jobId: string, error: Error): Promise<void> {
        await this.jobRepository.update(jobId, {
            status: JobStatus.FAILED,
            errorClassification: ErrorClassification.PERMANENT,
            lastError: error.message,
            failedAt: new Date(),
        } as any);
    }

    async markCompleted(jobId: string, result?: unknown): Promise<void> {
        const job = await this.jobRepository.findOne(jobId);
        const existingMetadata = job?.metadata || {};

        await this.jobRepository.update(jobId, {
            status: JobStatus.COMPLETED,
            completedAt: new Date(),
            metadata: {
                ...existingMetadata,
                result,
            },
        });
    }
}
