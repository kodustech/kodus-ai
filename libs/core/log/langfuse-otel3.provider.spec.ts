import { LangfuseSpanProcessor } from '@langfuse/otel';
import { context, propagation, ProxyTracerProvider, trace } from '@opentelemetry/api';
import { InMemorySpanExporter, TracerProvider } from '@opentelemetry/sdk-trace';

import { registerTracerProvider } from '@libs/core/observability/register-tracer-provider';

// @langfuse/otel 6.x types its processor against sdk-trace-base 2.x; langfuse.ts
// hangs it on a 3.x TracerProvider. This pins that spans still reach its
// exporter whole, and that registerTracerProvider's context manager is what
// keeps a child span under its parent across an await.
describe('LangfuseSpanProcessor on an OTel 3.x TracerProvider', () => {
    let exporter: InMemorySpanExporter;
    let provider: TracerProvider;

    beforeEach(() => {
        exporter = new InMemorySpanExporter();
        provider = new TracerProvider({
            spanProcessors: [
                new LangfuseSpanProcessor({
                    exporter,
                    publicKey: 'pk-test',
                    secretKey: 'sk-test',
                    baseUrl: 'http://localhost',
                    shouldExportSpan: () => true,
                }),
            ],
        });
    });

    afterEach(async () => {
        await provider.shutdown();
        trace.disable();
        context.disable();
        propagation.disable();
    });

    async function parentAndChildAcrossAwait(): Promise<void> {
        const tracer = trace.getTracer('langfuse-otel3-proof');
        await tracer.startActiveSpan('parent', { attributes: { 'kodus.step': 'review' } }, async (parent) => {
            await new Promise((resolve) => setTimeout(resolve, 5));
            const child = tracer.startSpan('child', { attributes: { 'kodus.model': 'm-1', 'kodus.tokens': 42 } });
            child.end();
            parent.end();
        });
        await provider.forceFlush();
    }

    it('exports parent and child with name, attributes and parent link once registered', async () => {
        registerTracerProvider(provider);
        expect((trace.getTracerProvider() as ProxyTracerProvider).getDelegate()).toBe(provider);

        await parentAndChildAcrossAwait();

        const spans = exporter.getFinishedSpans();
        const parent = spans.find((s) => s.name === 'parent');
        const child = spans.find((s) => s.name === 'child');
        expect(parent?.attributes['kodus.step']).toBe('review');
        expect(child?.attributes).toMatchObject({ 'kodus.model': 'm-1', 'kodus.tokens': 42 });
        expect(child?.spanContext().traceId).toBe(parent?.spanContext().traceId);
        expect(child?.parentSpanContext?.spanId).toBe(parent?.spanContext().spanId);
    });

    it('loses the parent across the await without a context manager (why the helper enables one)', async () => {
        trace.setGlobalTracerProvider(provider);

        await parentAndChildAcrossAwait();

        const spans = exporter.getFinishedSpans();
        const parent = spans.find((s) => s.name === 'parent');
        const child = spans.find((s) => s.name === 'child');
        expect(parent).toBeDefined();
        expect(child?.parentSpanContext).toBeUndefined();
        expect(child?.spanContext().traceId).not.toBe(parent?.spanContext().traceId);
    });
});
