import {
    alertRoute,
    degraded,
    observe,
    measureStream,
    type Sample,
    type AlertReason,
} from './health';
import { runWithKodusPlatformLimiter } from '../../byok-limiter';
import { kodusCall, type Receipt } from './receipt';
import {
    endpoints,
    enabledOffering,
    offerings,
    type Offering,
    type Route,
    type Vendor,
} from './routes';

const circuits = new Map<Route, { failures: number; retryAt: number }>();
const catalogs = new Map<
    Vendor,
    { until: number; prices: Promise<Map<string, number[]>> }
>();

function rates({ pricing: p }: Route) {
    return [
        p.inputPerMillion,
        p.outputPerMillion,
        p.cacheReadPerMillion ?? p.inputPerMillion,
    ];
}

export function withinCap(primary: Route, candidate: Route) {
    const base = rates(primary);
    return rates(candidate).every(
        (v, i) =>
            Number.isFinite(v) &&
            v >= 0 &&
            Math.round(v * 1e9) * 100 <= Math.round(base[i] * 1e9) * 120,
    );
}

async function prices(vendor: Vendor, key: string) {
    const response = await fetch(endpoints[vendor] + '/models', {
        headers: { Authorization: 'Bearer ' + key },
        redirect: 'error',
        signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) throw new Error('Unavailable model directory');
    const { data } = await response.json();
    const result = new Map<string, number[]>();
    for (const entry of data) {
        const p = vendor === 'wafer' ? entry.wafer?.pricing : entry.pricing;
        if (!p) continue;
        const values =
            vendor === 'silk'
                ? [p.prompt, p.completion, p.input_cache_read]
                : vendor === 'wafer'
                  ? [
                        p.input_cents_per_million,
                        p.output_cents_per_million,
                        p.cache_read_cents_per_million,
                    ]
                  : [p.input_per_m, p.output_per_m, p.cached_input_per_m];
        if (vendor !== 'silk' && p.currency?.toLowerCase() !== 'usd') continue;
        const factor = vendor === 'silk' ? 1e6 : vendor === 'wafer' ? 0.01 : 1;
        result.set(
            entry.id,
            values.map((value) => Number(value) * factor),
        );
    }
    return result;
}

// Never extend an expired quote on error. Coalesce simultaneous refreshes.
async function verify(route: Route, key: string) {
    const vendor = route.upstream;
    let cached = catalogs.get(vendor);
    if (!cached || cached.until <= Date.now()) {
        cached = { until: Date.now() + 60_000, prices: prices(vendor, key) };
        catalogs.set(vendor, cached);
    }
    const directory = await cached.prices.catch((error) => {
        if (catalogs.get(vendor) === cached) catalogs.delete(vendor);
        throw error;
    });
    const live = directory.get(route.model);
    if (
        !live ||
        rates(route).some(
            (rate, i) =>
                !Number.isFinite(live[i]) || Math.abs(rate - live[i]) > 1e-10,
        )
    ) {
        alertRoute(route, 'rate changed or missing', {
            expected: rates(route),
            observed: live,
        });
        throw new Error('Unverified provider rate');
    }
    return new Date(cached.until - 60_000).toISOString();
}

function failed(route: Route, reason: AlertReason) {
    const failures = (circuits.get(route)?.failures ?? 0) + 1;
    if (failures >= 5 || reason === 'price unavailable')
        alertRoute(route, reason);
    circuits.set(route, {
        failures,
        retryAt: failures >= 5 ? Date.now() + 60_000 : 0,
    });
}

const selecting = new WeakMap<object, Promise<void>>();

// Only the platform's URLs, model IDs and credentials may reach this transport.
// The SDK still handles normalization, tools, reasoning and structured output.
export function gatewayFetch(
    offering: Offering,
    keyFor: (vendor: Vendor) => string,
): typeof fetch {
    const dispatch: typeof fetch = async (_url, init) => {
        if (typeof init?.body !== 'string')
            throw new Error('Expected a JSON completion request');
        const body = JSON.parse(init.body);
        // Some OpenAI-compatible endpoints omit the final usage event unless
        // requested explicitly. Output that already streamed must never replay.
        if (body.stream)
            body.stream_options = {
                ...body.stream_options,
                include_usage: true,
            };
        const scope = kodusCall.getStore();
        const pinned = scope?.receipt;
        // Prefer the alternate only for a new span. Keep the original price
        // anchor, and the primary as a last resort if the alternate fails.
        const candidates = offering.routes.slice(0, 2);
        if (
            !pinned &&
            candidates.length === 2 &&
            degraded(candidates[0]) &&
            !degraded(candidates[1])
        )
            candidates.reverse();
        for (const route of candidates) {
            const { upstream, model } = route;
            if (
                pinned &&
                (pinned.selection !== offering.id ||
                    pinned.upstream !== upstream)
            )
                continue;
            const key = keyFor(upstream);
            if (!key || !withinCap(offering.routes[0], route)) continue;
            const circuit = circuits.get(route);
            if (circuit && circuit.retryAt > Date.now()) continue;
            if (circuit && circuit.failures >= 5)
                circuit.retryAt = Date.now() + 60_000;
            const signal = init.signal ?? undefined;
            signal?.throwIfAborted();
            const streamed = Promise.withResolvers<Response>();
            const limited = runWithKodusPlatformLimiter(
                { upstream, abortSignal: signal },
                async () => {
                    let verifiedAt: string;
                    try {
                        verifiedAt = await verify(route, key);
                    } catch {
                        failed(route, 'price unavailable');
                        return null;
                    }
                    signal?.throwIfAborted();
                    const started = Date.now();
                    let reply: Response;
                    try {
                        reply = await fetch(
                            endpoints[upstream] + '/chat/completions',
                            {
                                method: 'POST',
                                redirect: 'error',
                                headers: {
                                    'Authorization': 'Bearer ' + key,
                                    'Content-Type': 'application/json',
                                },
                                body: JSON.stringify({ ...body, model }),
                                signal,
                            },
                        );
                    } catch (err) {
                        signal?.throwIfAborted();
                        failed(route, 'transport');
                        // A network failure after dispatch cannot prove the call was free.
                        throw new Error('Unconfirmed Kodus completion', {
                            cause: err,
                        });
                    }
                    if (reply.status === 429) {
                        failed(route, 'rate limited');
                        await reply.body?.cancel();
                        return null;
                    }
                    if (reply.status === 408 || reply.status >= 500) {
                        failed(route, 'ambiguous response');
                        await reply.body?.cancel();
                        // A retryable SDK HTTP error could replay the paid request.
                        throw new Error(
                            'Unconfirmed Kodus completion HTTP ' + reply.status,
                        );
                    }
                    circuits.delete(route);
                    // For non-streamed requests hold the shared concurrency permit until
                    // the provider finishes the body, even when it flushes headers early.
                    const record = (sample: Sample) => {
                        observe(route, sample);
                        if (scope) {
                            scope.durationMs += sample.elapsedMs;
                            if (sample.firstTokenMs != null)
                                scope.firstTokenMs ??= sample.firstTokenMs;
                        }
                    };
                    if (reply.ok && body.stream) {
                        reply = measureStream(reply, started, record);
                    } else if (reply.ok && reply.body) {
                        const bytes = await reply.arrayBuffer();
                        let outputTokens: number | undefined;
                        try {
                            outputTokens = JSON.parse(
                                new TextDecoder().decode(bytes),
                            )?.usage?.completion_tokens;
                        } catch {
                            /* the SDK handles malformed responses */
                        }
                        record({
                            outputTokens,
                            elapsedMs: Date.now() - started,
                        });
                        reply = new Response(bytes, {
                            status: reply.status,
                            headers: reply.headers,
                        });
                    }
                    if (reply.ok && scope) {
                        const receipt: Receipt = {
                            ...route,
                            selection: offering.id,
                            verifiedAt,
                            fallback: route !== offering.routes[0],
                        };
                        scope.receipt ??= receipt;
                        scope.requests++;
                    }
                    if (reply.ok && body.stream && reply.body) {
                        // Return headers immediately, but keep the permit until EOF,
                        // cancellation or failure. pipeTo forwards errors to the reader.
                        const bridge = new TransformStream<
                            Uint8Array,
                            Uint8Array
                        >();
                        streamed.resolve(
                            new Response(bridge.readable, {
                                status: reply.status,
                                headers: reply.headers,
                            }),
                        );
                        await reply.body.pipeTo(bridge.writable, { signal });
                    }
                    return reply;
                },
                'kodus-gateway',
            );
            const response = body.stream
                ? await Promise.race([limited, streamed.promise])
                : await limited;
            if (response) return response;
        }
        // A plain error prevents the SDK from retrying both upstreams again.
        throw new Error(
            'No available Kodus route within the verified price limit for ' +
                offering.id,
        );
    };
    return async (url, init) => {
        const scope = kodusCall.getStore();
        if (!scope) return dispatch(url, init);
        // Only the first dispatch selects a tariff. Waiters recheck the pin
        // after a failed leader rather than racing to choose a replacement.
        while (!scope.receipt) {
            init?.signal?.throwIfAborted();
            const pending = selecting.get(scope);
            if (pending) {
                const signal = init?.signal;
                if (!signal) {
                    await pending;
                    continue;
                }
                const cancelled = Promise.withResolvers<never>();
                const abort = () => cancelled.reject(signal.reason);
                signal.addEventListener('abort', abort, { once: true });
                try {
                    await Promise.race([pending, cancelled.promise]);
                } finally {
                    signal.removeEventListener('abort', abort);
                }
                continue;
            }
            const lock = Promise.withResolvers<void>();
            selecting.set(scope, lock.promise);
            try {
                return await dispatch(url, init);
            } finally {
                selecting.delete(scope);
                lock.resolve();
            }
        }
        return dispatch(url, init);
    };
}

// The credits cron checks enabled routes even when no reviews are running.
// This only calls model directories, never the paid completions endpoint.
export async function inspectRoutes(keyFor: (vendor: Vendor) => string) {
    return Promise.all(
        offerings
            .filter((o) => enabledOffering(o.id))
            .map(async (o) => {
                const healthy = await Promise.all(
                    o.routes.map(async (route) => {
                        const key = keyFor(route.upstream);
                        if (!key || !withinCap(o.routes[0], route))
                            return false;
                        try {
                            await verify(route, key);
                            return true;
                        } catch {
                            alertRoute(route, 'price unavailable');
                            return false;
                        }
                    }),
                );
                const available = healthy.filter(Boolean).length;
                if (available < 2)
                    alertRoute(
                        o.routes[0],
                        available
                            ? 'no eligible secondary'
                            : 'no verified route',
                        { selection: o.id },
                    );
                return { selection: o.id, available };
            }),
    );
}
