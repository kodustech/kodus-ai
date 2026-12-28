import * as http from 'http';
import { getLastHealthProbe, startHealthProbe } from './health-probe';
import {
    closeServer,
    getHealth,
    waitListening,
} from './testing/health-probe-client';

function makeAppContext(amqp: unknown): any {
    return { get: () => amqp };
}

describe('startHealthProbe', () => {
    let server: http.Server | undefined;

    afterEach(async () => {
        if (server) {
            await closeServer(server);
            server = undefined;
        }
    });

    it('returns ok_no_amqp when requireAmqp is false', async () => {
        server = startHealthProbe({
            port: 0,
            appContext: makeAppContext(undefined),
            requireAmqp: false,
        });
        await waitListening(server);

        const res = await getHealth(server);

        expect(res.statusCode).toBe(200);
        expect(res.body.status).toBe('ok_no_amqp');
    });

    it('returns 503 amqp_not_resolved when DI cannot resolve AmqpConnection', async () => {
        const appContext = {
            get: () => {
                throw new Error('not found');
            },
        } as any;
        server = startHealthProbe({
            port: 0,
            appContext,
            requireAmqp: true,
        });
        await waitListening(server);

        const res = await getHealth(server);

        expect(res.statusCode).toBe(503);
        expect(res.body.status).toBe('amqp_not_resolved');
    });

    it('returns 503 amqp_disconnected when managedConnection.isConnected() is false', async () => {
        const amqp = {
            managedConnection: { isConnected: () => false },
        };
        server = startHealthProbe({
            port: 0,
            appContext: makeAppContext(amqp),
            requireAmqp: true,
        });
        await waitListening(server);

        const res = await getHealth(server);

        expect(res.statusCode).toBe(503);
        expect(res.body.status).toBe('amqp_disconnected');
    });

    it('returns ok_starting while inside the startup grace window', async () => {
        // Empty managedChannels + empty _consumers — would normally be 503,
        // but grace window short-circuits to healthy.
        const amqp = {
            managedConnection: { isConnected: () => true },
            managedChannels: {},
            _consumers: {},
        };
        server = startHealthProbe({
            port: 0,
            appContext: makeAppContext(amqp),
            requireAmqp: true,
            requiredChannels: ['channel-webhook'],
            startupGraceMs: 60_000,
        });
        await waitListening(server);

        const res = await getHealth(server);

        expect(res.statusCode).toBe(200);
        expect(res.body.status).toBe('ok_starting');
    });

    it('returns ok when consumers are kept in the 9.2+ layout (Map of Maps)', async () => {
        // @golevelup 9.2 changed AmqpConnection._consumers from a Record to
        // Map<consumerTag, Map<channel, registration>>. Read as a Record it is
        // empty, which made a healthy worker report consumer_missing.
        const registration = (tag: string, channel: string) => ({
            consumerTag: tag,
            msgOptions: { queueOptions: { channel } },
        });
        const amqp = {
            managedConnection: { isConnected: () => true },
            managedChannels: {
                'channel-webhook': {},
                'channel-code-review': {},
            },
            _consumers: new Map([
                [
                    'tag-wh',
                    new Map([[{}, registration('tag-wh', 'channel-webhook')]]),
                ],
                [
                    'tag-cr',
                    new Map([
                        [{}, registration('tag-cr', 'channel-code-review')],
                    ]),
                ],
            ]),
        };
        server = startHealthProbe({
            port: 0,
            appContext: makeAppContext(amqp),
            requireAmqp: true,
            requiredChannels: ['channel-webhook', 'channel-code-review'],
            startupGraceMs: 0,
        });
        await waitListening(server);

        const res = await getHealth(server);

        expect(res.statusCode).toBe(200);
        expect(res.body.status).toBe('ok');
    });

    it('returns 503 consumer_missing when the 9.2+ Map has no consumer for a required channel', async () => {
        const amqp = {
            managedConnection: { isConnected: () => true },
            managedChannels: { 'channel-webhook': {}, 'channel-feedback': {} },
            _consumers: new Map([
                [
                    'tag-wh',
                    new Map([
                        [
                            {},
                            {
                                consumerTag: 'tag-wh',
                                msgOptions: {
                                    queueOptions: { channel: 'channel-webhook' },
                                },
                            },
                        ],
                    ]),
                ],
            ]),
        };
        server = startHealthProbe({
            port: 0,
            appContext: makeAppContext(amqp),
            requireAmqp: true,
            requiredChannels: ['channel-webhook', 'channel-feedback'],
            startupGraceMs: 0,
        });
        await waitListening(server);

        const res = await getHealth(server);

        expect(res.statusCode).toBe(503);
        expect(res.body.status).toBe('consumer_missing');
        expect(res.body.noConsumer).toEqual(['channel-feedback']);
    });

    it('returns ok when all required channels have consumers in v9 layout', async () => {
        // v9 layout: consumers live on AmqpConnection._consumers (Record by
        // consumerTag) with consumer.msgOptions.channel naming the channel.
        const amqp = {
            managedConnection: { isConnected: () => true },
            managedChannels: {
                'channel-webhook': {},
                'channel-code-review': {},
                'channel-feedback': {},
            },
            _consumers: {
                'tag-wh': {
                    type: 'subscribe',
                    consumerTag: 'tag-wh',
                    msgOptions: { queueOptions: { channel: 'channel-webhook' } },
                },
                'tag-cr': {
                    type: 'subscribe',
                    consumerTag: 'tag-cr',
                    msgOptions: { queueOptions: { channel: 'channel-code-review' } },
                },
                'tag-fb': {
                    type: 'subscribe',
                    consumerTag: 'tag-fb',
                    msgOptions: { queueOptions: { channel: 'channel-feedback' } },
                },
            },
        };
        server = startHealthProbe({
            port: 0,
            appContext: makeAppContext(amqp),
            requireAmqp: true,
            requiredChannels: [
                'channel-webhook',
                'channel-code-review',
                'channel-feedback',
            ],
            startupGraceMs: 0,
        });
        await waitListening(server);

        const res = await getHealth(server);

        expect(res.statusCode).toBe(200);
        expect(res.body.status).toBe('ok');
    });

    it('returns 503 consumer_missing with `noConsumer` when a channel has zero consumers (zombie pattern)', async () => {
        // 'channel-feedback' is registered but no consumer ever attached.
        const amqp = {
            managedConnection: { isConnected: () => true },
            managedChannels: {
                'channel-webhook': {},
                'channel-feedback': {},
            },
            _consumers: {
                'tag-wh': {
                    type: 'subscribe',
                    consumerTag: 'tag-wh',
                    msgOptions: { queueOptions: { channel: 'channel-webhook' } },
                },
            },
        };
        server = startHealthProbe({
            port: 0,
            appContext: makeAppContext(amqp),
            requireAmqp: true,
            requiredChannels: ['channel-webhook', 'channel-feedback'],
            startupGraceMs: 0,
        });
        await waitListening(server);

        const res = await getHealth(server);

        expect(res.statusCode).toBe(503);
        expect(res.body.status).toBe('consumer_missing');
        expect(res.body.noConsumer).toEqual(['channel-feedback']);
        expect(res.body.missing).toEqual([]);
        expect(res.body.consumersByChannel).toEqual({ 'channel-webhook': 1 });
    });

    it('returns 503 consumer_missing with `missing` when a channel is not in managedChannels', async () => {
        const amqp = {
            managedConnection: { isConnected: () => true },
            managedChannels: {
                'channel-webhook': {},
                // 'channel-feedback' not declared at all
            },
            _consumers: {
                'tag-wh': {
                    type: 'subscribe',
                    consumerTag: 'tag-wh',
                    msgOptions: { queueOptions: { channel: 'channel-webhook' } },
                },
            },
        };
        server = startHealthProbe({
            port: 0,
            appContext: makeAppContext(amqp),
            requireAmqp: true,
            requiredChannels: ['channel-webhook', 'channel-feedback'],
            startupGraceMs: 0,
        });
        await waitListening(server);

        const res = await getHealth(server);

        expect(res.statusCode).toBe(503);
        expect(res.body.status).toBe('consumer_missing');
        expect(res.body.missing).toEqual(['channel-feedback']);
        expect(res.body.noConsumer).toEqual([]);
    });

    it('regression: empty _consumers (pre-fix bug shape) returns 503 noConsumer for every required channel', async () => {
        // Before the v9 fix, the probe inspected wrapper._consumers (which
        // didn't exist on ChannelWrapper in v9). This shape simulates that:
        // managedChannels populated but AmqpConnection._consumers empty.
        // After the fix, we correctly report all required channels as
        // missing-consumer instead of incorrectly reporting healthy.
        const amqp = {
            managedConnection: { isConnected: () => true },
            managedChannels: {
                'channel-webhook': {},
                'channel-code-review': {},
            },
            _consumers: {},
        };
        server = startHealthProbe({
            port: 0,
            appContext: makeAppContext(amqp),
            requireAmqp: true,
            requiredChannels: ['channel-webhook', 'channel-code-review'],
            startupGraceMs: 0,
        });
        await waitListening(server);

        const res = await getHealth(server);

        expect(res.statusCode).toBe(503);
        expect(res.body.noConsumer).toEqual([
            'channel-webhook',
            'channel-code-review',
        ]);
    });

    it('counts multiple consumers on the same channel correctly', async () => {
        // Some workers register more than one @RabbitSubscribe per channel
        // (different routing keys on the same named channel). Health should
        // still report ok and consumersByChannel should reflect the count.
        const amqp = {
            managedConnection: { isConnected: () => true },
            managedChannels: { 'channel-webhook': {} },
            _consumers: {
                'tag-1': {
                    type: 'subscribe',
                    consumerTag: 'tag-1',
                    msgOptions: { queueOptions: { channel: 'channel-webhook' } },
                },
                'tag-2': {
                    type: 'subscribe',
                    consumerTag: 'tag-2',
                    msgOptions: { queueOptions: { channel: 'channel-webhook' } },
                },
            },
        };
        server = startHealthProbe({
            port: 0,
            appContext: makeAppContext(amqp),
            requireAmqp: true,
            requiredChannels: ['channel-webhook'],
            startupGraceMs: 0,
        });
        await waitListening(server);

        const res = await getHealth(server);

        expect(res.statusCode).toBe(200);
        expect(res.body.status).toBe('ok');
    });

    it('returns 404 for unknown paths', async () => {
        server = startHealthProbe({
            port: 0,
            appContext: makeAppContext(undefined),
            requireAmqp: false,
        });
        await waitListening(server);

        const address = server.address();
        if (!address || typeof address === 'string') throw new Error('no port');
        const port = address.port;

        const statusCode = await new Promise<number>((resolve, reject) => {
            http.get(
                `http://127.0.0.1:${port}/nope`,
                { timeout: 1000 },
                (res) => {
                    res.resume();
                    resolve(res.statusCode ?? 0);
                },
            ).on('error', reject);
        });

        expect(statusCode).toBe(404);
    });

    describe('failure logging', () => {
        it('logs every failing probe with its status and details', async () => {
            const logger = { warn: jest.fn() };
            server = startHealthProbe({
                port: 0,
                appContext: makeAppContext({ managedConnection: { isConnected: () => true }, _consumers: {}, managedChannels: {} }),
                requireAmqp: true,
                requiredChannels: ['channel-code-review'],
                startupGraceMs: 0,
                logger,
            });
            await waitListening(server);

            const res = await getHealth(server);

            expect(res.statusCode).toBe(503);
            expect(logger.warn).toHaveBeenCalledTimes(1);
            expect(logger.warn.mock.calls[0][0]).toMatchObject({
                message: 'Health probe failing: consumer_missing',
                metadata: {
                    status: 'consumer_missing',
                    missing: ['channel-code-review'],
                },
            });
        });

        it('still answers the probe when the logger throws', async () => {
            const logger = {
                warn: jest.fn(() => {
                    throw new Error('logger down');
                }),
            };
            server = startHealthProbe({
                port: 0,
                appContext: makeAppContext({ managedConnection: { isConnected: () => false } }),
                requireAmqp: true,
                logger,
            });
            await waitListening(server);

            const res = await getHealth(server);

            expect(res.statusCode).toBe(503);
            expect(logger.warn).toHaveBeenCalled();
        });

        it('does not log a healthy probe', async () => {
            const logger = { warn: jest.fn() };
            server = startHealthProbe({
                port: 0,
                appContext: makeAppContext(undefined),
                requireAmqp: false,
                logger,
            });
            await waitListening(server);

            await getHealth(server);

            expect(logger.warn).not.toHaveBeenCalled();
        });

        it('records when the probe last answered and with what status', async () => {
            server = startHealthProbe({
                port: 0,
                appContext: makeAppContext({ managedConnection: { isConnected: () => false } }),
                requireAmqp: true,
                logger: { warn: jest.fn() },
            });
            await waitListening(server);
            const before = Date.now();

            await getHealth(server);

            expect(getLastHealthProbe()).toMatchObject({
                ok: false,
                status: 'amqp_disconnected',
            });
            expect(getLastHealthProbe()!.at).toBeGreaterThanOrEqual(before);
        });
    });
});
