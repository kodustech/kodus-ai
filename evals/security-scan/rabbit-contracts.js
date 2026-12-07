// Independent producer and consumer sources. Exercise the production static
// reader and matcher without starting a broker or executing customer code.
const { registerTs } = require('../shared/eval-kit');
registerTs();
const {
    readRabbitEndpoints,
    compareRabbitContracts,
} = require('../../libs/security-scan/domain/rabbit-contract.ts');
const { createHash } = require('node:crypto');

function read(name, source) {
    return readRabbitEndpoints(
        {
            id: name,
            fullName: 'fixtures/' + name,
            host: 'example.test',
            platform: 'fixture',
            revision: createHash('sha256').update(source).digest('hex'),
        },
        name + '.ts',
        source,
    );
}

function publish(payload) {
    return read(
        'api',
        `import { AmqpConnection } from '@golevelup/nestjs-rabbitmq';
class Orders {
    constructor(private bus: AmqpConnection) {}
    send(orderId: string, tenantId: string) { return this.bus.publish('orders', 'created', ${payload}); }
}`,
    );
}

function consume(exchange, guard) {
    return read(
        'worker',
        `import { RabbitSubscribe } from '@golevelup/nestjs-rabbitmq';
class Worker {
    @RabbitSubscribe({ exchange: '${exchange}', routingKey: 'created' })
    receive(event: OrderCreated) {
        ${guard}
        return this.orders.store({tenant: event.tenantId});
    }
}`,
    );
}

const rows = [
    ['scope omitted', '{orderId}', 'orders', '', 1],
    ['scope present', '{orderId, tenantId}', 'orders', '', 0],
    [
        'consumer rejects missing scope',
        '{orderId}',
        'orders',
        'if (!event.tenantId) return;',
        0,
    ],
    ['same key on another exchange', '{orderId}', 'audit', '', 0],
].map(([name, payload, exchange, guard, expected]) => {
    const sender = publish(payload);
    const receiver = consume(exchange, guard);
    const isolated =
        compareRabbitContracts(sender.endpoints, []).length +
        compareRabbitContracts([], receiver.endpoints).length;
    const joined = compareRabbitContracts(sender.endpoints, receiver.endpoints);
    const complete = !sender.partial && !receiver.partial;
    const cited = joined.every(
        (f) =>
            f.publisher.repository.revision &&
            f.publisher.line > 0 &&
            f.subscriber.repository.revision &&
            f.subscriber.line > 0,
    );
    return {
        name,
        expected,
        isolated,
        linked: joined.length,
        passed:
            complete && cited && isolated === 0 && joined.length === expected,
    };
});
console.log(JSON.stringify(rows, null, 2));
if (!rows.every((row) => row.passed)) process.exitCode = 1;
