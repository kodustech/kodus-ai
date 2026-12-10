import { AmqpConnection } from '@golevelup/nestjs-rabbitmq';
import {
    countAmqpConsumersByChannel,
    listAmqpConsumers,
} from './amqp-consumers';

/**
 * Contract with the installed `@golevelup/nestjs-rabbitmq`: the worker's health
 * probe trusts the private `_consumers` store, so this registers consumers
 * through the lib's own `registerConsumerForQueue` (no broker needed) and
 * requires them to be visible through our reader. A release that changes the
 * store's shape again fails here, not in production as `consumer_missing`.
 */
describe('amqp-consumers against the real AmqpConnection', () => {
    const connection = () =>
        new AmqpConnection({ uri: 'amqp://unused', logger: undefined } as any);

    const register = (
        amqp: AmqpConnection,
        consumerTag: string,
        channelName: string,
        channel: object,
    ) =>
        (amqp as any).registerConsumerForQueue({
            type: 'subscribe',
            consumerTag,
            channel,
            msgOptions: { queueOptions: { channel: channelName } },
        });

    it('sees consumers registered by the lib, grouped by named channel', () => {
        const amqp = connection();
        const channelA = {};
        const channelB = {};

        register(amqp, 'tag-1', 'channel-webhook', channelA);
        register(amqp, 'tag-2', 'channel-webhook', channelA);
        register(amqp, 'tag-3', 'channel-feedback', channelB);

        expect(listAmqpConsumers(amqp)).toHaveLength(3);
        expect(countAmqpConsumersByChannel(amqp)).toEqual({
            'channel-webhook': 2,
            'channel-feedback': 1,
        });
    });

    it('stops seeing a consumer the lib unregisters', () => {
        const amqp = connection();
        const channel = {};
        register(amqp, 'tag-1', 'channel-webhook', channel);
        const [registration] = listAmqpConsumers(amqp);

        (amqp as any).unregisterConsumerForQueue(registration);

        expect(countAmqpConsumersByChannel(amqp)).toEqual({});
    });
});
