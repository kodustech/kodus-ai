/**
 * Reads the consumers `@golevelup/nestjs-rabbitmq` registered on an
 * `AmqpConnection`, whatever shape the installed version keeps them in.
 *
 * `_consumers` is private to the lib and its shape changed between releases:
 *  - up to 9.1: `Record<consumerTag, registration>`
 *  - 9.2 and later: `Map<consumerTag, Map<channel, registration>>`
 *
 * Reading it as a Record on the newer shape yields no consumers at all
 * (`Object.values(new Map())` is `[]`), which made the worker's health probe
 * report `consumer_missing` for every channel. Both shapes are read here, in
 * one place, so a health check never depends on which release is installed.
 */
export type AmqpConsumerRegistration = {
    consumerTag?: string;
    msgOptions?: {
        queueOptions?: { channel?: string };
        channel?: string;
    };
};

function isMap(value: unknown): value is Map<unknown, unknown> {
    return Object.prototype.toString.call(value) === '[object Map]';
}

export function listAmqpConsumers(amqp: unknown): AmqpConsumerRegistration[] {
    const store = (amqp as { _consumers?: unknown } | null | undefined)
        ?._consumers;
    if (!store || typeof store !== 'object') {
        return [];
    }

    const entries: unknown[] = isMap(store)
        ? Array.from(store.values())
        : Object.values(store);

    const registrations: AmqpConsumerRegistration[] = [];
    for (const entry of entries) {
        if (isMap(entry)) {
            // 9.2+: one registration per channel under the same consumer tag.
            for (const registration of entry.values()) {
                registrations.push(registration as AmqpConsumerRegistration);
            }
        } else if (entry) {
            registrations.push(entry as AmqpConsumerRegistration);
        }
    }
    return registrations;
}

/** Name of the managed channel a consumer was registered on. */
export function amqpConsumerChannelName(
    registration: AmqpConsumerRegistration,
): string {
    const opts = registration?.msgOptions;
    return opts?.queueOptions?.channel ?? opts?.channel ?? '__default__';
}

export function countAmqpConsumersByChannel(
    amqp: unknown,
): Record<string, number> {
    const counts: Record<string, number> = {};
    for (const registration of listAmqpConsumers(amqp)) {
        const name = amqpConsumerChannelName(registration);
        counts[name] = (counts[name] ?? 0) + 1;
    }
    return counts;
}
