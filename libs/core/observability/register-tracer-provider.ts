import { context, propagation, trace, type TextMapPropagator, type TracerProvider } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { CompositePropagator, W3CBaggagePropagator, W3CTraceContextPropagator } from '@opentelemetry/core';

/** The propagator `NodeTracerProvider.register()` installed by default in OTel 2.x. */
export function defaultW3CPropagator(): TextMapPropagator {
    return new CompositePropagator({ propagators: [new W3CTraceContextPropagator(), new W3CBaggagePropagator()] });
}

/**
 * What `NodeTracerProvider.register()` did in OTel 2.x, which 3.x removed with
 * `NodeTracerProvider`: an enabled AsyncLocalStorage context manager, a
 * propagator, then the provider, each set as the global. The OTel API never
 * overwrites a global that is already set (Sentry may have set them first), so
 * each call is a no-op in that case, as `register()` was.
 */
export function registerTracerProvider(provider: TracerProvider, propagator: TextMapPropagator = defaultW3CPropagator()): void {
    const contextManager = new AsyncLocalStorageContextManager().enable();
    if (!context.setGlobalContextManager(contextManager)) contextManager.disable();
    propagation.setGlobalPropagator(propagator);
    trace.setGlobalTracerProvider(provider);
}
