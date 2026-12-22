import { jitteredBackoffMs, sleep } from '../../retry-policy';
import { LLM_CALL_TIMEOUT_MS } from '../../llm-call';
import {
    kodusAttempt,
    KodusRouteCooling,
    KodusRouteNotStarted,
    KodusRouteSaturated,
    KodusCompletionUnconfirmed,
} from './route-error';
import {
    alertRoute,
    degraded,
    observe,
    measureStream,
    type Sample,
    type AlertReason,
} from './health';
import {
    BYOKQueueTimeout,
    kodusQueueTimeout,
    runWithKodusPlatformLimiter,
} from '../../byok-limiter';
import { kodusCall, type Receipt } from './receipt';
import {
    endpoints,
    enabledOffering,
    offerings,
    type Offering,
    type Route,
    type Vendor,
} from './routes';

const UPSTREAM_IDLE_MS = 180_000;
// Include the 90s severity deadline while ignoring short caller budgets.
const MIN_TIMEOUT_SILENCE_MS = 60_000;
const PROBE_RECHECK_MS = 20_000;
type Probe = { expires: number };
const probes = new Map<Route, Probe>();
// Once a short probe timed out with no alternate, give one replacement
// twice the idle budget. Otherwise a healthy 200s model can
// never close its circuit. The first request is never replayed.
const extendedRecovery = new WeakSet<Route>();
const circuits = new Map<
    Route,
    { failures: number; retryAt: number; rateLimited: boolean }
>();
const catalogs = new Map<
    Vendor,
    { until: number; prices: Promise<Map<string, number[]>> }
>();

// Silence is a routing hint for new spans only. Never cancel or replay
// slow generations, and don't penalize a route still serving other calls.
const inflight = new WeakMap<
    Route,
    { count: number; blocked: number; lastActivity: number }
>();
function preferAlternate(route: Route) {
    const active = inflight.get(route);
    if (
        active &&
        active.count > active.blocked &&
        Date.now() - active.lastActivity >= UPSTREAM_IDLE_MS
    )
        return true;
    // After a failed recovery probe, reduce exposure to a prolonged outage.
    // Pinned calls and callers without a usable alternate retain normal recovery.
    const circuit = circuits.get(route);
    return (
        !!circuit &&
        circuit.failures > 5 &&
        !circuit.rateLimited &&
        circuit.retryAt > Date.now() - 240_000
    );
}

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

type KeyFor = (vendor: Vendor) => string;

function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (reason: unknown) => void;
    const promise = new Promise<T>((accept, fail) => {
        resolve = accept;
        reject = fail;
    });
    return { promise, resolve, reject };
}

// Only an error before connecting proves that a second dispatch is safe.
function connectionRefused(error: unknown): boolean {
    const e = error as { code?: string; cause?: { code?: string } };
    return [
        'ENOTFOUND',
        'EAI_AGAIN',
        'ECONNREFUSED',
        'UND_ERR_CONNECT_TIMEOUT',
        'ENETUNREACH',
        'EHOSTUNREACH',
    ].includes(e?.cause?.code ?? e?.code ?? '');
}

// A shared deadline may cancel multiple lenses at once. Only prolonged
// silence before or during JSON generation is a health signal, once per deadline and route.
const observedDeadlines = new WeakMap<object, Set<Route>>();
function recordTransportFailure(
    route: Route,
    signal?: AbortSignal,
    lastActivity?: number,
) {
    if (signal?.aborted) {
        const reason = signal.reason;
        if (
            lastActivity !== undefined &&
            typeof reason === 'object' &&
            reason?.name === 'TimeoutError' &&
            Date.now() - lastActivity >= MIN_TIMEOUT_SILENCE_MS
        ) {
            const seen = observedDeadlines.get(reason) ?? new Set<Route>();
            if (!seen.has(route)) {
                seen.add(route);
                observedDeadlines.set(reason, seen);
                failed(route, 'transport');
            }
        }
        signal.throwIfAborted();
    }
    failed(route, 'transport');
}

async function prices(vendor: Vendor, keyFor: KeyFor) {
    const response = await fetch(endpoints[vendor] + '/models', {
        headers: { Authorization: 'Bearer ' + keyFor(vendor) },
        redirect: 'error',
        signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) throw new Error('Unavailable model directory');
    const { data } = await response.json();
    const result = new Map<string, number[]>();
    const seen = new Set<string>();
    for (const entry of data) {
        // Never let directory ordering select a quote for a duplicated ID.
        if (seen.has(entry.id)) {
            result.delete(entry.id);
            continue;
        }
        seen.add(entry.id);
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
        // Silk omits currency on its USD feed. An explicit currency or
        // additional request fee must still match our token-only USD quote.
        if (
            !(vendor === 'silk' && p.currency === undefined) &&
            String(p.currency).toLowerCase() !== 'usd'
        )
            continue;
        if (
            p.request !== undefined &&
            p.request !== 0 &&
            !(typeof p.request === 'string' && /^0(?:\.0+)?$/.test(p.request))
        )
            continue;
        const factor = vendor === 'silk' ? 1e6 : vendor === 'wafer' ? 0.01 : 1;
        result.set(
            entry.id,
            values.map((value) => Number(value) * factor),
        );
    }
    return result;
}

class DirectoryFailure extends Error {
    readonly counted = new Set<Route>();
}

// All callers waiting on this lookup receive the same failure object.
async function verify(route: Route, keyFor: KeyFor) {
    const vendor = route.upstream;
    let cached = catalogs.get(vendor);
    if (!cached || cached.until <= Date.now()) {
        const lookup = prices(vendor, keyFor).catch(() => {
            if (catalogs.get(vendor)?.prices === lookup)
                catalogs.delete(vendor);
            throw new DirectoryFailure('Directory unavailable');
        });
        cached = { until: Date.now() + 60_000, prices: lookup };
        catalogs.set(vendor, cached);
    }
    const directory = await cached.prices;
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

function failed(route: Route, reason: AlertReason, cooldownMs = 60_000) {
    const failures = (circuits.get(route)?.failures ?? 0) + 1;
    if (
        failures >= 5 ||
        reason === 'price unavailable' ||
        reason === 'provider refusal'
    )
        alertRoute(route, reason);
    circuits.set(route, {
        failures,
        rateLimited: reason === 'rate limited',
        retryAt: failures >= 5 ? Date.now() + cooldownMs : 0,
    });
}

// Stop waiting on behalf of this caller without cancelling other consumers.
async function waitForShared<T>(
    pending: Promise<T>,
    signal?: AbortSignal | null,
) {
    if (!signal) return pending;
    const cancelled = deferred<never>();
    const abort = () => cancelled.reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    try {
        return await Promise.race([pending, cancelled.promise]);
    } finally {
        signal.removeEventListener('abort', abort);
    }
}

const selecting = new WeakMap<object, Promise<void>>();

// Only the platform's URLs, model IDs and credentials may reach this transport.
// The SDK still handles normalization, tools, reasoning and structured output.
export function gatewayFetch(
    offering: Offering,
    keyFor: (vendor: Vendor) => string,
    hasFallback = false,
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
            (degraded(candidates[0]) || preferAlternate(candidates[0])) &&
            !degraded(candidates[1]) &&
            !preferAlternate(candidates[1])
        )
            candidates.reverse();
        const attempt = kodusAttempt.getStore();
        let queueBudget = kodusQueueTimeout.getStore();
        let queueTimedOut = false;
        let admitted = false;
        let refusedConnection = false;
        let retriedConnection = false;
        let throttled: Response | undefined;
        let retryAt = Infinity;
        let resumeAt = Infinity;
        let probeAt = Infinity;
        let activeProbe: Probe | undefined;
        for (const [index, route] of candidates.entries()) {
            const { upstream, model } = route;
            if (
                pinned &&
                (pinned.selection !== offering.id ||
                    pinned.upstream !== upstream)
            )
                continue;
            const key = keyFor(upstream);
            if (!key || !withinCap(offering.routes[0], route)) continue;
            const cooling = () => {
                const circuit = circuits.get(route);
                const now = Date.now();
                const probe = probes.get(route);
                const until = Math.max(
                    circuit?.retryAt ?? 0,
                    Math.min(probe?.expires ?? 0, now + PROBE_RECHECK_MS),
                );
                if (until <= now) return false;
                if (probe) {
                    if (until < probeAt) {
                        probeAt = until;
                        activeProbe = probe;
                    }
                } else if (circuit?.rateLimited)
                    retryAt = Math.min(retryAt, until);
                else resumeAt = Math.min(resumeAt, until);
                return true;
            };
            if (cooling()) continue;
            let probe: Probe | undefined;
            let deadline: ReturnType<typeof setTimeout> | undefined;
            const current = () => !probe || probes.get(route) === probe;
            const fail = (reason: AlertReason) => {
                if (current()) failed(route, reason);
            };
            let signal = init.signal ?? undefined;
            signal?.throwIfAborted();
            const streamed = deferred<Response>();
            const queuedAt = Date.now();
            const next = candidates[1];
            const canSwitch =
                !pinned &&
                index === 0 &&
                next &&
                withinCap(offering.routes[0], next) &&
                keyFor(next.upstream) &&
                !probes.has(next) &&
                (circuits.get(next)?.retryAt ?? 0) <= queuedAt;
            // Bound each implicit queue while another supplier or the org's
            // fallback can still take the call. Pinned steps cannot switch.
            const canFailOver = !pinned && hasFallback;
            const maxQueueWait =
                queueBudget ||
                (canSwitch || canFailOver ? PROBE_RECHECK_MS : undefined);
            let activity:
                | { count: number; blocked: number; lastActivity: number }
                | undefined;
            const heartbeat = () => {
                if (activity) activity.lastActivity = Date.now();
            };
            const limited = runWithKodusPlatformLimiter(
                { upstream, abortSignal: signal, queueTimeoutMs: maxQueueWait },
                async () => {
                    if (queueBudget && queueBudget > 0)
                        queueBudget = Math.max(
                            1,
                            queueBudget - (Date.now() - queuedAt),
                        );
                    // A preceding job can open the circuit while this one queues.
                    if (cooling()) return null;
                    admitted = true;
                    refusedConnection = false;
                    let verifiedAt: string;
                    try {
                        verifiedAt = await waitForShared(
                            verify(route, keyFor),
                            signal,
                        );
                    } catch (error) {
                        signal?.throwIfAborted();
                        if (error instanceof DirectoryFailure) {
                            resumeAt = Math.min(resumeAt, Date.now() + 2000);
                            if (error.counted.has(route)) return null;
                            error.counted.add(route);
                        }
                        fail('price unavailable');
                        return null;
                    }
                    signal?.throwIfAborted();
                    // Only reserve a probe once both the queue and shared lookup
                    // have completed. The permit owns it through body consumption.
                    if (cooling()) return null;
                    if ((circuits.get(route)?.failures ?? 0) >= 5) {
                        probe = { expires: Date.now() + UPSTREAM_IDLE_MS };
                        probes.set(route, probe);
                    }
                    // Track provider silence independently of the caller's
                    // shared deadline. Only probes and streams renew their idle timers.
                    const controller = new AbortController();
                    signal = signal
                        ? AbortSignal.any([signal, controller.signal])
                        : controller.signal;
                    const alternatives =
                        probe && !pinned
                            ? candidates.filter(
                                  (other) =>
                                      other !== route &&
                                      withinCap(offering.routes[0], other) &&
                                      keyFor(other.upstream),
                              )
                            : [];
                    const alternateReady = () =>
                        alternatives.some(
                            (other) =>
                                !probes.has(other) &&
                                (circuits.get(other)?.retryAt ?? 0) <=
                                    Date.now(),
                        );
                    const extended =
                        !!probe &&
                        !body.stream &&
                        !alternateReady() &&
                        extendedRecovery.delete(route);
                    let waitingForReader = false;
                    const progress = (timeoutMs = UPSTREAM_IDLE_MS) => {
                        if (!current() || signal?.aborted) return;
                        if (probe) probe.expires = Date.now() + timeoutMs;
                        if (deadline) clearTimeout(deadline);
                        deadline = setTimeout(() => {
                            if (
                                !waitingForReader &&
                                current() &&
                                !signal?.aborted
                            ) {
                                if (probe) {
                                    // Yield to a ready alternate. A sole route can retry immediately.
                                    const ready = alternateReady();
                                    failed(
                                        route,
                                        'transport',
                                        ready ? undefined : 0,
                                    );
                                    if (!ready && !body.stream && !extended)
                                        extendedRecovery.add(route);
                                    else extendedRecovery.delete(route);
                                    probes.delete(route);
                                } else fail('transport');
                            }
                            controller.abort(
                                new KodusCompletionUnconfirmed(
                                    probe
                                        ? 'Kodus recovery probe expired'
                                        : 'Kodus completion stalled',
                                ),
                            );
                        }, timeoutMs);
                    };
                    // Generation can delay headers even when streaming.
                    // Only recovery probes have a shorter initial lease.
                    progress(
                        probe
                            ? extended
                                ? 2 * UPSTREAM_IDLE_MS
                                : UPSTREAM_IDLE_MS
                            : LLM_CALL_TIMEOUT_MS,
                    );
                    const started = Date.now();
                    activity = inflight.get(route) ?? {
                        count: 0,
                        blocked: 0,
                        lastActivity: started,
                    };
                    activity.count++;
                    inflight.set(route, activity);
                    let reply: Response;
                    // A cancellation while waiting for headers cannot prove
                    // non-delivery. Only undo this dispatch on connection refusal.
                    const previouslySent = attempt?.dispatched ?? false;
                    if (attempt) attempt.dispatched = true;
                    try {
                        const pending = fetch(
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
                        reply = await waitForShared(pending, signal);
                    } catch (err) {
                        if (current())
                            recordTransportFailure(route, signal, started);
                        else signal?.throwIfAborted();
                        if (connectionRefused(err)) {
                            refusedConnection = true;
                            if (attempt) attempt.dispatched = previouslySent;
                            return null;
                        }
                        // Do not leak raw provider errors into SDK retry classification.
                        throw new KodusCompletionUnconfirmed(
                            'Unconfirmed Kodus completion',
                        );
                    }
                    heartbeat();
                    let lastActivity = Date.now();
                    // Ordinary JSON keeps the original wall-clock deadline through EOF.
                    if (probe || body.stream)
                        progress(
                            extended ? 2 * UPSTREAM_IDLE_MS : UPSTREAM_IDLE_MS,
                        );
                    if (reply.status === 429) {
                        fail('rate limited');
                        void throttled?.body?.cancel().catch(() => undefined);
                        throttled = reply;
                        return null;
                    }
                    if ([401, 402, 403, 404].includes(reply.status)) {
                        fail('provider refusal');
                        void reply.body?.cancel().catch(() => undefined);
                        return null;
                    }
                    if (reply.status === 408 || reply.status >= 500) {
                        fail('ambiguous response');
                        void reply.body?.cancel().catch(() => undefined);
                        throw new KodusCompletionUnconfirmed(
                            'Unconfirmed Kodus completion HTTP ' + reply.status,
                        );
                    }
                    // For non-streamed requests hold the shared concurrency permit until
                    // the provider finishes the body, even when it flushes headers early.
                    const record = (sample: Sample) => {
                        if (!current()) return;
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
                        const reading = new Response(
                            reply.body.pipeThrough(
                                new TransformStream<Uint8Array, Uint8Array>({
                                    transform(chunk, controller) {
                                        if (chunk.byteLength) {
                                            heartbeat();
                                            lastActivity = Date.now();
                                            if (probe)
                                                progress(
                                                    extended
                                                        ? 2 * UPSTREAM_IDLE_MS
                                                        : UPSTREAM_IDLE_MS,
                                                );
                                        }
                                        controller.enqueue(chunk);
                                    },
                                }),
                                { signal },
                            ),
                        ).arrayBuffer();
                        const bytes = await waitForShared(
                            reading,
                            signal,
                        ).catch(() => {
                            if (current())
                                recordTransportFailure(
                                    route,
                                    signal,
                                    lastActivity,
                                );
                            else signal?.throwIfAborted();
                            throw new KodusCompletionUnconfirmed(
                                'Interrupted Kodus completion',
                            );
                        });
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
                        // cancellation or failure.
                        let readerCancelled = false;
                        let bridgeController!: TransformStreamDefaultController<Uint8Array>;
                        const active = activity;
                        // A chunk waiting for downstream demand proves upstream
                        // progress. Bound the permit without penalizing the route.
                        const observed = reply.body.pipeThrough(
                            new TransformStream<Uint8Array, Uint8Array>({
                                transform(chunk, controller) {
                                    heartbeat();
                                    waitingForReader = true;
                                    active.blocked++;
                                    progress(
                                        probe
                                            ? UPSTREAM_IDLE_MS
                                            : LLM_CALL_TIMEOUT_MS,
                                    );
                                    controller.enqueue(chunk);
                                },
                            }),
                            { signal },
                        );
                        // Node 24 supports transformer cancellation even
                        // though the DOM declaration omits this hook.
                        const transformer: Transformer<
                            Uint8Array,
                            Uint8Array
                        > & {
                            cancel(): void;
                        } = {
                            transform(chunk, controller) {
                                waitingForReader = false;
                                active.blocked--;
                                heartbeat();
                                progress();
                                controller.enqueue(chunk);
                            },
                            start(controller) {
                                bridgeController = controller;
                            },
                            cancel() {
                                readerCancelled = true;
                            },
                        };
                        const bridge = new TransformStream(transformer);
                        const stop = () =>
                            bridgeController.error(signal?.reason);
                        // A blocked write can outlive pipeTo's abort signal
                        // until the consumer reads again, even on healthy routes.
                        signal?.addEventListener('abort', stop, { once: true });
                        if (signal?.aborted) stop();
                        streamed.resolve(
                            new Response(bridge.readable, {
                                status: reply.status,
                                headers: reply.headers,
                            }),
                        );
                        try {
                            // Keep provider errors out of the bridge's cancel
                            // hook so it only observes downstream cancellation.
                            const copying = observed.pipeTo(bridge.writable, {
                                signal,
                                preventAbort: true,
                            });
                            await waitForShared(copying, signal);
                        } catch (error) {
                            if (!signal?.aborted && !readerCancelled) {
                                fail('transport');
                                bridgeController.error(error);
                            }
                            return reply;
                        } finally {
                            if (waitingForReader) active.blocked--;
                            signal?.removeEventListener('abort', stop);
                        }
                    }
                    if (reply.ok && current()) {
                        circuits.delete(route);
                        extendedRecovery.delete(route);
                    }
                    return reply;
                },
                'kodus-gateway',
            )
                .catch((error) => {
                    if (!(error instanceof BYOKQueueTimeout)) throw error;
                    queueTimedOut = true;
                    // A saturated route never dispatched. Let an idle alternate
                    // start immediately without spending a second queue budget.
                    if (queueBudget) queueBudget = 1;
                    // Without a fallback only the first wait is speculative.
                    // Rejoin once if the alternate declines or cannot start.
                    // Ambiguous completions throw before reaching this entry.
                    // Preserve the remaining deadline for a configured fallback.
                    else if (canSwitch && !hasFallback) candidates.push(route);
                    return null;
                })
                .finally(() => {
                    if (activity && --activity.count === 0)
                        inflight.delete(route);
                    if (deadline) clearTimeout(deadline);
                    if (probe && current()) probes.delete(route);
                });
            const response = body.stream
                ? await Promise.race([limited, streamed.promise])
                : await limited;
            if (response) {
                void throttled?.body?.cancel().catch(() => undefined);
                return response;
            }
            // Give a sole (or pinned) supplier one reconnect after proven
            // non-delivery. Release the permit before sleeping, then recheck
            // admission, the circuit and the price like any other request.
            if (
                refusedConnection &&
                !retriedConnection &&
                !canFailOver &&
                !probe &&
                !queueTimedOut &&
                !cooling() &&
                (pinned ||
                    !candidates.some(
                        (other) =>
                            other !== route &&
                            keyFor(other.upstream) &&
                            withinCap(offering.routes[0], other),
                    ))
            ) {
                retriedConnection = true;
                const caller = init.signal ?? undefined;
                await sleep(jitteredBackoffMs(1), caller).catch((error) => {
                    caller?.throwIfAborted();
                    throw error;
                });
                candidates.push(route);
            }
        }
        if (throttled) return throttled;
        if (Number.isFinite(retryAt)) {
            if (attempt) attempt.localThrottle = true;
            return Response.json(
                { error: { message: 'Kodus route cooling down' } },
                {
                    status: 429,
                    headers: {
                        'Retry-After': String(
                            Math.max(
                                1,
                                Math.ceil((retryAt - Date.now()) / 1000),
                            ),
                        ),
                    },
                },
            );
        }
        if (probeAt < resumeAt)
            throw new KodusRouteCooling(
                Math.max(1, probeAt - Date.now()),
                activeProbe,
            );
        if (Number.isFinite(resumeAt))
            throw new KodusRouteCooling(Math.max(1, resumeAt - Date.now()));
        if (refusedConnection)
            throw new KodusRouteNotStarted(
                'Kodus provider connection refused for ' + offering.id,
            );
        // A genuine pricing failure or provider refusal still needs reporting.
        if (queueTimedOut && !admitted)
            throw new KodusRouteSaturated(
                'Kodus provider capacity is busy. Queue wait expired for ' +
                    offering.id,
            );
        throw new KodusRouteNotStarted(
            'No available Kodus route within the verified price limit for ' +
                offering.id,
        );
    };
    return async (url, init) => {
        // Waiting on another step's tariff selection is also pre-dispatch.
        const attempt = kodusAttempt.getStore();
        if (attempt) attempt.enteredGateway = true;
        const scope = kodusCall.getStore();
        if (!scope) return dispatch(url, init);
        // Only the first dispatch selects a tariff. Waiters recheck the pin
        // after a failed leader rather than racing to choose a replacement.
        while (!scope.receipt) {
            init?.signal?.throwIfAborted();
            const pending = selecting.get(scope);
            if (pending) {
                await waitForShared(pending, init?.signal);
                continue;
            }
            const lock = deferred<void>();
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
                            await verify(route, keyFor);
                            return true;
                        } catch {
                            alertRoute(route, 'price unavailable');
                            return false;
                        }
                    }),
                );
                const available = healthy.filter(Boolean).length;
                if (available < Math.min(2, o.routes.length))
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
