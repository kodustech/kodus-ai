import { RabbitSubscribe } from '@golevelup/nestjs-rabbitmq';
import { Injectable } from '@nestjs/common';

import type { MessagePayload } from '@libs/core/domain/contracts/message-broker.service.contracts';
import { createLogger } from '@libs/core/log/logger';
import {
    NotificationDispatcherService,
    type NotificationMessage,
} from '@libs/notifications/application/notification-dispatcher.service';

/**
 * The notifications again, for the chat. In a queue of its own: the one of
 * NotificationConsumer is also read by processes without a chat (webhooks),
 * and what they take would never get there.
 */
@Injectable()
export class ChatNoticesConsumer {
    private readonly logger = createLogger(ChatNoticesConsumer.name);

    constructor(private readonly dispatcher: NotificationDispatcherService) {}

    @RabbitSubscribe({
        exchange: 'notification.exchange',
        routingKey: 'notification.#',
        queue: 'notification-chat-queue',
        queueOptions: {
            durable: true,
            arguments: { 'x-queue-type': 'quorum' },
        },
        createQueueIfNotExists: true,
    })
    async handle({
        payload,
    }: MessagePayload<NotificationMessage>): Promise<void> {
        try {
            await this.dispatcher.dispatchToChat(payload);
        } catch (error) {
            this.logger.error({
                message: 'Could not send a notification to the chat',
                context: ChatNoticesConsumer.name,
                error,
                metadata: {
                    event: payload.event,
                    organizationId: payload.organizationId,
                    correlationId: payload.correlationId,
                },
            });
            // Nothing was sent yet: the broker delivers it again.
            throw error;
        }
    }
}
