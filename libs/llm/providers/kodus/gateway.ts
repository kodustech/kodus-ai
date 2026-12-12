import { createLogger } from '@libs/core/log/logger';
import { runWithKodusPlatformLimiter } from '../../byok-limiter';
import { kodusCall, type Receipt } from './receipt';
import { endpoints, type Offering, type Route, type Vendor } from './routes';

const logger = createLogger('KodusGateway');
const transient = new Set([408, 429, 500, 502, 503, 504]);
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
    const live = (await cached.prices).get(route.model);
    if (
        !live ||
        rates(route).some(
            (rate, i) =>
                !Number.isFinite(live[i]) || Math.abs(rate - live[i]) > 1e-10,
        )
    ) {
        throw new Error('Unverified provider rate');
    }
    return new Date(cached.until - 60_000).toISOString();
}

function failed(route: Route, reason: string) {
    logger.warn({
        message: 'Kodus inference route unavailable',
        context: 'gatewayFetch',
        metadata: { upstream: route.upstream, model: route.model, reason },
    });
    const failures = (circuits.get(route)?.failures ?? 0) + 1;
    circuits.set(route, {
        failures,
        retryAt: failures >= 5 ? Date.now() + 60_000 : 0,
    });
}

// Only the platform's URLs, model IDs and credentials may reach this transport.
// The SDK still handles normalization, tools, reasoning and structured output.
export function gatewayFetch(
    offering: Offering,
    keyFor: (vendor: Vendor) => string,
): typeof fetch {
    return async (_url, init) => {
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
        for (const route of offering.routes.slice(0, 2)) {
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
            const response = await runWithKodusPlatformLimiter(
                { upstream, abortSignal: signal },
                async () => {
                    let verifiedAt: string;
                    try {
                        verifiedAt = await verify(route, key);
                    } catch {
                        failed(route, 'price unavailable or changed');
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
                        if (
                            !(err instanceof TypeError) &&
                            !(
                                err instanceof Error &&
                                err.name === 'TimeoutError'
                            )
                        )
                            throw err;
                        failed(route, 'transport');
                        return null;
                    }
                    if (transient.has(reply.status)) {
                        failed(route, String(reply.status));
                        await reply.body?.cancel();
                        return null;
                    }
                    circuits.delete(route);
                    // For non-streamed requests hold the shared concurrency permit until
                    // the provider finishes the body, even when it flushes headers early.
                    if (reply.ok && !body.stream && reply.body) {
                        const bytes = await reply.arrayBuffer();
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
                        if (!body.stream)
                            scope.durationMs += Date.now() - started;
                    }
                    return reply;
                },
                'kodus-gateway',
            );
            if (response) return response;
        }
        // A plain error prevents the SDK from retrying both upstreams again.
        throw new Error(
            'No available Kodus route within the verified price limit for ' +
                offering.id,
        );
    };
}
