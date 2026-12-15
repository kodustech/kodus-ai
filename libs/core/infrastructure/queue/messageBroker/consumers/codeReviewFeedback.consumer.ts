import { RUN_BUDGET_MS } from '@libs/code-review/application/use-cases/codeReviewFeedback/get-reactions.use-case';
import {
    ReactionSyncDeadlineError,
    ReactionSyncAbortedError,
} from '@libs/code-review/domain/codeReviewFeedback/errors/reaction-sync-aborted.error';
import {
    RabbitSubscribe,
    MessageHandlerErrorBehavior,
} from '@golevelup/nestjs-rabbitmq';
import { createLogger } from '@libs/core/log/logger';
import { Inject, Injectable, Optional } from '@nestjs/common';
import { ConsumeMessage } from 'amqplib';

import { SaveCodeReviewFeedbackUseCase } from '@libs/code-review/application/use-cases/codeReviewFeedback/save-feedback.use-case';
import {
    createRabbitMQErrorHandlerWithFallback,
    QueueContinuation,
} from '@libs/core/infrastructure/queue/rabbitmq-error.handler';
import { ObservabilityService } from '@libs/core/log/observability.service';
import { OrganizationDeletionGuard } from '@libs/core/infrastructure/organization-deletion/organization-deletion.guard';

/**
 * This handler gets its own budget instead of the shared
 * WORKFLOW_QUEUE_HANDLER_TIMEOUT_MS, which ships at 60s. A reaction sync walks
 * every merged PR of the last 7 days for the tenant, and on GitLab each Kody
 * comment costs its own request — a large tenant does not fit in a minute now
 * that the fan-out is throttled. Raising the shared value would hand the same
 * budget to every other consumer, which is not the intent.
 *
 * Timing out is not free: the run is dropped and only its already-persisted
 * reactions survive, so this is generous on purpose.
 */
const FEEDBACK_HANDLER_TIMEOUT_MS = 5 * 60 * 1000;

@Injectable()
export class CodeReviewFeedbackConsumer {
    private readonly logger = createLogger(CodeReviewFeedbackConsumer.name);
    private readonly handlerTimeoutMs = FEEDBACK_HANDLER_TIMEOUT_MS;

    @Optional()
    @Inject(OrganizationDeletionGuard)
    private readonly deletionGuard?: OrganizationDeletionGuard;
    constructor(
        private readonly saveCodeReviewFeedbackUseCase: SaveCodeReviewFeedbackUseCase,
        private readonly observability: ObservabilityService,
    ) {}

    @RabbitSubscribe({
        exchange: 'orchestrator.exchange',
        routingKey: 'codeReviewFeedback.syncCodeReviewReactions',
        queue: 'codeReviewFeedback.syncCodeReviewReactions.queue',
        allowNonJsonMessages: true,
        errorBehavior: MessageHandlerErrorBehavior.ACK,
        errorHandler: createRabbitMQErrorHandlerWithFallback(
            'codeReviewFeedback.syncCodeReviewReactions',
        ),
        queueOptions: {
            channel: 'channel-feedback',
            arguments: {
                'x-queue-type': 'quorum',
                'x-dead-letter-exchange': 'orchestrator.exchange.dlx',
                'x-dead-letter-routing-key':
                    'codeReviewFeedback.syncCodeReviewReactions',
            },
        },
    })
    async handleSyncCodeReviewReactions(message: any, amqpMsg: ConsumeMessage) {
        // Count feedback loading and PR aggregation against the read budget.
        const deadline = Date.now() + RUN_BUDGET_MS;
        const payload = message?.payload;
        const headers = amqpMsg?.properties?.headers;
        const messageId = amqpMsg?.properties?.messageId;
        const correlationId =
            headers?.['x-correlation-id'] ||
            payload?.correlationId ||
            amqpMsg?.properties?.correlationId;
        const attempts = headers?.['x-attempts'];

        if (correlationId) {
            this.observability.setContext(correlationId);
        }

        if (await this.deletionGuard?.isDeleting(payload?.organizationId)) {
            this.logger.debug({
                message:
                    'Dropped a reaction sync of an organization being deleted',
                context: CodeReviewFeedbackConsumer.name,
                metadata: {
                    messageId,
                    deletedOrganizationId: payload?.organizationId,
                },
            });
            return;
        }

        return await this.observability.runInSpan(
            'code_review.feedback.sync',
            async (span) => {
                const startedAt = Date.now();
                this.logger.debug({
                    message: 'Code review feedback processing started',
                    context: CodeReviewFeedbackConsumer.name,
                    metadata: {
                        messageId,
                        correlationId,
                        attempts,
                        teamId: payload?.teamId,
                        organizationId: payload?.organizationId,
                    },
                });

                if (payload) {
                    span.setAttributes({
                        'code_review.team_id': payload.teamId,
                        'code_review.organization_id': payload.organizationId,
                        'code_review.correlation_id': correlationId,
                        'code_review.message_id': messageId,
                        ...(attempts !== undefined && {
                            'code_review.attempts': attempts,
                        }),
                    });

                    try {
                        await this.withTimeout(
                            this.saveCodeReviewFeedbackUseCase.execute(
                                payload,
                                deadline,
                            ),
                            this.handlerTimeoutMs,
                            'syncCodeReviewReactions',
                        );
                        const durationMs = Date.now() - startedAt;
                        this.logger.debug({
                            message: `Code review feedback processing for team ${payload.teamId} completed successfully.`,
                            context: CodeReviewFeedbackConsumer.name,
                            metadata: {
                                teamId: payload.teamId,
                                organizationId: payload.organizationId,
                                timestamp: new Date().toISOString(),
                                correlationId,
                                messageId,
                                durationMs,
                            },
                        });
                    } catch (error) {
                        span.setAttributes({
                            'error': true,
                            'exception.message': error.message,
                            'workflow.handler.timeout_ms':
                                this.handlerTimeoutMs,
                        });

                        this.logger.error({
                            message: `Error processing code review feedback for team ${payload.teamId}`,
                            context: CodeReviewFeedbackConsumer.name,
                            error: error.message,
                            metadata: {
                                teamId: payload.teamId,
                                organizationId: payload.organizationId,
                                timestamp: new Date().toISOString(),
                                correlationId,
                            },
                        });

                        // The retry publisher forwards the raw AMQP content.
                        // Only narrow it after partial results were persisted.
                        if (
                            (error instanceof ReactionSyncDeadlineError ||
                                error instanceof ReactionSyncAbortedError) &&
                            amqpMsg &&
                            error.unreadRefs.length &&
                            error.unreadRefs.every(
                                (ref) =>
                                    ref.repositoryId &&
                                    Number.isInteger(ref.number),
                            )
                        ) {
                            amqpMsg.content = Buffer.from(
                                JSON.stringify({
                                    ...message,
                                    payload: {
                                        ...payload,
                                        pullRequestRefs: error.unreadRefs,
                                        automationExecutionsPRs: [
                                            ...new Set(
                                                error.unreadRefs.map(
                                                    (ref) => ref.number,
                                                ),
                                            ),
                                        ],
                                    },
                                }),
                            );
                            // Legacy messages contain only PR numbers, which can
                            // repeat across repositories. Use the fetched batch size.
                            const previousSize =
                                payload.pullRequestRefs?.length ||
                                error.batchSize;
                            if (
                                error.unreadRefs.length < previousSize &&
                                error.unreadRefs.length < error.batchSize
                            ) {
                                throw new QueueContinuation(error);
                            }
                        }
                        throw error;
                    }
                } else {
                    span.setAttributes({
                        'error': true,
                        'exception.message': 'Missing payload',
                    });

                    this.logger.error({
                        message:
                            'Message without payload received by the consumer',
                        context: CodeReviewFeedbackConsumer.name,
                        metadata: {
                            message,
                            timestamp: new Date().toISOString(),
                            correlationId,
                        },
                    });

                    throw new Error('Invalid message: no payload');
                }
            },
        );
    }

    private async withTimeout<T>(
        promise: Promise<T>,
        timeoutMs: number,
        label: string,
    ): Promise<T> {
        let timeoutId: NodeJS.Timeout | undefined;
        const timeout = new Promise<never>((_, reject) => {
            timeoutId = setTimeout(() => {
                reject(new Error(`Timeout after ${timeoutMs}ms in ${label}`));
            }, timeoutMs);
        });

        try {
            return await Promise.race([promise, timeout]);
        } finally {
            if (timeoutId) {
                clearTimeout(timeoutId);
            }
        }
    }
}
