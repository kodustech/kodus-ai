import {
    countAmqpConsumersByChannel,
    listAmqpConsumers,
} from './amqp-consumers';

const registration = (tag: string, channel?: string) => ({
    consumerTag: tag,
    msgOptions: channel ? { queueOptions: { channel } } : {},
});

describe('amqp-consumers', () => {
    it('reads the 9.1 layout: Record keyed by consumerTag', () => {
        const amqp = {
            _consumers: {
                a: registration('a', 'channel-webhook'),
                b: registration('b', 'channel-webhook'),
                c: registration('c', 'channel-feedback'),
            },
        };

        expect(listAmqpConsumers(amqp)).toHaveLength(3);
        expect(countAmqpConsumersByChannel(amqp)).toEqual({
            'channel-webhook': 2,
            'channel-feedback': 1,
        });
    });

    it('reads the 9.2+ layout: Map of consumerTag to Map of channel to registration', () => {
        const channelA = {};
        const channelB = {};
        const amqp = {
            _consumers: new Map([
                [
                    'a',
                    new Map([[channelA, registration('a', 'channel-webhook')]]),
                ],
                [
                    'b',
                    new Map([
                        [channelA, registration('b', 'channel-webhook')],
                        [channelB, registration('b', 'channel-feedback')],
                    ]),
                ],
            ]),
        };

        expect(listAmqpConsumers(amqp)).toHaveLength(3);
        expect(countAmqpConsumersByChannel(amqp)).toEqual({
            'channel-webhook': 2,
            'channel-feedback': 1,
        });
    });

    it('regression: a Map store is not read as an empty Record', () => {
        // Object.values(new Map(...)) is [], which made the worker probe
        // report consumer_missing for every channel on @golevelup 9.2+.
        const amqp = {
            _consumers: new Map([
                ['a', new Map([[{}, registration('a', 'channel-webhook')]])],
            ]),
        };

        expect(countAmqpConsumersByChannel(amqp)).not.toEqual({});
    });

    it('falls back to __default__ when a consumer names no channel', () => {
        const amqp = { _consumers: { a: registration('a') } };

        expect(countAmqpConsumersByChannel(amqp)).toEqual({ __default__: 1 });
    });

    it.each([undefined, null, {}, { _consumers: undefined }, { _consumers: null }])(
        'returns no consumers for %p',
        (amqp) => {
            expect(listAmqpConsumers(amqp)).toEqual([]);
            expect(countAmqpConsumersByChannel(amqp)).toEqual({});
        },
    );
});
