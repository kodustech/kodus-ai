/**
 * The whole trace path as the apps boot it (`apps/*\/src/instrument.ts`):
 * Sentry init, then the Langfuse provider, then the AI SDK integration. An AI
 * SDK call runs inside `withLangfuseTrace` + `withLangfuseObservation` with the
 * telemetry `buildLangfuseTelemetry` builds, and the OTLP batch is read back
 * from a fake Langfuse server.
 *
 * Nothing in the pipeline is mocked except the model and Sentry's transport,
 * so this fails when an upgrade of Sentry, `@langfuse/*`, `ai` or
 * `@opentelemetry/*` makes spans stop reaching Langfuse, split into separate
 * traces, or lose the session, user, metadata or usage the UI groups by.
 */
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { gunzipSync } from 'node:zlib';

jest.mock('@sentry/nestjs', () => {
    const actual = jest.requireActual('@sentry/nestjs');
    return {
        ...actual,
        init: (options: Record<string, unknown>) =>
            actual.init({
                ...options,
                transport: () => ({
                    send: async () => ({}),
                    flush: async () => true,
                }),
            }),
    };
});

interface ReceivedBatch {
    path: string;
    authorization?: string;
    contentEncoding?: string;
    body: any;
}

interface ExportedSpan {
    scope: string;
    name: string;
    traceId: string;
    parentSpanId?: string;
    attributes: Record<string, unknown>;
}

function readBody(req: IncomingMessage): Promise<Buffer> {
    return new Promise((resolve, reject) => {
        const chunks: Buffer[] = [];
        req.on('data', (chunk: Buffer) => chunks.push(chunk));
        req.on('end', () => resolve(Buffer.concat(chunks)));
        req.on('error', reject);
    });
}

/** OTLP/JSON attribute value → plain JS value. */
function otlpValue(value: Record<string, any>): unknown {
    if ('stringValue' in value) return value.stringValue;
    if ('intValue' in value) return Number(value.intValue);
    if ('doubleValue' in value) return value.doubleValue;
    if ('boolValue' in value) return value.boolValue;
    if ('arrayValue' in value) {
        return (value.arrayValue.values ?? []).map(otlpValue);
    }
    return value;
}

/** Langfuse 6 JSON-encodes metadata values on the span, strings included. */
function decodedMetadata(
    span: ExportedSpan,
    prefix: string,
): Record<string, unknown> {
    return Object.fromEntries(
        Object.entries(span.attributes)
            .filter(([key]) => key.startsWith(prefix))
            .map(([key, value]) => [
                key.slice(prefix.length),
                JSON.parse(String(value)),
            ]),
    );
}

/** Every span in the OTLP batches the fake server received. */
function exportedSpans(batches: ReceivedBatch[]): ExportedSpan[] {
    return batches.flatMap((batch) =>
        batch.body.resourceSpans.flatMap((rs: any) =>
            rs.scopeSpans.flatMap((ss: any) =>
                ss.spans.map((s: any) => ({
                    scope: ss.scope.name,
                    name: s.name,
                    traceId: s.traceId,
                    parentSpanId: s.parentSpanId || undefined,
                    attributes: Object.fromEntries(
                        s.attributes.map((a: any) => [
                            a.key,
                            otlpValue(a.value),
                        ]),
                    ),
                })),
            ),
        ),
    );
}

describe('Langfuse span export wiring (Sentry 11 + Langfuse 6 + AI SDK 7)', () => {
    const originalEnv = { ...process.env };
    const batches: ReceivedBatch[] = [];
    let server: Server;
    let langfuse: typeof import('@libs/core/log/langfuse');

    beforeAll(async () => {
        server = createServer(async (req, res) => {
            const raw = await readBody(req);
            const encoding = req.headers['content-encoding'];
            const text = (encoding === 'gzip' ? gunzipSync(raw) : raw).toString(
                'utf8',
            );
            batches.push({
                path: req.url ?? '',
                authorization: req.headers.authorization,
                contentEncoding: encoding,
                body: JSON.parse(text),
            });
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end('{}');
        });
        await new Promise<void>((resolve) =>
            server.listen(0, '127.0.0.1', resolve),
        );
        const { port } = server.address() as AddressInfo;

        Object.assign(process.env, {
            API_NODE_ENV: 'test',
            API_BETTERSTACK_DSN: 'https://public@o0.ingest.example.invalid/1',
            LANGFUSE_TRACING: 'true',
            LANGFUSE_PUBLIC_KEY: 'pk-lf-wiring',
            LANGFUSE_SECRET_KEY: 'sk-lf-wiring',
            LANGFUSE_BASE_URL: `http://127.0.0.1:${port}`,
            LANGFUSE_ENVIRONMENT: 'wiring',
        });

        // Same order as instrument.ts.
        const { setupSentry } =
            await import('@libs/core/infrastructure/config/log/sentry');
        expect(setupSentry('worker')).toBe(true);
        langfuse = await import('@libs/core/log/langfuse');
        langfuse.registerLangfuseStandalone();
        langfuse.registerLangfuseAiSdkTelemetry();
    });

    afterAll(async () => {
        await langfuse?.shutdownLangfuse();
        await jest.requireActual('@sentry/nestjs').close(1_000);
        await new Promise((resolve) => server.close(resolve));
        process.env = { ...originalEnv };
    });

    it('registers the Langfuse provider as the global one after Sentry init', () => {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const { trace } = require('@opentelemetry/api');
        expect(trace.getTracerProvider().getDelegate().constructor.name).toBe(
            'NodeTracerProvider',
        );
    });

    it('exports the observation and the AI SDK spans as one trace with session, user, metadata and usage', async () => {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const { generateText } = require('ai');
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const { MockLanguageModelV4 } = require('ai/test');
        const model = new MockLanguageModelV4({
            doGenerate: async () =>
                ({
                    content: [{ type: 'text', text: 'looks good' }],
                    finishReason: { unified: 'stop', raw: 'stop' },
                    usage: {
                        inputTokens: { total: 11 },
                        outputTokens: { total: 4 },
                    },
                    warnings: [],
                }) as any,
        });

        const sessionId = langfuse.pullRequestSessionId({
            organizationId: 'org-1',
            repositoryId: 'repo-1',
            pullRequestId: 7,
        });
        const telemetry = langfuse.buildLangfuseTelemetry(
            'code-review-finder',
            {
                organizationId: 'org-1',
                pullRequestId: 7,
                provider: 'anthropic',
            },
        );

        const returnedTraceId = await langfuse.withLangfuseTrace(
            {
                traceName: 'code-review',
                sessionId,
                userId: 'org-1',
                metadata: { organizationId: 'org-1', teamId: undefined },
                tags: ['review'],
            },
            () =>
                langfuse.withLangfuseObservation(
                    'finder-call',
                    async (traceId) => {
                        await generateText({
                            model,
                            prompt: 'review this diff',
                            ...langfuse.toAiSdkTelemetryArgs(telemetry),
                        });
                        return traceId;
                    },
                    { correlationId: 'corr-1' },
                    () => ({ findings: 0 }),
                ),
        );
        await langfuse.flushLangfuse();

        expect(batches.length).toBeGreaterThan(0);
        for (const batch of batches) {
            expect(batch.path).toBe('/api/public/otel/v1/traces');
            expect(batch.authorization).toBe(
                `Basic ${Buffer.from('pk-lf-wiring:sk-lf-wiring').toString('base64')}`,
            );
            // Langfuse 6 gzips span batches by default.
            expect(batch.contentEncoding).toBe('gzip');
        }

        const spans = exportedSpans(batches);

        const observation = spans.find((s) => s.name === 'finder-call');
        expect(observation).toBeDefined();
        expect(observation.scope).toBe('langfuse-sdk');
        expect(returnedTraceId).toBe(observation.traceId);
        expect(
            decodedMetadata(observation, 'langfuse.observation.metadata.'),
        ).toEqual({ correlationId: 'corr-1' });
        expect(
            JSON.parse(
                String(observation.attributes['langfuse.observation.output']),
            ),
        ).toEqual({ findings: 0 });

        const aiSpans = spans.filter((s) => s.scope !== 'langfuse-sdk');
        expect(aiSpans.length).toBeGreaterThan(0);
        // No span starts a trace of its own.
        expect(new Set(spans.map((s) => s.traceId))).toEqual(
            new Set([observation.traceId]),
        );

        const generation = aiSpans.find(
            (s) => s.attributes['gen_ai.usage.input_tokens'] !== undefined,
        );
        expect(generation).toBeDefined();
        expect(generation.attributes).toEqual(
            expect.objectContaining({
                'gen_ai.request.model': 'mock-model-id',
                'gen_ai.usage.input_tokens': 11,
                'gen_ai.usage.output_tokens': 4,
            }),
        );
        expect(
            decodedMetadata(generation, 'langfuse.observation.metadata.'),
        ).toEqual({
            organizationId: 'org-1',
            pullRequestId: 7,
            provider: 'anthropic',
        });

        for (const span of spans) {
            expect(span.attributes).toEqual(
                expect.objectContaining({
                    'session.id': 'org-1:repo-1:7',
                    'user.id': 'org-1',
                    'langfuse.trace.name': 'code-review',
                    'langfuse.trace.tags': ['review'],
                    'langfuse.environment': 'wiring',
                }),
            );
            // Undefined trace metadata is dropped, not sent as "undefined".
            expect(decodedMetadata(span, 'langfuse.trace.metadata.')).toEqual({
                organizationId: 'org-1',
            });
        }
    });

    it('puts every model call of one run under a single root observation that carries the input and output', async () => {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const { generateText } = require('ai');
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const { MockLanguageModelV4 } = require('ai/test');
        const model = new MockLanguageModelV4({
            doGenerate: async () =>
                ({
                    content: [{ type: 'text', text: 'done' }],
                    finishReason: { unified: 'stop', raw: 'stop' },
                    usage: {
                        inputTokens: { total: 3 },
                        outputTokens: { total: 1 },
                    },
                    warnings: [],
                }) as any,
        });
        const telemetry = langfuse.buildLangfuseTelemetry('two-calls');
        batches.length = 0;

        // No withLangfuseObservation here: the conversation and business
        // validation runs open nothing but this wrapper.
        await langfuse.withLangfuseTrace(
            {
                traceName: 'businessRulesValidation',
                sessionId: 'org-1:repo-1:8',
                input: { door: 'command', pullRequestId: 8 },
            },
            async () => {
                await generateText({
                    model,
                    prompt: 'resolve the task',
                    ...langfuse.toAiSdkTelemetryArgs(telemetry),
                });
                await generateText({
                    model,
                    prompt: 'judge the diff',
                    ...langfuse.toAiSdkTelemetryArgs(telemetry),
                });
                return { outcome: 'validated' };
            },
            (r) => r,
        );
        await langfuse.flushLangfuse();

        const spans = exportedSpans(batches);
        const root = spans.find((s) => s.name === 'businessRulesValidation');
        expect(root).toBeDefined();
        expect(root.parentSpanId).toBeUndefined();
        expect(
            JSON.parse(String(root.attributes['langfuse.observation.input'])),
        ).toEqual({ door: 'command', pullRequestId: 8 });
        expect(
            JSON.parse(String(root.attributes['langfuse.observation.output'])),
        ).toEqual({ outcome: 'validated' });

        // Both model calls land in the root's trace instead of two of their own.
        expect(
            spans.filter(
                (s) => s.attributes['gen_ai.operation.name'] === 'chat',
            ),
        ).toHaveLength(2);
        expect(new Set(spans.map((s) => s.traceId))).toEqual(
            new Set([root.traceId]),
        );
        expect(spans.filter((s) => !s.parentSpanId)).toEqual([root]);
    });
});
