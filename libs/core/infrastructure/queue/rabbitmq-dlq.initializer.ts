import { AmqpConnection } from '@golevelup/nestjs-rabbitmq';
import { createLogger } from '@libs/core/log/logger';
import { WORKFLOW_JOB_QUEUE_ARGUMENTS } from '@libs/core/workflow/infrastructure/workflow-queue-arguments';
import { isKodyRuntimeEnabled } from '@libs/runtime-publish/runtime-feature';
import {
    Injectable,
    OnApplicationBootstrap,
    OnModuleDestroy,
    Optional,
} from '@nestjs/common';

import { declareRetryTopology } from './config/rabbitmq-retry-topology';
import { declareRuntimeRetryTopology } from './config/runtime-retry-topology';

/**
 * The Kody Runtime queues consumed by another app (the runtime-worker). Until
 * that app has declared its binding, a message the product publishes on
 * workflow.exchange would find no queue and be dropped by the exchange, so the
 * product binds them too (idempotent: a queue bound twice gets one copy).
 */
const RUNTIME_MAIN_EXCHANGE_QUEUES = [
    {
        queue: 'workflow.jobs.runtime_run.queue',
        routingKey: 'workflow.jobs.*.RUNTIME_RUN',
    },
    {
        queue: 'workflow.jobs.runtime_control.queue',
        routingKey: 'workflow.jobs.*.RUNTIME_CONTROL',
    },
];

@Injectable()
export class RabbitMQDLQInitializer
    implements OnApplicationBootstrap, OnModuleDestroy
{
    private readonly logger = createLogger(RabbitMQDLQInitializer.name);
    private runtimeRetryChannel?: { close(): Promise<unknown> };

    constructor(@Optional() private readonly amqpConnection?: AmqpConnection) {}

    // Run after every module has finished onModuleInit, so the base
    // exchanges the retry path returns to were already declared.
    async onApplicationBootstrap(): Promise<void> {
        if (!this.amqpConnection) {
            this.logger.warn({
                message:
                    'RabbitMQ connection not available; skipping DLQ setup',
                context: RabbitMQDLQInitializer.name,
            });
            return;
        }

        const managedChannel: any = (this.amqpConnection as any).managedChannel;
        if (!managedChannel?.addSetup) {
            this.logger.warn({
                message:
                    'RabbitMQ managedChannel not available; skipping DLQ setup',
                context: RabbitMQDLQInitializer.name,
            });
            return;
        }

        // Eagerly declare the retry path on startup: a retry published before
        // its wait queue exists is unroutable and dropped. The `.channel` getter throws
        // ChannelNotAvailableError when the connection is still
        // negotiating — treat that as "try again via addSetup below"
        // rather than crashing the bootstrap.
        let channel: any = null;
        try {
            channel = this.amqpConnection.channel;
        } catch (err) {
            this.logger.warn({
                message:
                    'RabbitMQ channel not ready at bootstrap; will set up on connect',
                context: RabbitMQDLQInitializer.name,
                error: err instanceof Error ? err : undefined,
            });
        }
        if (channel) {
            try {
                await declareRetryTopology(channel);
                await this.bindRuntimeQueuesToMainExchange(channel);
                this.logger.log({
                    message: 'Retry wait queues and bindings asserted eagerly',
                    context: RabbitMQDLQInitializer.name,
                });
            } catch (err) {
                this.logger.error({
                    message: 'Failed to assert the retry path eagerly',
                    context: RabbitMQDLQInitializer.name,
                    error: err instanceof Error ? err : undefined,
                });
            }
        }

        this.declareRuntimeRetryOnItsOwnChannel();

        // Also register the setup callback for connection re-establishments
        managedChannel.addSetup(async (setupChannel: any) => {
            try {
                await this.declareExchanges(setupChannel);
                await this.declareDLQQueues(setupChannel);
                await declareRetryTopology(setupChannel);
                await this.bindRuntimeQueuesToMainExchange(setupChannel);

                this.logger.log({
                    message: 'DLQ queues/bindings and retry path asserted',
                    context: RabbitMQDLQInitializer.name,
                });
            } catch (err) {
                // amqp-connection-manager silently swallows setup errors. When
                // that happens the channel emits 'connect' but @RabbitSubscribe
                // handlers after this setup never register their consumers —
                // producing "channel connected, consumers=0" zombies. Root
                // cause of the 2026-04-24 incident.
                this.logger.error({
                    message:
                        'DLQ setup failed during (re)connect — consumers may NOT re-register',
                    context: RabbitMQDLQInitializer.name,
                    error: err instanceof Error ? err : undefined,
                    metadata: {
                        errorMessage:
                            err instanceof Error ? err.message : String(err),
                    },
                });
                throw err;
            }
        });

        if (typeof managedChannel.on === 'function') {
            managedChannel.on('error', (err: any, info: any) => {
                this.logger.error({
                    message: 'RabbitMQ managed channel error',
                    context: RabbitMQDLQInitializer.name,
                    error: err instanceof Error ? err : undefined,
                    metadata: {
                        errorMessage: err?.message,
                        channelName: info?.name,
                    },
                });
            });
        }
    }

    async onModuleDestroy(): Promise<void> {
        await this.runtimeRetryChannel?.close().catch(() => undefined);
        this.runtimeRetryChannel = undefined;
    }

    /**
     * The Kody Runtime's private retry (runtime-retry-topology.ts), declared
     * only where the Runtime is on. The Runtime cannot publish to the
     * product's shared retry exchange (a headers exchange does not enforce the
     * topic-key permission boundary), and its own retry needs no plugin.
     *
     * It runs on a channel of its own, re-run on every reconnect by its
     * wrapper. Its queues carry arguments a broker can refuse (quorum,
     * at-least-once dead-lettering): a refusal closes the channel it ran on,
     * and on the product's channel that would stop code review's consumers.
     * Here it is logged and touches nothing else.
     */
    private declareRuntimeRetryOnItsOwnChannel(): void {
        if (!isKodyRuntimeEnabled(process.env) || this.runtimeRetryChannel) {
            return;
        }
        const managedConnection: any = (this.amqpConnection as any)
            ?.managedConnection;
        if (typeof managedConnection?.createChannel !== 'function') {
            this.logger.warn({
                message:
                    'RabbitMQ managed connection not available; Runtime retry topology not declared',
                context: RabbitMQDLQInitializer.name,
            });
            return;
        }
        const wrapper = managedConnection.createChannel({
            name: 'kody-runtime-retry-topology',
            confirm: false,
            setup: async (channel: any) => {
                await declareRuntimeRetryTopology(channel);
            },
        });
        wrapper.on?.('error', (err: unknown) => {
            this.logger.error({
                message:
                    'Runtime retry topology refused; Runtime retries will not be delivered (code review is not affected)',
                context: RabbitMQDLQInitializer.name,
                error: err instanceof Error ? err : undefined,
            });
        });
        this.runtimeRetryChannel = wrapper;
    }

    /**
     * Asserts each Runtime queue with the SAME arguments its consumer uses
     * (WORKFLOW_JOB_QUEUE_ARGUMENTS, so no PRECONDITION_FAILED) before
     * binding it: binding a queue that does not exist yet is a 404 that
     * closes the channel.
     */
    private async bindRuntimeQueuesToMainExchange(channel: any): Promise<void> {
        for (const { queue, routingKey } of RUNTIME_MAIN_EXCHANGE_QUEUES) {
            await channel.assertQueue(queue, {
                durable: true,
                arguments: { ...WORKFLOW_JOB_QUEUE_ARGUMENTS[queue] },
            });
            await channel.bindQueue(queue, 'workflow.exchange', routingKey);
        }
    }

    private async declareExchanges(channel: any): Promise<void> {
        await channel.assertExchange('workflow.exchange.dlx', 'topic', {
            durable: true,
        });
        await channel.assertExchange('workflow.events.dlx', 'topic', {
            durable: true,
        });
        await channel.assertExchange('orchestrator.exchange.dlx', 'topic', {
            durable: true,
        });
    }

    private async declareDLQQueues(channel: any): Promise<void> {
        await channel.assertQueue('workflow.jobs.dlq', {
            durable: true,
            arguments: { 'x-queue-type': 'quorum' },
        });
        await channel.bindQueue(
            'workflow.jobs.dlq',
            'workflow.exchange.dlx',
            '#',
        );

        await channel.assertQueue('workflow.events.dlq', {
            durable: true,
            arguments: { 'x-queue-type': 'quorum' },
        });
        await channel.bindQueue(
            'workflow.events.dlq',
            'workflow.events.dlx',
            '#',
        );

        await channel.assertQueue('orchestrator.dlq', {
            durable: true,
            arguments: { 'x-queue-type': 'quorum' },
        });
        await channel.bindQueue(
            'orchestrator.dlq',
            'orchestrator.exchange.dlx',
            '#',
        );
    }
}
