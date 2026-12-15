// jsdom (used by React component specs) doesn't polyfill TextEncoder/
// TextDecoder — needed transitively by `jose` (imported from apps/web's
// helpers.ts). Node's node environment already has these globally, so this
// is a no-op there.
if (typeof (globalThis as any).TextEncoder === 'undefined') {
    const { TextEncoder, TextDecoder } = require('util');
    (globalThis as any).TextEncoder = TextEncoder;
    (globalThis as any).TextDecoder = TextDecoder;
}

if (!process.env.API_CRYPTO_KEY) {
    process.env.API_CRYPTO_KEY =
        '0000000000000000000000000000000000000000000000000000000000000000';
}

if (!process.env.CODE_MANAGEMENT_SECRET) {
    process.env.CODE_MANAGEMENT_SECRET =
        '0000000000000000000000000000000000000000000000000000000000000000';
}

if (!process.env.CODE_MANAGEMENT_WEBHOOK_TOKEN) {
    process.env.CODE_MANAGEMENT_WEBHOOK_TOKEN = 'test-webhook-token';
}

if (!process.env.API_LOG_LEVEL) {
    process.env.API_LOG_LEVEL = 'error';
}

// Mock logger globally to silence logs during tests. createLogger lives in
// libs/core/log now — silence it there so specs stay quiet (and don't spin up
// pino's worker-thread transport under jest).
jest.mock('@libs/core/log/logger', () => ({
    createLogger: () => ({
        log: jest.fn(),
        error: jest.fn(),
        warn: jest.fn(),
        debug: jest.fn(),
        info: jest.fn(),
    }),
    // TypeOrmCustomLogger formats bound values with it on every logged query.
    describeBoundValues: () => undefined,
}));

// The observability/tracing subsystem was ported out of into
// libs/core/observability. The real module connects to MongoDB and arms flush
// timers (open handles) on init — previously it was unreachable under tests
// because the global mock above left getObservability undefined.
// Stub it with a no-op observability so specs don't open real connections or
// leak timers (which made the suite hang for minutes).
jest.mock('@libs/core/observability', () => {
    const span: any = {};
    for (const m of [
        'setAttribute',
        'setAttributes',
        'setStatus',
        'recordException',
        'addEvent',
    ]) {
        span[m] = () => span;
    }
    span.end = () => {};
    span.isRecording = () => false;
    span.getSpanContext = () => ({ traceId: '', spanId: '' });

    const obs = {
        initialize: async () => {},
        setContext: () => {},
        getContext: () => ({ correlationId: 'test-correlation-id' }),
        startSpan: () => span,
        withSpan: (_s: any, fn: () => any) => fn(),
    };

    const id = (v: string) => () => v;
    return {
        getObservability: () => obs,
        IdGenerator: {
            correlationId: id('test-correlation-id'),
            callId: id('test-call-id'),
            executionId: id('test-execution-id'),
            sessionId: id('test-session-id'),
            generate: id('test-id'),
        },
        StorageEnum: { INMEMORY: 'memory', MONGODB: 'mongodb' },
    };
});

// mongodb 7.x loads its default `os` runtime adapter with a native `import('os')`
// (node_modules/mongodb/lib/runtime_adapters.js). Jest runs CommonJS without
// --experimental-vm-modules and does not transform node_modules, so that import
// rejects. The driver swallows the rejection, sends a handshake with an empty
// client metadata document, and mongod refuses it with "Missing required
// sub-document 'driver' in the client metadata document": every spec that opens
// a real Mongo connection fails at connect time. Hand the driver its `os`
// adapter (the option it documents for this) so the dynamic import never runs.
// The root `mongodb` and mongoose's own nested copy are separate modules, and
// connection_string.js reads `resolveRuntimeAdapters` off the module object
// at call time, so wrapping that export in each copy is enough.
// A driver copy without runtime_adapters predates the dynamic import and needs nothing.
const runtimeAdaptersOf = (from?: string) => {
    try {
        return require.resolve('mongodb/lib/runtime_adapters', from ? { paths: [from] } : undefined);
    } catch {
        return undefined;
    }
};
for (const from of [undefined, require.resolve('mongoose')]) {
    const path = runtimeAdaptersOf(from);
    if (!path) continue;
    const adapters = require(path);
    const resolveRuntimeAdapters = adapters.resolveRuntimeAdapters;
    adapters.resolveRuntimeAdapters = (options: {
        runtimeAdapters?: { os?: unknown };
    }) =>
        resolveRuntimeAdapters({
            ...options,
            runtimeAdapters: {
                ...options?.runtimeAdapters,
                os: options?.runtimeAdapters?.os ?? require('os'),
            },
        });
}
