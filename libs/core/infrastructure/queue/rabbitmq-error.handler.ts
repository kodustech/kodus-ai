import { AmqpConnection } from '@golevelup/nestjs-rabbitmq';
import { Injectable, OnModuleInit } from '@nestjs/common';
import { ConsumeMessage } from 'amqplib';
import { createLogger } from '@libs/core/log/logger';
import { ConfigService } from '@nestjs/config';
import {
    BackoffOptions,
    calculateBackoffInterval,
} from '@libs/common/utils/polling';
import { isRateLimitError } from '@libs/core/workflow/domain/errors/rate-limit.error';
import {
    CLAIM_CONFLICT_REQUEUE_DELAY_MS,
    isClaimConflictError,
} from '@libs/core/workflow/domain/errors/claim-conflict.error';
import {
    isRetryTarget,
    pickRetryBucket,
    RETRY_BUCKET_HEADER,
    RETRY_EXCHANGE,
    RETRY_TARGET_HEADER,
    RetryTargetExchange,
} from './config/rabbitmq-retry-topology';

/**
 * Backoff configuration for consumer retries.
 * Uses workflow queue config for base interval and max retries.
 *
 * Default lowered from 5 → 2 after a customer incident: every retry
 * burned ~9 min of webhook slot (or 1h45 min of code-review slot) under
 * a saturated GitHub bucket, so 5 attempts cost up to 45 min per job for
 * an error that would never succeed within that window. With the
 * RATE_LIMITED-aware delay below, retries that DO happen now wait for
 * the bucket to actually reset, so 2 attempts are enough.
 */
const DEFAULT_MAX_RETRIES_CONSUMER = 2;
const DEFAULT_RETRY_DELAY_MS = 1000;

/**
 * When the error carries `RATE_LIMITED` classification + `resetAt`, the
 * handler computes the retry delay from the bucket reset instead of the
 * generic backoff curve. We add a 5-minute safety buffer so the next
 * attempt doesn't race the bucket refresh (clock skew, rounding on the
 * GitHub side), and cap at 1 hour so a bogus future `resetAt` can't park
 * the message for days.
 */
const RATE_LIMITED_SAFETY_BUFFER_MS = 5 * 60 * 1000;
const RATE_LIMITED_MAX_DELAY_MS = 60 * 60 * 1000;

/** Only for persisted progress with a strictly smaller remaining batch. */
export class QueueContinuation extends Error {
    constructor(cause: Error) {
        super('Resume unfinished batch', { cause });
    }
}

/**
 * Handles RabbitMQ consumer errors with retry logic and DLQ support.
 *
 * IMPORTANT: Requires the following RabbitMQ topology:
 * - For any `<base>` exchange in use:
 *   - `<base>.dlx` (type: topic)
 *   - an entry in RETRY_TARGET_EXCHANGES, so a retry can return to it
 * - The retry wait queues (rabbitmq-retry-topology.ts), declared by
 *   RabbitMQDLQInitializer. No broker plugin is needed.
 */
@Injectable()
export class RabbitMQErrorHandler implements OnModuleInit {
    private static _instance: RabbitMQErrorHandler;
    private readonly logger = createLogger(RabbitMQErrorHandler.name);
    private readonly RETRY_COUNT_HEADER = 'x-retry-count';
    private readonly maxRetriesConsumer: number;
    private readonly retryDelayMs: number;

    constructor(
        private readonly amqpConnection: AmqpConnection,
        private readonly configService: ConfigService,
    ) {
        const maxRetries = this.configService.get<number>(
            'workflowQueue.WORKFLOW_QUEUE_WORKER_MAX_RETRIES',
        );
        const retryDelayMs = this.configService.get<number>(
            'workflowQueue.WORKFLOW_QUEUE_WORKER_RETRY_DELAY_MS',
        );

        this.maxRetriesConsumer = Number.isFinite(maxRetries)
            ? maxRetries
            : DEFAULT_MAX_RETRIES_CONSUMER;
        this.retryDelayMs = Number.isFinite(retryDelayMs)
            ? retryDelayMs
            : DEFAULT_RETRY_DELAY_MS;
    }

    onModuleInit() {
        // Set instance for static access (required by @RabbitSubscribe errorHandler)
        // This is a workaround for the golevelup library limitation
        RabbitMQErrorHandler._instance = this;
    }

    static get instance(): RabbitMQErrorHandler | undefined {
        return RabbitMQErrorHandler._instance;
    }

    async handle(
        channel: any,
        msg: ConsumeMessage,
        error: any,
        options?: { dlqRoutingKey?: string },
    ): Promise<void> {
        const headers = { ...msg.properties.headers };
        const retryCount = (headers[this.RETRY_COUNT_HEADER] || 0) as number;
        const messageId = msg.properties.messageId;
        // A retry comes back through the return exchange, so the exchange it
        // was delivered from no longer names its base; the header does.
        const target = headers[RETRY_TARGET_HEADER];
        const baseExchange = isRetryTarget(target)
            ? target
            : this.getBaseExchange(msg.fields.exchange);
        const dlxExchange = `${baseExchange}.dlx`;

        const metadata = {
            messageId,
            routingKey: msg.fields.routingKey,
            originalError: error?.message,
            retryCount,
            dlqRoutingKey: options?.dlqRoutingKey,
        };

        // Nothing here may throw: the consumer callback does not await this
        // handler, so a throw only becomes an unhandled rejection. The broker
        // owns redelivery of any delivery left unacked.
        try {
            if (isClaimConflictError(error) && error.returnToQueue) {
                await this.returnToQueue(msg, headers, error, baseExchange);
            } else if (
                isClaimConflictError(error) &&
                isRetryTarget(baseExchange)
            ) {
                await this.requeueHeldClaim(msg, headers, error, baseExchange);
            } else if (
                error instanceof QueueContinuation &&
                isRetryTarget(baseExchange)
            ) {
                headers[this.RETRY_COUNT_HEADER] = 0;
                await this.publishToWaitQueue(
                    msg,
                    headers,
                    baseExchange,
                    pickRetryBucket(
                        isRateLimitError(error.cause)
                            ? this.computeRateLimitedDelay(error.cause.resetAt)
                            : this.retryDelayMs,
                    ),
                );
            } else if (
                retryCount < this.maxRetriesConsumer &&
                isRetryTarget(baseExchange)
            ) {
                await this.retryWithDelay(
                    msg,
                    headers,
                    retryCount,
                    error,
                    baseExchange,
                );
            } else {
                await this.sendToDLQ(
                    msg,
                    headers,
                    error,
                    dlxExchange,
                    options?.dlqRoutingKey,
                );
            }
        } catch (publishError) {
            this.logger.error({
                message:
                    'Could not republish failed message; left unacked for the broker to redeliver',
                context: RabbitMQErrorHandler.name,
                error: publishError,
                metadata,
            });
            return;
        }

        try {
            channel.ack(msg);
        } catch (ackError) {
            // Usually the connection dropped. The retry copy is already
            // published and the broker redelivers the original, so the
            // message arrives twice. Workflow jobs dedupe it through the
            // inbox claim on messageId (workflow-job-consumer.service.ts).
            this.logger.warn({
                message:
                    'Republished failed message but could not ack the original; the broker will redeliver it',
                context: RabbitMQErrorHandler.name,
                error: ackError,
                metadata,
            });
        }
    }

    /**
     * Work this worker's shutdown stopped (a deep-scan slice preempted by a
     * deploy; its consumer is already cancelled). A fresh copy goes to the
     * queue's own exchange, not a wait queue, and starts a new delivery count, so deploys do not
     * add up toward the quorum queue's delivery limit. x-retry-count is
     * left alone, as for a held claim. If the publish is not confirmed the
     * original stays unacked and the broker redelivers it.
     */
    private async returnToQueue(
        msg: ConsumeMessage,
        headers: Record<string, any>,
        error: { message?: string },
        baseExchange: string,
    ): Promise<void> {
        delete headers['x-delay'];
        delete headers['x-delivery-count'];

        this.logger.warn({
            message: 'Stopped work returned to its queue',
            context: RabbitMQErrorHandler.name,
            metadata: {
                messageId: msg.properties.messageId,
                routingKey: msg.fields.routingKey,
                retryCount: headers[this.RETRY_COUNT_HEADER] || 0,
                error: error?.message,
            },
        });

        await this.amqpConnection.publish(
            baseExchange,
            msg.fields.routingKey,
            msg.content,
            {
                messageId: msg.properties.messageId,
                correlationId: msg.properties.correlationId,
                contentType: msg.properties.contentType,
                contentEncoding: msg.properties.contentEncoding,
                persistent: true,
                headers,
            },
        );
    }

    /**
     * Another worker still holds the inbox claim. Republish with a delay
     * and leave x-retry-count alone so a dead holder is not DLQ'd after
     * two collisions.
     */
    private async requeueHeldClaim(
        msg: ConsumeMessage,
        headers: Record<string, any>,
        error: { message?: string; requeueDelayMs?: number },
        baseExchange: RetryTargetExchange,
    ): Promise<void> {
        const delayMs =
            typeof error.requeueDelayMs === 'number' && error.requeueDelayMs > 0
                ? error.requeueDelayMs
                : CLAIM_CONFLICT_REQUEUE_DELAY_MS;
        const bucketMs = pickRetryBucket(delayMs);

        this.logger.warn({
            message:
                'Inbox claim held by another worker, requeueing without burning retries',
            context: RabbitMQErrorHandler.name,
            metadata: {
                messageId: msg.properties.messageId,
                routingKey: msg.fields.routingKey,
                retryCount: headers[this.RETRY_COUNT_HEADER] || 0,
                delayMs,
                bucketMs,
                error: error?.message,
            },
        });

        await this.publishToWaitQueue(msg, headers, baseExchange, bucketMs);
    }

    private async retryWithDelay(
        msg: ConsumeMessage,
        headers: Record<string, any>,
        retryCount: number,
        error: any,
        baseExchange: RetryTargetExchange,
    ): Promise<void> {
        const nextRetryCount = retryCount + 1;
        headers[this.RETRY_COUNT_HEADER] = nextRetryCount;

        const delayMs = isRateLimitError(error)
            ? this.computeRateLimitedDelay(error.resetAt)
            : this.computeTransientDelay(nextRetryCount);
        const bucketMs = pickRetryBucket(delayMs);

        this.logger.warn({
            message: `Message processing failed, retrying (${nextRetryCount}/${this.maxRetriesConsumer})`,
            context: RabbitMQErrorHandler.name,
            metadata: {
                messageId: msg.properties.messageId,
                routingKey: msg.fields.routingKey,
                retryCount: nextRetryCount,
                delayMs,
                bucketMs,
                baseExchange,
                error: error?.message,
            },
        });

        await this.publishToWaitQueue(msg, headers, baseExchange, bucketMs);
    }

    /** Parks a copy in the wait queue for `bucketMs`; it then returns to `baseExchange`. */
    private async publishToWaitQueue(
        msg: ConsumeMessage,
        headers: Record<string, any>,
        baseExchange: RetryTargetExchange,
        bucketMs: number,
    ): Promise<void> {
        // Left over from a retry published before #1663; meaningless now.
        delete headers['x-delay'];
        headers[RETRY_TARGET_HEADER] = baseExchange;
        headers[RETRY_BUCKET_HEADER] = String(bucketMs);

        // The original routing key, unchanged: it is the key the message
        // dead-letters with, and the base exchange routes on it.
        await this.amqpConnection.publish(
            RETRY_EXCHANGE,
            msg.fields.routingKey,
            msg.content,
            {
                messageId: msg.properties.messageId,
                correlationId: msg.properties.correlationId,
                contentType: msg.properties.contentType,
                contentEncoding: msg.properties.contentEncoding,
                persistent: true,
                headers: headers,
            },
        );
    }

    private async sendToDLQ(
        msg: ConsumeMessage,
        headers: Record<string, any>,
        error: any,
        dlxExchange: string,
        dlqRoutingKey?: string,
    ): Promise<void> {
        const routingKeyForDlq = dlqRoutingKey || msg.fields.routingKey;

        this.logger.error({
            message: 'Max retries exceeded, sending to DLQ',
            context: RabbitMQErrorHandler.name,
            metadata: {
                messageId: msg.properties.messageId,
                routingKey: msg.fields.routingKey,
                dlqRoutingKey: routingKeyForDlq,
                error: error?.message,
                exchange: msg.fields.exchange,
                dlxExchange,
            },
        });

        headers['x-original-routing-key'] = msg.fields.routingKey;
        headers['x-original-exchange'] = msg.fields.exchange;
        headers['x-death-reason'] = 'max-retries-exceeded';
        headers['x-last-error'] = error?.message?.substring(0, 500);

        await this.amqpConnection.publish(
            dlxExchange,
            routingKeyForDlq,
            msg.content,
            {
                messageId: msg.properties.messageId,
                correlationId: msg.properties.correlationId,
                contentType: msg.properties.contentType,
                contentEncoding: msg.properties.contentEncoding,
                persistent: true,
                headers: headers,
            },
        );
    }

    /**
     * Delay for transient errors — exponential backoff with jitter,
     * capped at 30s. Same curve as before the rate-limit aware change.
     */
    private computeTransientDelay(nextRetryCount: number): number {
        const backoffOptions: BackoffOptions = {
            baseInterval: this.retryDelayMs,
            maxInterval: Math.max(this.retryDelayMs, 30000),
            jitterFactor: 0.1,
            multiplier: 2,
        };
        return calculateBackoffInterval(nextRetryCount, backoffOptions);
    }

    /**
     * Delay for RATE_LIMITED errors — wait until the bucket actually
     * resets, with a safety buffer and a hard cap. See the module-level
     * constants for rationale.
     *
     * Cases handled:
     *   - resetAt in the past (already reset, clock skew): clip to 0 + buffer
     *   - resetAt within the next ~hour (typical): waitMs + buffer
     *   - resetAt very far in the future (bug/corruption): cap at 1h
     */
    private computeRateLimitedDelay(resetAt: Date): number {
        const now = Date.now();
        const resetMs = resetAt.getTime();
        const rawWait = Math.max(0, resetMs - now);
        const withBuffer = rawWait + RATE_LIMITED_SAFETY_BUFFER_MS;
        return Math.min(withBuffer, RATE_LIMITED_MAX_DELAY_MS);
    }

    private getBaseExchange(exchange: string): string {
        // `.delayed` is no longer declared, but a broker upgraded from before
        // #1663 still delivers the retries its plugin was holding through it.
        if (exchange.endsWith('.delayed')) {
            return exchange.slice(0, -'.delayed'.length);
        }
        if (exchange.endsWith('.dlx')) {
            return exchange.slice(0, -'.dlx'.length);
        }
        return exchange;
    }
}

export const createRabbitMQErrorHandlerWithFallback = (
    dlqRoutingKey: string,
) => {
    return (channel: any, msg: ConsumeMessage, err: any) => {
        if (RabbitMQErrorHandler.instance) {
            return RabbitMQErrorHandler.instance.handle(channel, msg, err, {
                dlqRoutingKey,
            });
        }

        // Same rule as handle(): nothing here may throw, and a closed channel
        // already returns the delivery to the broker.
        if (msg) {
            try {
                channel.nack(msg, false, false);
            } catch {
                // channel closed
            }
        }
    };
};
