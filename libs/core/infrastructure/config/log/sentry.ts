import * as Sentry from '@sentry/nestjs';

let sentryInitialized = false;

/**
 * Request headers, cookies and query keys Sentry must never collect. The first
 * five are the SDK's own v10 baseline (IP and proxy headers); `signature` adds
 * the webhook HMAC headers (`x-hub-signature-256`, `x-forgejo-signature`, ...),
 * which the SDK's built-in sensitive-key filter lets through. Entries match as
 * substrings of the key.
 */
const DENIED_KEY_FRAGMENTS = [
    'forwarded',
    '-ip',
    'remote-',
    'via',
    '-user',
    'signature',
];

/**
 * What error events may carry. Sentry 11 replaced `sendDefaultPii` with
 * `dataCollection` and, left unset, now collects request and response bodies,
 * cookies, the client IP, DB query data and queue payloads. Bodies here carry
 * BYOK API keys, OAuth codes and webhook payloads, so this pins the v10
 * default: headers and query strings minus the denied keys (the SDK still
 * masks authorization, cookie and *key/*token values), no bodies, no user or
 * IP, no cookies. Changing a field widens what leaves the process.
 */
export const SENTRY_DATA_COLLECTION = {
    userInfo: false,
    cookies: false,
    httpHeaders: {
        request: { deny: DENIED_KEY_FRAGMENTS },
        response: { deny: DENIED_KEY_FRAGMENTS },
    },
    httpBodies: [],
    urlQueryParams: { deny: DENIED_KEY_FRAGMENTS },
    genAI: { inputs: false, outputs: false },
    mcp: { inputs: false, outputs: false },
    databaseQueryData: false,
    queues: false,
    graphQL: { document: false, variables: false },
    stackFrameVariables: false,
} satisfies NonNullable<Sentry.NodeOptions['dataCollection']>;

/**
 * Sentry here captures errors only: no `tracesSampleRate`, so it emits no
 * spans. The OpenTelemetry side belongs to Langfuse (`registerLangfuseStandalone`
 * registers the global TracerProvider right after this runs).
 *
 * - `enableOpenTelemetrySetup: false` (Sentry 11's replacement for v10's
 *   `skipOpenTelemetrySetup: true`; also its default, spelled out because a
 *   Sentry-owned provider would make Langfuse's `register()` a no-op and every
 *   LLM span would be lost).
 * - `enableRuntimeChannelInjection: false`: Sentry 11 otherwise installs
 *   module hooks that rewrite Express, pg, mongoose and others at load time so
 *   they publish diagnostics-channel events. Only Sentry's tracing
 *   integrations consume those, and they are off; request data on errors comes
 *   from Node's built-in http channels and does not need the hooks.
 *
 * Returns `true` when Sentry was actually initialized (DSN present and
 * `Sentry.init` succeeded).
 */
export function setupSentry(
    componentType: 'api' | 'worker' | 'webhook',
): boolean {
    if (sentryInitialized) {
        return true;
    }

    const environment =
        process.env.API_NODE_ENV || process.env.NODE_ENV || 'development';

    const dsn = process.env.API_BETTERSTACK_DSN;
    if (!dsn) {
        return false;
    }

    try {
        Sentry.init({
            dsn,
            environment,
            release: `kodus-orchestrator@${
                process.env.SENTRY_RELEASE || environment
            }`,
            serverName: `kodus-${componentType}`,
            initialScope: {
                tags: {
                    component: componentType,
                },
            },
            enableOpenTelemetrySetup: false,
            enableRuntimeChannelInjection: false,
            dataCollection: SENTRY_DATA_COLLECTION,
        });

        sentryInitialized = true;
        return true;
    } catch (error) {
        const message =
            error instanceof Error ? error.message : 'unknown error';

        console.warn(
            '[Sentry] initialization failed, continuing without error tracking:',
            message,
        );
        return false;
    }
}

interface ReportExceptionOptions {
    context?: string;
    extra?: Record<string, unknown>;
    tags?: Record<string, string | number | boolean>;
}

function withSentryScope(
    options: ReportExceptionOptions,
    callback: () => void,
): void {
    if (!sentryInitialized) {
        return;
    }

    Sentry.withScope((scope) => {
        if (options.context) {
            scope.setTag('context', options.context);
        }

        for (const [key, value] of Object.entries(options.tags ?? {})) {
            scope.setTag(key, String(value));
        }

        for (const [key, value] of Object.entries(options.extra ?? {})) {
            scope.setExtra(key, value);
        }

        callback();
    });
}

async function flushSentry(): Promise<void> {
    try {
        await Sentry.flush(2_000);
    } catch {
        // Keep bootstrap and fatal error flows best-effort.
    }
}

export async function reportExceptionToSentry(
    exception: unknown,
    options: ReportExceptionOptions = {},
): Promise<void> {
    if (!sentryInitialized) {
        return;
    }

    withSentryScope(options, () => {
        Sentry.captureException(
            exception instanceof Error
                ? exception
                : new Error(String(exception)),
        );
    });

    await flushSentry();
}

export async function reportMessageToSentry(
    message: string,
    options: ReportExceptionOptions = {},
): Promise<void> {
    if (!sentryInitialized) {
        return;
    }

    withSentryScope(options, () => {
        Sentry.captureMessage(message);
    });

    await flushSentry();
}
