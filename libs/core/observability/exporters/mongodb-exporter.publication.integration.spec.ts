jest.mock('@libs/core/log/logger', () => ({
    createLogger: () => ({
        log: jest.fn(),
        error: jest.fn(),
        warn: jest.fn(),
        debug: jest.fn(),
        info: jest.fn(),
    }),
    deepSanitize: jest.requireActual('@libs/core/log/logger').deepSanitize,
}));

import { MongoClient } from 'mongodb';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { MongoDBExporter } from './mongodb-exporter';

const uri = process.env.TEST_MONGODB_URI;
(uri ? it : it.skip)(
    'reloads a delayed Kodus span with its retry publication time and original event time',
    async () => {
        const client = await MongoClient.connect(uri!);
        const dir = await mkdtemp(join(tmpdir(), 'kodus-retry-'));
        const db = client.db();
        const name = 'publication_' + randomUUID();
        const startTime = Date.parse('2026-11-10T12:00:00Z');
        const retry = startTime + 25 * 60000;
        try {
            // Reject the first attempt at the database boundary.
            const telemetry = await db.createCollection(name, {
                validator: { kodusPublishedAt: { $gte: new Date(retry) } },
            });
            const exporter = new MongoDBExporter({
                batchSize: 1000,
                flushIntervalMs: 60000,
            });
            Object.assign(exporter, {
                walPath: join(dir, 'wal.jsonl'),
                walProcessingPath: join(dir, 'wal.jsonl.processing'),
                dlqPath: join(dir, 'dlq.jsonl'),
                collections: { telemetry, logs: db.collection(name) },
                handleConnectionError: jest.fn(),
                scheduleReconnect: jest.fn(),
            });
            const clock = jest
                .spyOn(Date, 'now')
                .mockReturnValue(startTime + 3000);
            exporter.exportTelemetry({
                name: 'runtime.intent',
                context: {
                    traceId: randomUUID(),
                    spanId: randomUUID(),
                    traceFlags: 1,
                },
                duration: 2000,
                startTime,
                endTime: startTime + 2000,
                attributes: {
                    'organizationId': 'org-1',
                    'gen_ai.response.model': 'kodus:example',
                    'gen_ai.usage.total_tokens': 1100,
                    'gen_ai.usage.input_tokens': 1000,
                    'gen_ai.usage.output_tokens': 100,
                },
                status: { code: 'ok' },
            });
            await exporter.flush();
            expect(await telemetry.countDocuments()).toBe(0);
            clock.mockReturnValue(retry);
            await exporter.flush();
            expect(
                await telemetry
                    .find(
                        {},
                        {
                            projection: {
                                _id: 0,
                                timestamp: 1,
                                kodusPublishedAt: 1,
                            },
                        },
                    )
                    .toArray(),
            ).toEqual([
                {
                    timestamp: new Date(startTime),
                    kodusPublishedAt: new Date(retry),
                },
            ]);
        } finally {
            jest.restoreAllMocks();
            await db
                .collection(name)
                .drop()
                .catch(() => undefined);
            await client.close();
            await rm(dir, { recursive: true, force: true });
        }
    },
);
