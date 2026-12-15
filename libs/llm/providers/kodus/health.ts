import { createLogger } from '@libs/core/log/logger';
import { reportMessageToSentry } from '@libs/core/infrastructure/config/log/sentry';
import type { Route } from './routes';

const logger = createLogger('KodusGateway');
const alerts = new Map<string, number>();
const windows = new Map<Route, { at: number; slow: number; until: number }>();
const minute = 60_000;

const reasons = [
    'transport',
    'provider refusal',
    'ambiguous response',
    'rate limited',
    'price unavailable',
    'rate changed or missing',
    'sustained slow responses',
    'no eligible secondary',
    'no verified route',
] as const;
export type AlertReason = (typeof reasons)[number];

export function alertRoute(
    route: Route,
    reason: AlertReason,
    details: Record<string, unknown> = {},
) {
    if (!reasons.includes(reason)) return;
    const tags = { upstream: route.upstream, model: route.model, reason };
    const id = JSON.stringify(tags);
    if ((alerts.get(id) ?? 0) > Date.now()) return;
    alerts.set(id, Date.now() + 15 * minute);
    logger.warn({
        message: 'Kodus inference route alert',
        context: 'gateway',
        metadata: { ...tags, ...details },
    });
    void reportMessageToSentry('Kodus gateway: ' + reason, {
        tags,
        extra: details,
    }).catch(() => undefined);
}

export function degraded(route: Route) {
    return (windows.get(route)?.until ?? 0) > Date.now();
}

export interface Sample {
    elapsedMs: number;
    firstTokenMs?: number;
    outputTokens?: number;
}

export function observe(route: Route, sample: Sample) {
    const { elapsedMs, firstTokenMs, outputTokens } = sample;
    if (
        outputTokens == null ||
        !Number.isFinite(outputTokens) ||
        outputTokens <= 0 ||
        elapsedMs <= 0
    )
        return;
    const tps = (1000 * outputTokens) / elapsedMs;
    const metadata = {
        upstream: route.upstream,
        model: route.model,
        ...sample,
        effectiveTps: Math.round(tps),
    };
    logger.log({
        message: 'Kodus inference timing',
        context: 'gateway',
        metadata,
    });
    // Short answers mostly measure prompt processing. They don't vote on
    // throughput, but an observed slow first token still counts.
    const late = firstTokenMs !== undefined && firstTokenMs > 5000;
    if (outputTokens < 128 && !late) return;
    const previous = windows.get(route);
    const now = Date.now();
    const consecutive =
        previous && now - previous.at < 5 * minute ? previous.slow : 0;
    const slow = late || tps < 50 ? consecutive + 1 : 0;
    const until = slow >= 3 ? now + minute : 0;
    windows.set(route, { at: now, slow, until });
    if (until) alertRoute(route, 'sustained slow responses', metadata);
}

// Inspect bounded SSE frames while forwarding the original bytes unchanged.
// Never log content or infer first-token latency from HTTP response headers.
export function measureStream(
    reply: Response,
    started: number,
    done: (sample: Sample) => void,
) {
    if (!reply.body) return reply;
    const decoder = new TextDecoder();
    let pending = '',
        firstTokenMs: number | undefined,
        outputTokens: number | undefined;
    const read = (line: string) => {
        if (!line.startsWith('data:')) return;
        try {
            const event = JSON.parse(line.slice(5));
            const delta = event.choices?.[0]?.delta;
            if (
                delta?.content ||
                delta?.reasoning_content ||
                delta?.reasoning ||
                delta?.tool_calls?.length
            ) {
                firstTokenMs ??= Date.now() - started;
            }
            if (typeof event.usage?.completion_tokens === 'number')
                outputTokens = event.usage.completion_tokens;
        } catch {
            /* comments, partial frames and [DONE] carry no usage */
        }
    };
    const stream = reply.body.pipeThrough(
        new TransformStream<Uint8Array, Uint8Array>({
            transform(bytes, controller) {
                controller.enqueue(bytes);
                const lines = (
                    pending + decoder.decode(bytes, { stream: true })
                ).split('\n');
                pending = lines.pop() ?? '';
                if (pending.length > 65536) pending = '';
                lines.forEach(read);
            },
            flush() {
                read(pending + decoder.decode());
                done({
                    elapsedMs: Date.now() - started,
                    firstTokenMs,
                    outputTokens,
                });
            },
        }),
    );
    return new Response(stream, {
        headers: reply.headers,
        status: reply.status,
    });
}
