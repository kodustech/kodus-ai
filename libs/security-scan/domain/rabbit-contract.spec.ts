import {
    compareRabbitContracts,
    readRabbitEndpoints,
    topicMatches,
} from './rabbit-contract';

const repo = (id: string) => ({
    id,
    fullName: 'example/' + id,
    revision: id + '-revision',
    host: 'example.test',
    platform: 'GITHUB',
});
const publisher = (payload: string) =>
    readRabbitEndpoints(
        repo('producer'),
        'publisher.ts',
        `
import { AmqpConnection } from '@golevelup/nestjs-rabbitmq';
class Publisher {
    constructor(private readonly bus: AmqpConnection) {}
    send() { return this.bus.publish('billing', 'invoice.created', ${payload}); }
}`,
    ).endpoints;
const consumer = (
    body: string,
    exchange = 'billing',
    routingKey = 'invoice.created',
) =>
    readRabbitEndpoints(
        repo('consumer'),
        'subscriber.ts',
        `
import { RabbitSubscribe } from '@golevelup/nestjs-rabbitmq';
class Worker {
    @RabbitSubscribe({exchange: '${exchange}', routingKey: '${routingKey}'})
    consume(message: Invoice) { ${body} }
}`,
    ).endpoints;
const useScope = 'return this.invoices.store({tenant: message.tenantId});';

it('identifies one missing scope field with a revision and line on each side', () => {
    const producer = publisher('{ invoiceId }');
    expect(compareRabbitContracts(producer, [])).toEqual([]);
    const result = compareRabbitContracts(producer, consumer(useScope));
    expect(result).toEqual([
        {
            exchange: 'billing',
            routingKey: 'invoice.created',
            missing: ['tenantId'],
        publisher: {
            repository: repo('producer'),
            file: 'publisher.ts',
            line: 5,
        },
            subscriber: {
                repository: repo('consumer'),
                file: 'subscriber.ts',
                line: 5,
            },
        },
    ]);
});

describe('topic bindings', () => {
    it.each([
        ['invoice.*', 'invoice.created', true],
        ['invoice.#', 'invoice.created.eu', true],
        ['#', 'invoice.created', true],
        ['invoice.#', 'invoice', true],
        ['*.created', 'invoice.created', true],
        ['invoice.*', 'invoice.created.eu', false],
        ['order.*', 'invoice.created', false],
    ])('binding %s receives %s: %s', (binding, key, expected) => {
        expect(topicMatches(binding, key)).toBe(expected);
    });

    it('matches keys past 32 words, and a run of # in linear time', () => {
        const long = Array.from({ length: 60 }, (_, i) => `w${i}`).join('.');
        expect(topicMatches('w0.#', long)).toBe(true);
        const hashes = Array.from({ length: 60 }, () => '#').join('.');
        const started = Date.now();
        expect(topicMatches(`${hashes}.never`, long)).toBe(false);
        expect(Date.now() - started).toBeLessThan(200);
    });

    it('flags a scope field a wildcard subscriber needs', () => {
        const result = compareRabbitContracts(
            publisher('{ invoiceId }'),
            consumer(useScope, 'billing', 'invoice.*'),
        );
        expect(result.map((f) => [f.routingKey, f.missing])).toEqual([
            ['invoice.created', ['tenantId']],
        ]);
    });
});

it('marks coverage partial for a publish on a receiver it cannot type', () => {
    const read = readRabbitEndpoints(
        repo('producer'),
        'publisher.ts',
        `
import { AmqpConnection } from '@golevelup/nestjs-rabbitmq';
class Publisher {
    constructor(private readonly bus) {}
    send() { return this.bus.publish('billing', 'invoice.created', {}); }
}`,
    );
    expect(read).toEqual({ endpoints: [], partial: true });
});

it('reads endpoints of classes inside a namespace', () => {
    const read = readRabbitEndpoints(
        repo('producer'),
        'publisher.ts',
        `
import { AmqpConnection } from '@golevelup/nestjs-rabbitmq';
namespace Billing {
    export class Publisher {
        constructor(private readonly bus: AmqpConnection) {}
        send() { return this.bus.publish('billing', 'invoice.created', { invoiceId }); }
    }
}`,
    );
    expect(read.endpoints.map((e) => [e.direction, e.routingKey])).toEqual([
        ['publish', 'invoice.created'],
    ]);
    expect(read.partial).toBe(false);
});

it('leaves matching, guarded, unrelated and unknown payloads unflagged', () => {
    expect(
        compareRabbitContracts(publisher('{ tenantId }'), consumer(useScope)),
    ).toEqual([]);
    expect(
        compareRabbitContracts(
            publisher('{}'),
            consumer('if (!message.tenantId) return; ' + useScope),
        ),
    ).toEqual([]);
    expect(
        compareRabbitContracts(publisher('{}'), consumer(useScope, 'audit')),
    ).toEqual([]);
    expect(
        compareRabbitContracts(publisher('{ ...invoice }'), consumer(useScope)),
    ).toEqual([]);
});

describe('subscriber payload and routing overrides', () => {
    function subscription(parameter: string, options = '') {
        return readRabbitEndpoints(
            repo('consumer'),
            'worker.ts',
            `
import { RabbitSubscribe, RabbitPayload as Payload, RabbitHeader } from '@golevelup/nestjs-rabbitmq';
class Worker {
    @RabbitSubscribe({ exchange: 'billing', routingKey: 'invoice.created' ${options} })
    consume(${parameter}) { ${useScope} }
}`,
        );
    }

    it.each([
        ['@Payload("details") message: Invoice', ''],
        ['@RabbitHeader() message: Headers', ''],
        ['message: Invoice, @RabbitHeader() headers: Headers', ''],
        ['@Payload(TransformPipe) message: Invoice', ''],
        ['message: Invoice', ', connection: "archive"'],
        ['message: Invoice', ', deserializer: decodeEnvelope'],
        ['message: Invoice', ', batchOptions: { size: 10 }'],
        ['message: Invoice', ', bindings: extraRoutes'],
    ])(
        'marks an unverified message shape or connection partial',
        (parameter, options) => {
            const read = subscription(parameter, options);
            expect(
                compareRabbitContracts(
                    publisher('{ details: { tenantId } }'),
                    read.endpoints,
                ),
            ).toEqual([]);
            expect(read.partial).toBe(true);
        },
    );

    it('accepts an explicit whole-message binding without a transform', () => {
        const read = subscription('@Payload() message: Invoice');
        expect(read.partial).toBe(false);
        expect(
            compareRabbitContracts(publisher('{}'), read.endpoints),
        ).toHaveLength(1);
    });
});

it('marks an explicitly injected producer connection as unverified', () => {
    const read = readRabbitEndpoints(
        repo('producer'),
        'api.ts',
        `
import { Inject } from '@nestjs/common';
import { AmqpConnection } from '@golevelup/nestjs-rabbitmq';
class Producer {
    constructor(@Inject("archive") private bus: AmqpConnection) {}
    send() { return this.bus.publish('billing', 'invoice.created', {}); }
}`,
    );
    expect(read.partial).toBe(true);
    expect(compareRabbitContracts(read.endpoints, consumer(useScope))).toEqual(
        [],
    );
});
