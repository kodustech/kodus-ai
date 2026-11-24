import { randomUUID } from 'node:crypto';
import { Injectable, Inject } from '@nestjs/common';
import { updateActivity } from '@libs/core/infrastructure/activity/activity-registry';
import { jobFields } from '@libs/core/infrastructure/activity/job-fields';
import { createLogger } from '@libs/core/log/logger';

import { isClaimConflictError } from '../domain/errors/claim-conflict.error';
import { RecordedJobFailure } from '../domain/errors/recorded-job-failure.error';
import {
    AST_GRAPH_BUILD_TIMEOUT_MS,
    AST_GRAPH_INCREMENTAL_TIMEOUT_MS,
} from '@libs/code-review/domain/graph-job-attempt';
import { runWithTimeout, WorkflowJobTimeoutError } from './run-with-timeout';
import { IJobProcessorRouter } from '@libs/core/workflow/domain/contracts/job-processor-router.contract';
import { IJobProcessorService } from '@libs/core/workflow/domain/contracts/job-processor.service.contract';
import {
    IWorkflowJobRepository,
    WORKFLOW_JOB_REPOSITORY_TOKEN,
} from '@libs/core/workflow/domain/contracts/workflow-job.repository.contract';
import { WorkflowType } from '@libs/core/workflow/domain/enums/workflow-type.enum';
import { JobStatus } from '@libs/core/workflow/domain/enums/job-status.enum';
import { ErrorClassification } from '@libs/core/workflow/domain/enums/error-classification.enum';

import { WebhookProcessingJobProcessorService } from '@libs/automation/webhook-processing/webhook-processing-job.processor';
import { CodeReviewJobProcessorService } from '@libs/code-review/workflow/code-review-job-processor.service';

import { ImplementationVerificationProcessor } from '@libs/code-review/workflow/implementation-verification.processor';
import { AstGraphBuildJobProcessor } from '@libs/code-review/workflow/ast-graph-build-job.processor';
import { AstGraphIncrementalJobProcessor } from '@libs/code-review/workflow/ast-graph-incremental-job.processor';
import { CliReviewJobProcessorService } from '@libs/cli-review/workflow/cli-review-job-processor.service';
import { SecurityScanJobProcessor } from '@libs/security-scan/application/security-scan-job.processor';
import { isSlicePreemptedError } from '@libs/core/workflow/domain/errors/slice-preempted.error';

// App-level timeouts MUST be strictly less than the broker's consumer_timeout
// (7200000ms / 2h in prod — see envs/aws/prod/rabbitmq-ec2.tfvars in kodus-infra).
// The margin lets the app run its cleanup chain (catch → update FAILED →
// releaseLock → throw → errorHandler.republish → channel.ack) BEFORE the broker
// kills the channel, which would otherwise leave the message unacked and only
// freed on a physical worker restart (the symptom seen in 2026-05).
const WEBHOOK_PROCESS_TIMEOUT_MS = 9 * 60 * 1000; // 9 min (broker default 30min)
export const CODE_REVIEW_PROCESS_TIMEOUT_MS = 105 * 60 * 1000; // 1h45min (broker 2h)
const CLI_CODE_REVIEW_PROCESS_TIMEOUT_MS = 28 * 60 * 1000; // 28 min
const CHECK_IMPLEMENTATION_TIMEOUT_MS = 9 * 60 * 1000; // 9 min
// One scan slice: the engine stops starting units at 20 min, the last unit and
// the bookkeeping finish inside this.
const SECURITY_SCAN_TIMEOUT_MS = 34 * 60 * 1000; // 34 min

@Injectable()
export class JobProcessorRouterService
    implements IJobProcessorService, IJobProcessorRouter
{
    private readonly logger = createLogger(JobProcessorRouterService.name);

    constructor(
        @Inject(WORKFLOW_JOB_REPOSITORY_TOKEN)
        private readonly jobRepository: IWorkflowJobRepository,
        private readonly codeReviewProcessor: CodeReviewJobProcessorService,
        private readonly webhookProcessor: WebhookProcessingJobProcessorService,
        private readonly implementationVerificationProcessor: ImplementationVerificationProcessor,
        private readonly astGraphBuildProcessor: AstGraphBuildJobProcessor,
        private readonly astGraphIncrementalProcessor: AstGraphIncrementalJobProcessor,
        private readonly cliReviewProcessor: CliReviewJobProcessorService,
        private readonly securityScanProcessor: SecurityScanJobProcessor,
    ) {}

    async process(jobId: string, signal?: AbortSignal): Promise<void> {
        const job = await this.jobRepository.findOne(jobId);

        if (!job) {
            throw new Error(`Workflow job ${jobId} not found`);
        }

        // Names the job in stall reports even when no pipeline runs
        // (webhooks, chat, AST, sync); a pipeline refines it with its stage.
        updateActivity({ workflowType: job.workflowType, ...jobFields(job) });

        const processor = this.getProcessor(job.workflowType);
        const timeoutMs = this.getProcessTimeoutMs(job.workflowType);
        const timeoutMessage = `Workflow job ${jobId} timeout after ${timeoutMs}ms`;
        const graphAttempt =
            job.workflowType === WorkflowType.AST_GRAPH_BUILD ||
            job.workflowType === WorkflowType.AST_GRAPH_INCREMENTAL
                ? randomUUID()
                : undefined;

        try {
            return await runWithTimeout(
                (timeoutSignal) => {
                    const jobSignal = signal
                        ? AbortSignal.any([timeoutSignal, signal])
                        : timeoutSignal;
                    return graphAttempt
                        ? processor.process(jobId, jobSignal, graphAttempt)
                        : processor.process(jobId, jobSignal);
                },
                timeoutMs,
                graphAttempt
                    ? new WorkflowJobTimeoutError(timeoutMessage)
                    : timeoutMessage,
            );
        } catch (error) {
            if (
                isSlicePreemptedError(error) ||
                isClaimConflictError(error) ||
                error instanceof RecordedJobFailure
            ) {
                throw error;
            }

            if (graphAttempt && error instanceof WorkflowJobTimeoutError) {
                const failed = await this.jobRepository.update(
                    jobId,
                    {
                        status: JobStatus.FAILED,
                        completedAt: new Date(),
                        currentStage: 'FAILED',
                        errorClassification: ErrorClassification.RETRYABLE,
                        lastError: error.message,
                    },
                    JobStatus.PROCESSING,
                    graphAttempt,
                );
                if (failed === null) {
                    const current = await this.jobRepository.findOne(jobId);
                    if (
                        current?.status === JobStatus.COMPLETED ||
                        current?.status === JobStatus.CANCELLED ||
                        (current?.status === JobStatus.FAILED &&
                            current.errorClassification ===
                                ErrorClassification.PERMANENT) ||
                        (current?.status === JobStatus.PROCESSING &&
                            current.metadata?.attemptId !== graphAttempt)
                    )
                        return;
                }
                // The queue still redelivers a timed-out attempt without writing over another owner.
                throw new RecordedJobFailure(error.message);
            }

            const isTimeout = error.message?.includes('timeout after');

            // Always mark job as FAILED when an error occurs (including timeout)
            try {
                await this.jobRepository.update(jobId, {
                    status: JobStatus.FAILED,
                    errorClassification: isTimeout
                        ? ErrorClassification.RETRYABLE
                        : ErrorClassification.PERMANENT,
                    lastError: error.message,
                });

                this.logger.error({
                    message: `Job ${jobId} marked as FAILED${isTimeout ? ' due to timeout' : ''}`,
                    context: JobProcessorRouterService.name,
                    error,
                    metadata: {
                        jobId,
                        workflowType: job.workflowType,
                        isTimeout,
                        timeoutMs,
                    },
                });
            } catch (updateError) {
                this.logger.error({
                    message: `Failed to update job ${jobId} status to FAILED`,
                    context: JobProcessorRouterService.name,
                    error: updateError,
                    metadata: { jobId, originalError: error.message },
                });
            }

            throw error;
        }
    }

    async handleFailure(jobId: string, error: Error): Promise<void> {
        const job = await this.jobRepository.findOne(jobId);

        if (!job) {
            throw new Error(`Workflow job ${jobId} not found`);
        }

        const processor = this.getProcessor(job.workflowType);
        // The router only reports the failure; the landed/not-landed answer a
        // processor may give is its own to act on (#1830 review).
        await processor.handleFailure(jobId, error);
        return;
    }

    async markCompleted(jobId: string, result?: unknown): Promise<void> {
        const job = await this.jobRepository.findOne(jobId);

        if (!job) {
            throw new Error(`Workflow job ${jobId} not found`);
        }

        const processor = this.getProcessor(job.workflowType);
        return await processor.markCompleted(jobId, result);
    }

    private getProcessor(workflowType: WorkflowType): IJobProcessorService {
        switch (workflowType) {
            case WorkflowType.WEBHOOK_PROCESSING:
                return this.webhookProcessor;
            case WorkflowType.CODE_REVIEW:
                return this.codeReviewProcessor;
            case WorkflowType.CLI_CODE_REVIEW:
                return this.cliReviewProcessor;
            case WorkflowType.CHECK_SUGGESTION_IMPLEMENTATION:
                return this.implementationVerificationProcessor;
            case WorkflowType.AST_GRAPH_BUILD:
                return this.astGraphBuildProcessor;
            case WorkflowType.AST_GRAPH_INCREMENTAL:
                return this.astGraphIncrementalProcessor;
            case WorkflowType.SECURITY_SCAN:
                return this.securityScanProcessor;
            default:
                throw new Error(
                    `No processor found for workflow type: ${workflowType}`,
                );
        }
    }

    private getProcessTimeoutMs(workflowType: WorkflowType): number {
        switch (workflowType) {
            case WorkflowType.WEBHOOK_PROCESSING:
                return WEBHOOK_PROCESS_TIMEOUT_MS;
            case WorkflowType.CODE_REVIEW:
                return CODE_REVIEW_PROCESS_TIMEOUT_MS;
            case WorkflowType.CLI_CODE_REVIEW:
                return CLI_CODE_REVIEW_PROCESS_TIMEOUT_MS;
            case WorkflowType.CHECK_SUGGESTION_IMPLEMENTATION:
                return CHECK_IMPLEMENTATION_TIMEOUT_MS;
            case WorkflowType.AST_GRAPH_BUILD:
                return AST_GRAPH_BUILD_TIMEOUT_MS;
            case WorkflowType.AST_GRAPH_INCREMENTAL:
                return AST_GRAPH_INCREMENTAL_TIMEOUT_MS;
            case WorkflowType.SECURITY_SCAN:
                return SECURITY_SCAN_TIMEOUT_MS;
            default:
                return CODE_REVIEW_PROCESS_TIMEOUT_MS;
        }
    }
}
