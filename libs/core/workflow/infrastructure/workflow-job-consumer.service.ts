import * as os from 'os';
import { GraphWorkerShutdownError } from '@libs/code-review/domain/graph-job-attempt';
import {
    activitySnapshot,
    runActivity,
} from '@libs/core/infrastructure/activity/activity-registry';
import {
    INBOX_RELEASE_TIMEOUT_MS,
    parseDrainTimeoutMs,
} from '@libs/core/workflow/infrastructure/drain-timeout';
import {
    RabbitSubscribe,
    MessageHandlerErrorBehavior,
} from '@golevelup/nestjs-rabbitmq';
import {
    BeforeApplicationShutdown,
    Injectable,
    Inject,
    Optional,
} from '@nestjs/common';
import { ConsumeMessage } from 'amqplib';

import { IJobProcessorService } from '@libs/core/workflow/domain/contracts/job-processor.service.contract';
import { JOB_PROCESSOR_SERVICE_TOKEN } from '@libs/core/workflow/domain/contracts/job-processor.service.contract';
import { MessagePayload } from '@libs/core/domain/contracts/message-broker.service.contracts';
import {
    IWorkflowJobRepository,
    WORKFLOW_JOB_REPOSITORY_TOKEN,
} from '@libs/core/workflow/domain/contracts/workflow-job.repository.contract';
import { JobStatus } from '@libs/core/workflow/domain/enums/job-status.enum';
import { ErrorClassification } from '@libs/core/workflow/domain/enums/error-classification.enum';

import { ObservabilityService } from '@libs/core/log/observability.service';
import { OrganizationDeletionGuard } from '@libs/core/infrastructure/organization-deletion/organization-deletion.guard';
import { createLogger } from '@libs/core/log/logger';
import {
    IInboxMessageRepository,
    INBOX_MESSAGE_REPOSITORY_TOKEN,
} from '@libs/core/workflow/domain/contracts/inbox-message.repository.contract';
import { InboxStatus } from './repositories/schemas/inbox-message.model';
import { createRabbitMQErrorHandlerWithFallback } from '@libs/core/infrastructure/queue/rabbitmq-error.handler';
import { RecordedJobFailure } from '../domain/errors/recorded-job-failure.error';
import { isClaimConflictError } from '@libs/core/workflow/domain/errors/claim-conflict.error';
import { WORKFLOW_JOB_QUEUE_ARGUMENTS } from './workflow-queue-arguments';
import { runWithBoundedTimeout } from './run-with-bounded-timeout';
import { isSecurityScanSliceProcess } from './security-scan-runtime';
import {
    ITaskProtectionService,
    TASK_PROTECTION_SERVICE_TOKEN,
} from '../domain/contracts/task-protection.service.contract';

export interface WorkflowJobMessage {
    jobId: string;
    correlationId?: string;
    [key: string]: unknown;
}

/** Log context of every workflow job consumer, as before the split. */
const CONSUMER_CONTEXT = 'WorkflowJobConsumer';

/**
 * What every workflow job consumer does with a message: inbox claim and
 * release, task protection while any job runs, the drain on shutdown. The
 * queues it listens to are its subclass's: a worker role registers the
 * consumer of the queues it owns (the code-review worker, or the deep scan
 * worker, #2451), and only those are subscribed.
 */
@Injectable()
export abstract class WorkflowJobConsumerBase implements BeforeApplicationShutdown {
    protected readonly logger = createLogger(CONSUMER_CONTEXT);
    protected readonly instanceId = os.hostname();
    // Default ECS protection time in minutes
    private readonly JOB_PROTECTION_MINUTES = 60;
    private activeJobs = 0;

    /** Drops messages of deleting organizations before any claim. */
    @Optional()
    @Inject(OrganizationDeletionGuard)
    protected deletionGuard?: OrganizationDeletionGuard;
    private protectionSync: Promise<void> = Promise.resolve();
    private protectionSyncQueued = false;

    constructor(
        @Inject(JOB_PROCESSOR_SERVICE_TOKEN)
        protected readonly jobProcessor: IJobProcessorService,
        @Inject(INBOX_MESSAGE_REPOSITORY_TOKEN)
        protected readonly inboxRepository: IInboxMessageRepository,
        @Inject(WORKFLOW_JOB_REPOSITORY_TOKEN)
        protected readonly jobRepository: IWorkflowJobRepository,
        private readonly observability: ObservabilityService,
        @Inject(TASK_PROTECTION_SERVICE_TOKEN)
        private readonly taskProtectionService: ITaskProtectionService,
    ) {}

    /**
     * Inbox claim timeout per queue, in minutes. Dimensioned as
     * (workflow timeout + overhead) so a hard worker crash doesn't
     * block retries for the default 2.5h while we wait for the reaper.
     * Queues not listed fall back to 150 (2.5h).
     */
    protected resolveClaimTimeoutMinutes(queueName: string): number {
        if (queueName === 'workflow.jobs.ast_graph_build.queue') return 30;
        if (queueName === 'workflow.jobs.ast_graph_incremental.queue')
            return 15;
        if (queueName === 'workflow.jobs.webhook.queue') return 20;
        if (queueName === 'workflow.jobs.cli_code_review.queue') return 35;
        return 150;
    }

    protected heldClaimError(): Error {
        return new Error('Message already claimed but not finished');
    }

    protected shouldMarkJobFailed(error: unknown): boolean {
        return (
            !isClaimConflictError(error) &&
            !(error instanceof RecordedJobFailure)
        );
    }

    protected abortInFlightWork(): void {
        // Subclasses abort work that must not outlive drain.
    }

    protected async handleWorkflowJob(
        consumerId: string,
        queueName: string,
        message: WorkflowJobMessage | MessagePayload<WorkflowJobMessage>,
        amqpMsg: ConsumeMessage,
    ): Promise<void> {
        this.activeJobs++;
        try {
            await this.syncTaskProtection();
            return await this.processWorkflowJob(
                consumerId,
                queueName,
                message,
                amqpMsg,
            );
        } finally {
            this.activeJobs--;
            await this.syncTaskProtection();
        }
    }

    /**
     * Task protection is per ECS task, not per job: it must stay on while
     * ANY job runs. Unprotecting whenever one job finished left the task
     * scale-in/deploy eligible with other jobs still in flight, and those
     * were SIGKILLed mid-review.
     *
     * Calls are chained so protect/unprotect requests reach the ECS agent
     * in order, and each one reads `activeJobs` when it runs — the last
     * request always reflects the current state. Requests coalesce: while a
     * call is queued but not started, later requests reuse it (it will read
     * the newer state), so at most one call is in flight and one queued no
     * matter how many jobs start or finish. Every job start still issues or
     * joins a protect, which keeps refreshing the protection expiry.
     */
    private syncTaskProtection(): Promise<void> {
        if (this.protectionSyncQueued) {
            return this.protectionSync;
        }
        this.protectionSyncQueued = true;

        this.protectionSync = this.protectionSync.then(async () => {
            this.protectionSyncQueued = false;
            try {
                if (this.activeJobs > 0) {
                    await this.taskProtectionService.protectTask(
                        this.JOB_PROTECTION_MINUTES,
                    );
                } else {
                    await this.taskProtectionService.unprotectTask();
                }
            } catch (error) {
                // The service logs its own HTTP failures; this only catches
                // the unexpected, and keeps the chain alive for the next call.
                this.logger.error({
                    message: 'Failed to sync ECS task protection',
                    context: CONSUMER_CONTEXT,
                    error,
                    metadata: {
                        activeJobs: this.activeJobs,
                        instanceId: this.instanceId,
                    },
                });
            }
        });
        return this.protectionSync;
    }

    private async processWorkflowJob(
        consumerId: string,
        queueName: string,
        message: WorkflowJobMessage | MessagePayload<WorkflowJobMessage>,
        amqpMsg: ConsumeMessage,
    ): Promise<void> {
        const unwrappedMessage: WorkflowJobMessage = this.isMessagePayload(
            message,
        )
            ? message.payload
            : message;

        const messageId = amqpMsg.properties.messageId;
        const correlationId =
            (amqpMsg.properties.headers &&
                amqpMsg.properties.headers['x-correlation-id']) ||
            unwrappedMessage.correlationId ||
            amqpMsg.properties.correlationId;

        if (!messageId || !unwrappedMessage.jobId) {
            this.logger.error({
                message:
                    'Invalid workflow job message: missing messageId or jobId',
                context: CONSUMER_CONTEXT,
                metadata: {
                    message,
                    unwrappedMessage,
                    amqpMsg: {
                        messageId,
                        correlationId,
                        queueName,
                    },
                },
            });
            throw new Error('Invalid message: missing messageId or jobId');
        }

        // A message of an organization being deleted is acked and dropped
        // before the claim: after the purge its job row is gone, and a
        // redelivery would otherwise fail the claim and land in the DLQ.
        const organizationId =
            typeof unwrappedMessage.organizationId === 'string'
                ? unwrappedMessage.organizationId
                : undefined;
        if (await this.deletionGuard?.isDeleting(organizationId)) {
            this.logger.debug({
                message: 'Dropped a message of an organization being deleted',
                context: CONSUMER_CONTEXT,
                metadata: {
                    messageId,
                    jobId: unwrappedMessage.jobId,
                    deletedOrganizationId: organizationId,
                    queueName,
                },
            });
            return;
        }

        // 1. Atomic claim in Inbox
        const claimed = await this.inboxRepository.claim(
            messageId,
            consumerId,
            this.instanceId,
            unwrappedMessage.jobId,
            this.resolveClaimTimeoutMinutes(queueName),
        );

        if (!claimed) {
            // If not claimed, it could be because it's already processed or being processed by another worker
            const existing =
                await this.inboxRepository.findByConsumerAndMessageId(
                    consumerId,
                    messageId,
                );

            if (existing?.status === InboxStatus.PROCESSED) {
                this.logger.debug({
                    message: 'Message already processed (Idempotency skip)',
                    context: CONSUMER_CONTEXT,
                    metadata: {
                        messageId,
                        jobId: unwrappedMessage.jobId,
                        queueName,
                    },
                });
                return;
            }

            // Held by another worker (or a dead one whose claim has not
            // aged out). Subclasses may throw ClaimConflictError so the
            // delivery requeues without burning retries.
            this.logger.warn({
                message: 'Message already claimed by another worker',
                context: CONSUMER_CONTEXT,
                metadata: {
                    messageId,
                    jobId: unwrappedMessage.jobId,
                    queueName,
                },
            });
            throw this.heldClaimError();
        }

        // 2. Start observability span
        if (correlationId) {
            this.observability.setContext(correlationId);
        }

        return await this.observability.runInSpan(
            'workflow.job.consume',
            async (span) => {
                span.setAttributes({
                    'workflow.job.id': unwrappedMessage.jobId,
                    'workflow.correlation.id': correlationId,
                    'workflow.message.id': messageId,
                    'workflow.queue.name': queueName,
                });

                try {
                    // The stall watchdog names this job (and, as it runs,
                    // its PR, stage and tool call) when the worker freezes.
                    await runActivity(
                        unwrappedMessage.jobId,
                        { queue: queueName },
                        () =>
                            this.executeJob(
                                unwrappedMessage.jobId,
                                queueName,
                                messageId,
                                consumerId,
                            ),
                    );

                    await this.inboxRepository.completeIfHeldBy(
                        messageId,
                        consumerId,
                        this.instanceId,
                    );

                    span.setAttributes({
                        'workflow.job.processed': true,
                    });
                } catch (error) {
                    span.setAttributes({
                        'error': true,
                        'exception.type': error.name,
                        'exception.message': error.message,
                    });

                    this.logger.error({
                        message: this.shouldMarkJobFailed(error)
                            ? 'Failed to process workflow job'
                            : 'Requeueing workflow job with its existing status',
                        context: CONSUMER_CONTEXT,
                        error,
                        metadata: {
                            messageId,
                            jobId: unwrappedMessage.jobId,
                            correlationId,
                            queueName,
                        },
                    });

                    // A held or stolen claim is not a processing failure:
                    // the scan document stays RUNNING so a redelivery can
                    // continue it. Marking FAILED here raced a live child.
                    if (this.shouldMarkJobFailed(error)) {
                        try {
                            await this.jobRepository.update(
                                unwrappedMessage.jobId,
                                {
                                    status: JobStatus.FAILED,
                                    errorClassification:
                                        ErrorClassification.PERMANENT,
                                    lastError: error.message,
                                },
                            );

                            this.logger.log({
                                message:
                                    'Job marked as FAILED after processing error',
                                context: CONSUMER_CONTEXT,
                                metadata: {
                                    jobId: unwrappedMessage.jobId,
                                    error: error.message,
                                },
                            });
                        } catch (updateError) {
                            this.logger.error({
                                message:
                                    'Failed to update job status to FAILED',
                                context: CONSUMER_CONTEXT,
                                error: updateError,
                                metadata: {
                                    jobId: unwrappedMessage.jobId,
                                    originalError: error.message,
                                },
                            });
                        }
                    }

                    // Release lock — bounded so a slow Mongo cannot keep the
                    // AMQP message unacked. If it times out or fails, the
                    // stale-claim reaper (claimTimeoutMinutes=150) reclaims it.
                    // Retry scheduling for AMQP is handled by RabbitMQErrorHandler.
                    try {
                        await runWithBoundedTimeout(
                            this.inboxRepository.releaseIfHeldBy(
                                messageId,
                                consumerId,
                                this.instanceId,
                            ),
                            10_000,
                            'inbox.releaseIfHeldBy',
                        );
                    } catch (releaseErr) {
                        this.logger.error({
                            message:
                                'releaseIfHeldBy failed/timed out; deferring to stale-claim reaper',
                            context: CONSUMER_CONTEXT,
                            error: releaseErr,
                            metadata: {
                                messageId,
                                jobId: unwrappedMessage.jobId,
                            },
                        });
                    }

                    // Re-throw so RabbitMQErrorHandler can republish with delay
                    throw error;
                }
            },
            {
                'workflow.component': 'consumer',
                'workflow.operation': 'process_job',
            },
        );
    }

    protected async executeJob(
        jobId: string,
        _queueName: string,
        _messageId: string,
        _consumerId: string,
    ): Promise<void> {
        await this.jobProcessor.process(jobId);
    }

    /**
     * Drain active jobs and release this host's inbox locks. Runs in
     * beforeApplicationShutdown: after WorkerDrainService cancelled the
     * consumers (onModuleDestroy) and before it closes the AMQP connection
     * (onApplicationShutdown), so running jobs can still ack.
     */
    async beforeApplicationShutdown(signal?: string): Promise<void> {
        // Slice children share the parent's hostname and own no inbox
        // claims. Their close() must not releaseAllByInstance the parent's
        // live rows (completeIfHeldBy would then no-op and a duplicate
        // would re-run the slice).
        if (isSecurityScanSliceProcess()) {
            return;
        }

        this.abortInFlightWork();

        // Same reader as the worker's force-exit timer, so the two agree
        const maxWaitMs = parseDrainTimeoutMs();

        this.logger.log({
            message: `Shutdown signal ${signal} received. Waiting for active jobs...`,
            context: CONSUMER_CONTEXT,
            metadata: {
                activeJobs: this.activeJobs,
                // Which jobs (org, repository, PR, stage) this shutdown may cut.
                jobs: activitySnapshot(),
                maxWaitMs,
                configured: process.env.API_WORKER_DRAIN_TIMEOUT_MS ?? null,
            },
        });

        const checkIntervalMs = 1_000;
        const waitStart = Date.now();

        while (this.activeJobs > 0 && Date.now() - waitStart < maxWaitMs) {
            this.logger.log({
                message: `Waiting for ${this.activeJobs} active jobs to complete...`,
                context: CONSUMER_CONTEXT,
            });
            await new Promise((resolve) =>
                setTimeout(resolve, checkIntervalMs),
            );
        }

        const drainDurationMs = Date.now() - waitStart;
        if (this.activeJobs > 0) {
            this.logger.warn({
                message: `Shutdown timeout reached with ${this.activeJobs} active jobs still running — releasing inbox locks anyway so other workers can reclaim the messages.`,
                context: CONSUMER_CONTEXT,
                metadata: {
                    activeJobs: this.activeJobs,
                    jobs: activitySnapshot(),
                    instanceId: this.instanceId,
                    drainDurationMs,
                    drainBudgetMs: maxWaitMs,
                    drainBudgetExhausted: true,
                },
            });
        } else {
            this.logger.log({
                message: 'All active jobs drained before shutdown timeout',
                context: CONSUMER_CONTEXT,
                metadata: {
                    instanceId: this.instanceId,
                    drainDurationMs,
                    drainBudgetMs: maxWaitMs,
                    drainBudgetExhausted: false,
                },
            });
        }

        // Release every PROCESSING lock held by this host. Prevents the
        // "dead worker leaves locks" pattern we traced in prod: without
        // this, orphan locks sit around until the reaper cron's 2.5h
        // timeout, blocking other workers from picking up the messages.
        // Bounded: a slow database must not hold up the AMQP close that follows
        try {
            const released = await runWithBoundedTimeout(
                this.inboxRepository.releaseAllByInstance(this.instanceId),
                INBOX_RELEASE_TIMEOUT_MS,
                'inbox.releaseAllByInstance',
            );
            if (released > 0) {
                this.logger.log({
                    message: `Released ${released} inbox locks during shutdown`,
                    context: CONSUMER_CONTEXT,
                    metadata: {
                        instanceId: this.instanceId,
                        released,
                    },
                });
            }
        } catch (error) {
            // Never throw from a shutdown hook — best-effort by design.
            this.logger.error({
                message: 'Failed to release inbox locks during shutdown',
                context: CONSUMER_CONTEXT,
                error,
                metadata: { instanceId: this.instanceId },
            });
        }

        this.logger.log({
            message: 'Shutdown complete.',
            context: CONSUMER_CONTEXT,
        });
    }

    private isMessagePayload(
        message: any,
    ): message is MessagePayload<WorkflowJobMessage> {
        return (
            message &&
            typeof message === 'object' &&
            'event_name' in message &&
            'payload' in message
        );
    }
}

/** The code-review worker's queues. */
@Injectable()
export class WorkflowJobConsumer extends WorkflowJobConsumerBase {
    private readonly graphShutdown = new AbortController();

    protected abortInFlightWork(): void {
        this.graphShutdown.abort(new GraphWorkerShutdownError());
    }

    protected async executeJob(
        jobId: string,
        queueName: string,
        messageId: string,
        consumerId: string,
    ): Promise<void> {
        if (
            queueName === 'workflow.jobs.ast_graph_build.queue' ||
            queueName === 'workflow.jobs.ast_graph_incremental.queue'
        ) {
            this.graphShutdown.signal.throwIfAborted();
            return this.jobProcessor.process(jobId, this.graphShutdown.signal);
        }
        return super.executeJob(jobId, queueName, messageId, consumerId);
    }

    /**
     * Webhook-processing jobs
     * Retries return through the wait queues RabbitMQDLQInitializer declares.
     */
    @RabbitSubscribe({
        exchange: 'workflow.exchange',
        routingKey: 'workflow.jobs.*.WEBHOOK_PROCESSING',
        queue: 'workflow.jobs.webhook.queue',
        errorBehavior: MessageHandlerErrorBehavior.ACK,
        errorHandler: createRabbitMQErrorHandlerWithFallback(
            'workflow.job.failed',
        ),
        queueOptions: {
            channel: 'channel-webhook',
            arguments:
                WORKFLOW_JOB_QUEUE_ARGUMENTS['workflow.jobs.webhook.queue'],
        },
    })
    async handleWebhookProcessingJob(
        message: WorkflowJobMessage | MessagePayload<WorkflowJobMessage>,
        amqpMsg: ConsumeMessage,
    ): Promise<void> {
        return this.handleWorkflowJob(
            'workflow-job-consumer.webhook',
            'workflow.jobs.webhook.queue',
            message,
            amqpMsg,
        );
    }

    /**
     * Code-review jobs
     * Retries return through the wait queues RabbitMQDLQInitializer declares.
     */
    @RabbitSubscribe({
        exchange: 'workflow.exchange',
        routingKey: 'workflow.jobs.*.CODE_REVIEW',
        queue: 'workflow.jobs.code_review.queue',
        errorBehavior: MessageHandlerErrorBehavior.ACK,
        errorHandler: createRabbitMQErrorHandlerWithFallback(
            'workflow.job.failed',
        ),
        queueOptions: {
            channel: 'channel-code-review',
            arguments:
                WORKFLOW_JOB_QUEUE_ARGUMENTS['workflow.jobs.code_review.queue'],
        },
    })
    async handleCodeReviewJob(
        message: WorkflowJobMessage | MessagePayload<WorkflowJobMessage>,
        amqpMsg: ConsumeMessage,
    ): Promise<void> {
        return this.handleWorkflowJob(
            'workflow-job-consumer.code_review',
            'workflow.jobs.code_review.queue',
            message,
            amqpMsg,
        );
    }

    /**
     * CLI code-review jobs
     * Separate queue from PR-driven CODE_REVIEW so CLI traffic spikes
     * don't starve PR reviews and vice versa.
     */
    @RabbitSubscribe({
        exchange: 'workflow.exchange',
        routingKey: 'workflow.jobs.*.CLI_CODE_REVIEW',
        queue: 'workflow.jobs.cli_code_review.queue',
        errorBehavior: MessageHandlerErrorBehavior.ACK,
        errorHandler: createRabbitMQErrorHandlerWithFallback(
            'workflow.job.failed',
        ),
        queueOptions: {
            channel: 'channel-cli-code-review',
            arguments:
                WORKFLOW_JOB_QUEUE_ARGUMENTS[
                    'workflow.jobs.cli_code_review.queue'
                ],
        },
    })
    async handleCliCodeReviewJob(
        message: WorkflowJobMessage | MessagePayload<WorkflowJobMessage>,
        amqpMsg: ConsumeMessage,
    ): Promise<void> {
        return this.handleWorkflowJob(
            'workflow-job-consumer.cli_code_review',
            'workflow.jobs.cli_code_review.queue',
            message,
            amqpMsg,
        );
    }

    /**
     * Implementation Check jobs
     * Retries return through the wait queues RabbitMQDLQInitializer declares.
     */
    @RabbitSubscribe({
        exchange: 'workflow.exchange',
        routingKey: 'workflow.jobs.*.CHECK_SUGGESTION_IMPLEMENTATION',
        queue: 'workflow.jobs.check_implementation.queue',
        errorBehavior: MessageHandlerErrorBehavior.ACK,
        errorHandler: createRabbitMQErrorHandlerWithFallback(
            'workflow.job.failed',
        ),
        queueOptions: {
            channel: 'channel-check-implementation',
            arguments:
                WORKFLOW_JOB_QUEUE_ARGUMENTS[
                    'workflow.jobs.check_implementation.queue'
                ],
        },
    })
    async handleImplementationCheckJob(
        message: WorkflowJobMessage | MessagePayload<WorkflowJobMessage>,
        amqpMsg: ConsumeMessage,
    ): Promise<void> {
        return this.handleWorkflowJob(
            'workflow-job-consumer.check_implementation',
            'workflow.jobs.check_implementation.queue',
            message,
            amqpMsg,
        );
    }

    /**
     * AST Graph Build jobs
     * Retries return through the wait queues RabbitMQDLQInitializer declares.
     *
     * Uses Single Active Consumer so only ONE worker at a time pulls from
     * this queue (up to prefetchCount in-flight). Combined with
     * prefetchCount=5 on the channel, this caps global AST-build
     * concurrency at 5 across the cluster and frees the other workers to
     * serve other queues (code-review, webhook, etc). Failover is
     * automatic: if the active consumer dies, RabbitMQ promotes another.
     *
     * `x-consumer-timeout` is set to 25min (20min job timeout + 5min
     * overhead). If the active consumer holds a message unacked past
     * this window, RabbitMQ cancels it and promotes another — this
     * bounds the failover latency when a worker hangs (OOM, event-loop
     * stall) rather than crashing cleanly.
     *
     * NOTE: queue arguments are fixed at creation. To apply SAC /
     * consumer-timeout on an existing queue without recreating it, set a
     * broker policy with `single-active-consumer: true` and
     * `consumer-timeout: 1500000` matching this queue name.
     */
    @RabbitSubscribe({
        exchange: 'workflow.exchange',
        routingKey: 'workflow.jobs.*.AST_GRAPH_BUILD',
        queue: 'workflow.jobs.ast_graph_build.queue',
        errorBehavior: MessageHandlerErrorBehavior.ACK,
        errorHandler: createRabbitMQErrorHandlerWithFallback(
            'workflow.job.failed',
        ),
        queueOptions: {
            channel: 'channel-ast-graph-build',
            arguments:
                WORKFLOW_JOB_QUEUE_ARGUMENTS[
                    'workflow.jobs.ast_graph_build.queue'
                ],
        },
    })
    async handleAstGraphBuildJob(
        message: WorkflowJobMessage | MessagePayload<WorkflowJobMessage>,
        amqpMsg: ConsumeMessage,
    ): Promise<void> {
        return this.handleWorkflowJob(
            'workflow-job-consumer.ast_graph_build',
            'workflow.jobs.ast_graph_build.queue',
            message,
            amqpMsg,
        );
    }

    /**
     * AST Graph Incremental Update jobs
     * Retries return through the wait queues RabbitMQDLQInitializer declares.
     *
     * Single Active Consumer + prefetchCount=5 caps global concurrency
     * at 5 — see handleAstGraphBuildJob for rationale.
     *
     * `x-consumer-timeout` set to 15min (10min job timeout + 5min
     * overhead) for tighter failover when a worker hangs.
     */
    @RabbitSubscribe({
        exchange: 'workflow.exchange',
        routingKey: 'workflow.jobs.*.AST_GRAPH_INCREMENTAL',
        queue: 'workflow.jobs.ast_graph_incremental.queue',
        errorBehavior: MessageHandlerErrorBehavior.ACK,
        errorHandler: createRabbitMQErrorHandlerWithFallback(
            'workflow.job.failed',
        ),
        queueOptions: {
            channel: 'channel-ast-graph-incremental',
            arguments:
                WORKFLOW_JOB_QUEUE_ARGUMENTS[
                    'workflow.jobs.ast_graph_incremental.queue'
                ],
        },
    })
    async handleAstGraphIncrementalJob(
        message: WorkflowJobMessage | MessagePayload<WorkflowJobMessage>,
        amqpMsg: ConsumeMessage,
    ): Promise<void> {
        return this.handleWorkflowJob(
            'workflow-job-consumer.ast_graph_incremental',
            'workflow.jobs.ast_graph_incremental.queue',
            message,
            amqpMsg,
        );
    }
}
