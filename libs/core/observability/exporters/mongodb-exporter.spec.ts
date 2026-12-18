// The global setup stub silences the logger with `createLogger` alone, which
// leaves `deepSanitize` undefined. These cases drive `_pushLog`, so this file
// keeps the real sanitizer and only replaces the logger itself.
jest.mock('@libs/core/log/logger', () => ({
    ...jest.requireActual('@libs/core/log/logger'),
    createLogger: () => ({
        log: jest.fn(),
        error: jest.fn(),
        warn: jest.fn(),
        debug: jest.fn(),
        info: jest.fn(),
    }),
}));

import { MongoDBExporter } from './mongodb-exporter';

function buildLog(message: string, payloadSize = 0): any {
    return {
        timestamp: new Date(),
        level: 'info',
        message,
        component: 'test-component',
        correlationId: 'corr-1',
        tenantId: 'tenant-1',
        metadata: {
            component: 'test-component',
            level: 'info',
            tenantId: 'tenant-1',
        },
        attributes:
            payloadSize > 0
                ? { payload: 'x'.repeat(payloadSize) }
                : { payload: 'ok' },
        createdAt: new Date(),
    };
}

describe('MongoDBExporter (log flush resilience)', () => {
    const originalLogLevel = process.env.API_LOG_LEVEL;

    beforeEach(() => {
        process.env.API_LOG_LEVEL = 'info';
    });

    afterAll(() => {
        process.env.API_LOG_LEVEL = originalLogLevel;
    });

    it('drops non-retryable oversized BSON failures instead of rebuffering forever', async () => {
        const exporter = new MongoDBExporter({
            batchSize: 500,
            flushIntervalMs: 60_000,
        });
        const insertMany = jest
            .fn()
            .mockRejectedValue(
                new Error(
                    'BSONObj size: 34233013 (0x20A5AB5) is invalid. Size must be between 0 and 16793600(16MB)',
                ),
            );

        (exporter as any).collections = {
            logs: { insertMany },
            telemetry: { insertMany: jest.fn() },
        };
        (exporter as any).handleConnectionError = jest
            .fn()
            .mockResolvedValue(undefined);
        (exporter as any).logBuffer = [buildLog('oversized batch candidate')];

        await (exporter as any).flushLogs();

        expect(insertMany).toHaveBeenCalledTimes(1);
        expect((exporter as any).logBuffer).toHaveLength(0);
    });

    it('keeps retrying transient connection failures', async () => {
        const exporter = new MongoDBExporter({
            batchSize: 500,
            flushIntervalMs: 60_000,
        });
        const transient = new Error('Topology is closed');
        transient.name = 'MongoNetworkError';
        const insertMany = jest.fn().mockRejectedValue(transient);

        (exporter as any).collections = {
            logs: { insertMany },
            telemetry: { insertMany: jest.fn() },
        };
        (exporter as any).handleConnectionError = jest
            .fn()
            .mockResolvedValue(undefined);
        (exporter as any).logBuffer = [buildLog('transient retry candidate')];

        await (exporter as any).flushLogs();

        expect((exporter as any).logBuffer).toHaveLength(1);
    });

    it('caps log buffer by bytes and keeps the newest entries when capacity is exceeded', async () => {
        const exporter = new MongoDBExporter({
            batchSize: 9999,
            flushIntervalMs: 60_000,
        });
        (exporter as any).maxLogBufferBytes = 5 * 1024;
        (exporter as any).logBuffer = [
            buildLog('older-log', 4 * 1024),
            buildLog('newer-log', 4 * 1024),
        ];
        (exporter as any).trimLogBufferToCapacity();

        const buffered = (exporter as any).logBuffer;
        expect(buffered).toHaveLength(1);
        expect(buffered[0].message).toBe('newer-log');
    });

    describe('when the log buffer is full', () => {
        // The real logger hands every log, the exporter's own included, back
        // to this exporter. Wire the mocked logger the same way so a warning
        // about dropped items lands in the same full buffer.
        function exporterWithFullBuffer() {
            const exporter = new MongoDBExporter({
                batchSize: 99_999,
                flushIntervalMs: 60_000,
            });
            const maxBufferSize = (exporter as any).maxBufferSize as number;
            (exporter as any).logBuffer = Array.from(
                { length: maxBufferSize },
                (_, i) => buildLog(`buffered-${i}`),
            );
            let warnCalls = 0;
            (exporter as any).logger.warn = jest.fn((entry: any) => {
                warnCalls++;
                if (warnCalls > 50) {
                    throw new Error('drop warning re-entered the exporter');
                }
                exporter.process('warn', entry.message, {
                    component: 'mongodb-exporter',
                    ...entry.metadata,
                });
            });
            return { exporter, maxBufferSize };
        }

        it('warns once and does not feed its own warning back into the buffer', () => {
            const { exporter, maxBufferSize } = exporterWithFullBuffer();

            expect(() =>
                exporter.process('info', 'one more', {
                    component: 'test-component',
                }),
            ).not.toThrow();

            const warn = (exporter as any).logger.warn as jest.Mock;
            expect(warn).toHaveBeenCalledTimes(1);
            expect(warn.mock.calls[0][0].metadata.droppedCount).toBe(1);
            const buffered = (exporter as any).logBuffer;
            expect(buffered).toHaveLength(maxBufferSize);
            expect(buffered[buffered.length - 1].message).toBe('one more');
        });

        it('reports later drops as one total per interval', () => {
            const { exporter } = exporterWithFullBuffer();
            const now = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
            try {
                for (let i = 0; i < 5; i++) {
                    exporter.process('info', `burst-${i}`, {
                        component: 'test-component',
                    });
                }
                const warn = (exporter as any).logger.warn as jest.Mock;
                expect(warn).toHaveBeenCalledTimes(1);

                now.mockReturnValue(1_000_000 + 60_000);
                exporter.process('info', 'after the interval', {
                    component: 'test-component',
                });

                expect(warn).toHaveBeenCalledTimes(2);
                expect(warn.mock.calls[1][0].metadata.droppedCount).toBe(5);
            } finally {
                now.mockRestore();
            }
        });
    });

    it('warns once about an oversized message without making the warning oversized too', () => {
        const exporter = new MongoDBExporter({
            batchSize: 99_999,
            flushIntervalMs: 60_000,
        });
        (exporter as any).maxLogDocumentBytes = 1024;
        // Same wiring as the real logger: the warning comes back through the
        // exporter, with its metadata as the log context.
        let warnCalls = 0;
        const warn = jest.fn((entry: any) => {
            warnCalls++;
            if (warnCalls > 50) {
                throw new Error('oversized warning re-entered the exporter');
            }
            exporter.process('warn', entry.message, {
                component: 'mongodb-exporter',
                ...entry.metadata,
            });
        });
        (exporter as any).logger.warn = warn;

        exporter.process('info', 'x'.repeat(4 * 1024), {
            component: 'test-component',
        });

        expect(warn).toHaveBeenCalledTimes(1);
        const metadata = warn.mock.calls[0][0].metadata;
        expect(metadata.messageLength).toBe(4 * 1024);
        expect(metadata.messagePreview.length).toBeLessThan(1024);
        expect(metadata).not.toHaveProperty('message');
        expect((exporter as any).logBuffer).toHaveLength(0);
    });

    it('does not recurse when its own oversized warning also measures as oversized', () => {
        // Serialization failures count as oversized. Near the stack limit
        // JSON.stringify throws for any item, the warning included.
        const exporter = new MongoDBExporter({
            batchSize: 99_999,
            flushIntervalMs: 60_000,
        });
        jest.spyOn(exporter as any, 'isLogItemOversized').mockReturnValue(true);
        let warnCalls = 0;
        const warn = jest.fn((entry: any) => {
            warnCalls++;
            if (warnCalls > 50) {
                throw new Error('oversized warning re-entered the exporter');
            }
            exporter.process('warn', entry.message, {
                component: 'mongodb-exporter',
                ...entry.metadata,
            });
        });
        (exporter as any).logger.warn = warn;

        exporter.process('info', 'any message', { component: 'test' });

        expect(warn).toHaveBeenCalledTimes(1);
    });

    it('drops a single log entry that exceeds the per-document byte safety limit', async () => {
        const exporter = new MongoDBExporter({
            batchSize: 9999,
            flushIntervalMs: 60_000,
        });
        (exporter as any).maxLogDocumentBytes = 1024;
        const insertMany = jest.fn().mockResolvedValue(undefined);
        (exporter as any).collections = {
            logs: { insertMany },
            telemetry: { insertMany: jest.fn() },
        };
        (exporter as any).logBuffer = [
            buildLog('too-large-log', 3 * 1024),
            buildLog('fits', 100),
        ];

        await (exporter as any).flushLogs();

        expect(insertMany).toHaveBeenCalledTimes(1);
        expect(insertMany.mock.calls[0][0]).toHaveLength(1);
        expect(insertMany.mock.calls[0][0][0].message).toBe('fits');
        expect((exporter as any).logBuffer).toHaveLength(0);
    });

    it('re-buffers remaining batches instead of hitting a null handle after a mid-flush connection loss', async () => {
        const exporter = new MongoDBExporter({
            batchSize: 9999,
            flushIntervalMs: 60_000,
        });
        // Force two separate insert batches.
        (exporter as any).maxLogInsertBatchBytes = 1024;

        const transient = new Error('Topology is closed');
        transient.name = 'MongoNetworkError';
        const insertMany = jest.fn().mockRejectedValue(transient);
        (exporter as any).collections = {
            logs: { insertMany },
            telemetry: { insertMany: jest.fn() },
        };
        // Mimic the real handleConnectionError -> resetConnection nulling the handle.
        (exporter as any).handleConnectionError = jest
            .fn()
            .mockImplementation(async () => {
                (exporter as any).collections = null;
            });
        const errorSpy = jest.spyOn((exporter as any).logger, 'error');
        (exporter as any).logBuffer = [
            buildLog('batch-one', 800),
            buildLog('batch-two', 800),
        ];

        await expect((exporter as any).flushLogs()).resolves.toBeUndefined();

        // Only the first batch is actually attempted; the second sees a null
        // handle and is re-buffered rather than throwing a (logged) TypeError.
        expect(insertMany).toHaveBeenCalledTimes(1);
        expect(errorSpy).toHaveBeenCalledTimes(1);
        const messages = (exporter as any).logBuffer.map((l: any) => l.message);
        expect(messages).toContain('batch-one');
        expect(messages).toContain('batch-two');
    });

    it('does not buffer logs when Mongo observability is disabled', async () => {
        const exporter = new MongoDBExporter({
            batchSize: 500,
            flushIntervalMs: 60_000,
            enableObservability: false,
        });

        await exporter.exportLog('error', 'should-not-buffer', {
            component: 'test-component',
        } as any);

        expect((exporter as any).logBuffer).toHaveLength(0);
    });

    it('waits for a flush already writing, then writes what arrived meanwhile, before dispose goes on', async () => {
        const exporter = new MongoDBExporter({
            batchSize: 500,
            flushIntervalMs: 60_000,
        });
        let releaseFirst!: () => void;
        const insertMany = jest
            .fn()
            .mockImplementationOnce(
                () =>
                    new Promise<void>((resolve) => {
                        releaseFirst = resolve;
                    }),
            )
            .mockResolvedValue(undefined);
        (exporter as any).collections = {
            logs: { insertMany },
            telemetry: { insertMany: jest.fn() },
        };
        (exporter as any).logBuffer = [buildLog('first')];

        const running = (exporter as any).flushLogs();
        (exporter as any).logBuffer.push(buildLog('arrived during write'));
        let flushed = false;
        const flushing = exporter.flush().then(() => (flushed = true));

        await new Promise((r) => setTimeout(r, 20));
        expect(flushed).toBe(false);

        releaseFirst();
        await running;
        await flushing;

        expect(insertMany).toHaveBeenCalledTimes(2);
        expect((exporter as any).logBuffer).toHaveLength(0);
    });

    it('keeps the running flush when a flush is asked for from inside its own start', async () => {
        const exporter = new MongoDBExporter({
            batchSize: 500,
            flushIntervalMs: 60_000,
        });
        let release!: () => void;
        let nested: Promise<void> | undefined;
        let calls = 0;
        (exporter as any).writeLogs = jest.fn(() => {
            calls += 1;
            if (calls === 1) {
                // A log written while the flush starts asks for a flush.
                nested = (exporter as any).flushLogs();
                return new Promise<void>((resolve) => (release = resolve));
            }
            return Promise.resolve();
        });

        const running = (exporter as any).flushLogs();
        await nested;
        let settled = false;
        void (exporter as any).flushLogs().then(() => (settled = true));
        await new Promise((r) => setTimeout(r, 10));

        expect(settled).toBe(false);
        release();
        await running;
    });
});

describe('MongoDBExporter indexes', () => {
    it('indexes telemetry by correlationId only, the key the per-execution lookups read', async () => {
        const exporter = new MongoDBExporter({
            batchSize: 500,
            flushIntervalMs: 60_000,
        });
        const telemetry = { createIndex: jest.fn().mockResolvedValue('ok') };
        (exporter as any).collections = {
            logs: { createIndex: jest.fn().mockResolvedValue('ok') },
            telemetry,
        };

        await (exporter as any).createIndexes();

        expect(telemetry.createIndex.mock.calls).toEqual([
            [{ correlationId: 1 }],
        ]);
    });
});

/**
 * #2639: 61% of error rows stored `metadata.organizationId: "unknown"`, and
 * ~28,600 of them carried the organization one level deeper, inside the
 * `params` the code-management services log. `SimpleLogger` flattens that
 * `metadata` into the processor context, so the exporter receives `{ params }`.
 */
describe('MongoDBExporter organization attribution', () => {
    const originalLogLevel = process.env.API_LOG_LEVEL;

    beforeEach(() => {
        process.env.API_LOG_LEVEL = 'info';
    });

    afterAll(() => {
        process.env.API_LOG_LEVEL = originalLogLevel;
    });

    const logged = (context: Record<string, any>) => {
        const exporter = new MongoDBExporter({
            batchSize: 500,
            flushIntervalMs: 60_000,
            bucketKeys: ['organizationId', 'teamId', 'tenantId'],
        });

        (exporter as any)._pushLog(
            'error',
            'Error to get default branch',
            'BitbucketCloudService',
            context,
        );

        return (exporter as any).logBuffer[0];
    };

    it('reads the pair from the params a service logs', () => {
        // The shape `SimpleLogger` produces for
        // `logger.error({ metadata: { params } })`: metadata is flattened.
        const entry = logged({
            component: 'BitbucketCloudService',
            params: {
                organizationAndTeamData: {
                    organizationId: 'org-1',
                    teamId: 'team-1',
                },
            },
        });

        expect(entry.metadata.organizationId).toBe('org-1');
        expect(entry.metadata.teamId).toBe('team-1');
        expect(entry.metadata.tenantId).toBe('org-1');
    });

    it('reads a pair set at the top level', () => {
        const entry = logged({
            component: 'AzureReposService',
            organizationAndTeamData: {
                organizationId: 'org-2',
                teamId: 'team-2',
            },
        });

        expect(entry.metadata.organizationId).toBe('org-2');
        expect(entry.metadata.teamId).toBe('team-2');
    });

    it('reads flat ids from params, as the Kody Learning cron logs them', () => {
        // kodyLearning.cron.ts logs `metadata: { params }` with
        // `params = { organizationId, teamId }`.
        const entry = logged({
            component: 'KodyLearningCronProvider',
            params: { organizationId: 'org-3', teamId: 'team-3' },
            timestamp: '2026-11-24T03:00:00.000Z',
        });

        expect(entry.metadata.organizationId).toBe('org-3');
        expect(entry.metadata.teamId).toBe('team-3');
        expect(entry.metadata.tenantId).toBe('org-3');
    });

    it('reads flat ids from payload, as the feedback sync logs them', () => {
        // save-feedback.use-case.ts logs `metadata: { payload }` with the
        // organization and team set flat on the payload.
        const entry = logged({
            component: 'SaveCodeReviewFeedbackUseCase',
            payload: {
                organizationId: 'org-4',
                teamId: 'team-4',
                automationExecutionsPRs: [1, 2],
            },
        });

        expect(entry.metadata.organizationId).toBe('org-4');
        expect(entry.metadata.teamId).toBe('team-4');
        expect(entry.metadata.tenantId).toBe('org-4');
    });

    it('reads a pair nested in payload', () => {
        const entry = logged({
            component: 'SomeUseCase',
            payload: {
                organizationAndTeamData: {
                    organizationId: 'org-5',
                    teamId: 'team-5',
                },
            },
        });

        expect(entry.metadata.organizationId).toBe('org-5');
        expect(entry.metadata.teamId).toBe('team-5');
    });

    it('prefers the top-level pair over params and payload', () => {
        const entry = logged({
            component: 'AzureReposService',
            organizationAndTeamData: {
                organizationId: 'org-top',
                teamId: 'team-top',
            },
            params: { organizationId: 'org-params', teamId: 'team-params' },
            payload: { organizationId: 'org-payload', teamId: 'team-payload' },
        });

        expect(entry.metadata.organizationId).toBe('org-top');
        expect(entry.metadata.teamId).toBe('team-top');
    });

    it('does not let a partial top-level pair hide a full one in params', () => {
        const entry = logged({
            component: 'BitbucketCloudService',
            organizationAndTeamData: { teamId: 'team-partial' },
            params: {
                organizationAndTeamData: {
                    organizationId: 'org-6',
                    teamId: 'team-6',
                },
            },
        });

        expect(entry.metadata.organizationId).toBe('org-6');
        expect(entry.metadata.teamId).toBe('team-6');
    });

    it('still redacts credentials when the org comes from a flat payload', () => {
        const entry = logged({
            component: 'SaveCodeReviewFeedbackUseCase',
            payload: {
                organizationId: 'org-4',
                teamId: 'team-4',
                password: 'hunter2',
                token: 'pat-secret',
            },
        });

        expect(entry.metadata.organizationId).toBe('org-4');
        expect(JSON.stringify(entry.attributes)).not.toContain('hunter2');
        expect(JSON.stringify(entry.attributes)).not.toContain('pat-secret');
    });

    it('still says unknown when no shape carries the pair', () => {
        const entry = logged({
            component: 'BitbucketCloudService',
            params: { repository: { id: 'repo-1' } },
        });

        expect(entry.metadata.organizationId).toBe('unknown');
        expect(entry.metadata.teamId).toBe('unknown');
    });

    it('still redacts credentials on the way to the buffer', () => {
        // The real `deepSanitize` runs here; the logger mock only silences
        // `createLogger`, so a redaction regression cannot hide behind it.
        const entry = logged({
            component: 'BitbucketCloudService',
            params: {
                organizationAndTeamData: {
                    organizationId: 'org-1',
                    teamId: 'team-1',
                },
                password: 'hunter2',
                token: 'pat-secret',
            },
        });

        expect(JSON.stringify(entry.attributes)).not.toContain('hunter2');
        expect(JSON.stringify(entry.attributes)).not.toContain('pat-secret');
    });
});
