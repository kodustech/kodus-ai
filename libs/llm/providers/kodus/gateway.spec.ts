import { encrypt } from '@libs/common/utils/crypto';
import { BYOKProvider } from '../../model-providers';
import {
    runWithBYOKLimiter,
    runWithKodusPlatformLimiter,
} from '../../byok-limiter';
import {
    kodusAttempt,
    KodusCompletionUnconfirmed,
    KodusRouteSaturated,
} from './route-error';
import { z } from 'zod';
import { LLM } from '../../llm';
import { runWithUsageMeter } from '../../usage-meter';
import { createAgentRunContext } from '../../agent-run-context';
import {
    getLlmObservability,
    setLlmObservability,
} from '../../llm-observability';
import { RateLimitPausedClock } from '../../rate-limit-window';
import '../../providers';
import { classifyLLMError, LlmErrorCategory } from '../../error-classifier';
import type { NormalizedModel } from '../../byok-config';
import {
    attachAttemptedSlot,
    readAttemptedSlot,
    runWithModelFailover,
    shouldFailoverToNextModel,
} from '../../model-failover';
import { generateText } from 'ai';
import { observe, measureStream } from './health';
import { gatewayFetch, inspectRoutes, withinCap } from './gateway';
import { kodusCall, legacyReceipt, readReceipt } from './receipt';
import { offerings, type Route } from './routes';
import { kodusModule } from './index';
import type { ProviderBuildConfig } from '../kernel/types';

const primary = offerings[0].routes[0];
const offer = offerings[0];
const original = process.env;
const realFetch = global.fetch;
const payload = {
    body: JSON.stringify({ messages: [], model: 'not-a-route' }),
};
const success = () =>
    Response.json({
        id: 'a',
        created: 123,
        object: 'chat.completion',
        model: 'deepseek-v4.1-flash-1214',
        choices: [
            {
                index: 0,
                message: { role: 'assistant', content: 'OK' },
                finish_reason: 'stop',
            },
        ],
        usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
    });

function mockProvider(status = 429, price = '0.00000008') {
    const mock = jest.fn(async (url: string, _init: RequestInit) => {
        const silk = url.includes('silkcompute');
        if (url.endsWith('/models'))
            return Response.json({
                data: silk
                    ? [
                          {
                              id: primary.model,
                              pricing: {
                                  prompt: price,
                                  completion: '0.00000024',
                                  input_cache_read: '0.000000006',
                              },
                          },
                      ]
                    : [
                          {
                              id: offer.routes[1].model,
                              pricing: {
                                  currency: 'USD',
                                  input_per_m: 0.04,
                                  output_per_m: 0.12,
                                  cached_input_per_m: 0.003,
                              },
                          },
                      ],
            });
        if (silk && status !== 200) return new Response(null, { status });
        return success();
    });
    global.fetch = mock as unknown as typeof fetch;
    return () =>
        mock.mock.calls.filter(([u]) => u.endsWith('/chat/completions'));
}
beforeEach(() => {
    jest.useFakeTimers({
        doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'],
    });
    jest.setSystemTime(Date.now() + offset);
    offset += 1800000;
    process.env = {
        ...original,
        API_KODUS_PROVIDER_MODELS: offer.id,
        API_KODUS_PROVIDER_SILK_API_KEY: 's',
        API_KODUS_PROVIDER_REFUSELESS_API_KEY: 'r',
    };
});
let offset = 0;
afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
    process.env = original;
    global.fetch = realFetch;
});

it('only advertises fallback with two configured upstreams', () => {
    const description = () => {
        const listing = kodusModule.modelListing!('kodus');
        if (listing?.kind !== 'static')
            throw new Error('expected static catalog');
        return listing.models.find((m) => m.id === offer.id)?.description;
    };
    expect(description()).toBe(
        'Pay per token at the serving provider’s rate. Same-model fallback available.',
    );
    delete process.env.API_KODUS_PROVIDER_REFUSELESS_API_KEY;
    expect(description()).toBe('Pay per token.');
});

it.each([false, true])(
    'releases a second silent probe at 360s and accepts new demand (pinned %s)',
    async (pinned) => {
        const routes = offer.routes
            .slice(0, pinned ? 2 : 1)
            .map((r) => ({ ...r }));
        const request = gatewayFetch({ ...offer, routes }, () => 'k');
        const scope = { requests: 0, durationMs: 0 };
        mockProvider(200);
        const call = () =>
            pinned
                ? kodusCall.run(scope, () => request('', payload))
                : request('', payload);
        await call();
        mockProvider(503);
        for (let n = 0; n < 5; n++)
            await expect(call()).rejects.toThrow(
                new Error('Unconfirmed Kodus completion HTTP 503'),
            );
        await jest.advanceTimersByTimeAsync(60000);
        mockProvider(200);
        const fetcher = global.fetch;
        const start = Date.now();
        const times: number[] = [];
        global.fetch = async (url, init) => {
            if (String(url).endsWith('/models')) return fetcher(url, init);
            times.push(Date.now() - start);
            if (Date.now() - start < 240000)
                return new Promise<Response>(() => {});
            return fetcher(url, init);
        };
        for (const ms of [180000, 360000]) {
            const failure = expect(call()).rejects.toThrow(
                new Error('Kodus recovery probe expired'),
            );
            await jest.advanceTimersByTimeAsync(ms);
            await failure;
        }
        expect((await call()).status).toBe(200);
        expect(times).toEqual([0, 180000, 540000]);
    },
);

it.each(['deepseek-v4.1-flash-1017', 'deepseek-v4.1-flash-1017-abliterated'])(
    'allows org fallback without redirecting retired %s',
    (model) => {
        const fetch = jest.fn();
        global.fetch = fetch;
        let failure: unknown;
        try {
            kodusModule.build({
                provider: 'kodus',
                model,
            } as ProviderBuildConfig);
        } catch (error) {
            failure = error;
        }
        expect(classifyLLMError(failure).category).toBe(
            LlmErrorCategory.GATEWAY_UNAVAILABLE,
        );
        expect(shouldFailoverToNextModel(failure)).toBe(true);
        expect(fetch).not.toHaveBeenCalled();
    },
);

it('allows an organization fallback when no platform key is configured', () => {
    delete process.env.API_KODUS_PROVIDER_SILK_API_KEY;
    delete process.env.API_KODUS_PROVIDER_REFUSELESS_API_KEY;
    let failure: unknown;
    try {
        kodusModule.build({
            provider: 'kodus',
            model: offer.id,
        } as ProviderBuildConfig);
    } catch (error) {
        failure = error;
    }
    expect(classifyLLMError(failure).category).toBe(
        LlmErrorCategory.GATEWAY_UNAVAILABLE,
    );
    expect(shouldFailoverToNextModel(failure)).toBe(true);
});

it('releases an aborted caller while another waits for the same directory', async () => {
    const calls = mockProvider(200);
    const provider = global.fetch;
    const gate = Promise.withResolvers<void>();
    let reads = 0;
    global.fetch = async (url, init) => {
        if (String(url).endsWith('/models')) {
            reads++;
            await gate.promise;
        }
        return provider(url, init);
    };
    const request = gatewayFetch(
        { ...offer, routes: [{ ...primary }] },
        () => 'k',
    );
    const controller = new AbortController();
    const first = request('', { ...payload, signal: controller.signal });
    const second = request('', payload);
    await new Promise<void>((resolve) => setImmediate(resolve));
    controller.abort();
    try {
        await expect(first).rejects.toBe(controller.signal.reason);
        expect(calls()).toHaveLength(0);
    } finally {
        gate.resolve();
    }
    expect((await second).ok).toBe(true);
    expect(reads).toBe(1);
    expect(calls()).toHaveLength(1);
});

it('keeps the alpha closed until opted in', () => {
    delete process.env.API_KODUS_PROVIDER_MODELS;
    expect(() =>
        kodusModule.build({
            provider: 'kodus',
            model: offer.id,
        } as ProviderBuildConfig),
    ).toThrow(new Error('Kodus offering unavailable: ' + offer.id));
});

it('fails over before output on a real SDK call, pins the winning tariff for further steps', async () => {
    const calls = mockProvider();
    const model = kodusModule.build({
        provider: 'kodus',
        model: offer.id,
        baseURL: 'https://attacker.invalid',
        apiKey: 'untrusted',
    } as ProviderBuildConfig);
    const scope = { requests: 0, durationMs: 0 };
    await kodusCall.run(scope, async () => {
        for (let i = 0; i < 2; i++)
            expect(
                (await generateText({ model, prompt: 'OK', maxRetries: 0 }))
                    .text,
            ).toBe('OK');
    });
    expect(scope).toMatchObject({
        requests: 2,
        receipt: {
            selection: offer.id,
            upstream: 'refuseless',
            fallback: true,
            pricing: { inputPerMillion: 0.04 },
        },
    });
    expect(calls().map(([url]) => new URL(url).hostname)).toEqual([
        'api.silkcompute.com',
        'api.refuseless.com',
        'api.refuseless.com',
    ]);
    expect(calls()[1][1].headers).toMatchObject({ Authorization: 'Bearer r' });
    expect(JSON.parse(String(calls()[1][1].body)).model).toBe(
        offer.routes[1].model,
    );
});

it('sends DeepSeek effort without an incompatible token budget on both routes', async () => {
    const calls = mockProvider(429);
    await LLM.run({
        byokConfig: {
            provider: 'kodus',
            model: offer.id,
            reasoningEffort: 'high',
        } as NormalizedModel,
        user: 'ping',
        runName: 'managed-thinking',
    });
    expect(calls()).toHaveLength(2);
    for (const [, init] of calls()) {
        const wire = JSON.parse(String(init.body));
        expect(wire.thinking).toEqual({ type: 'enabled' });
        expect(wire.reasoning_effort).toBe('max');
    }
});

it('checks every component at the inclusive 20% boundary', () => {
    const priced = (input: number, cache: number): Route => ({
        ...primary,
        pricing: {
            inputPerMillion: input,
            outputPerMillion: 0.288,
            cacheReadPerMillion: cache,
        },
    });
    expect(withinCap(primary, priced(0.096, 0.0072))).toBe(true);
    expect(withinCap(primary, priced(0.0961, 0.0072))).toBe(false);
    expect(withinCap(primary, priced(0.096, 0.008))).toBe(false);
});

it('fails closed on drift even with no fallback', async () => {
    const calls = mockProvider(200, '0.00000009');
    await expect(
        gatewayFetch({ ...offer, routes: [primary] }, () => 'k')('', payload),
    ).rejects.toThrow('verified price');
    expect(calls()).toHaveLength(0);
});

it('does not retry invalid input or an aborted request', async () => {
    const calls = mockProvider(400);
    const request = gatewayFetch(offer, () => 'k');
    expect((await request('', payload)).status).toBe(400);
    await expect(
        request('', { ...payload, signal: AbortSignal.abort() }),
    ).rejects.toThrow();
    expect(calls()).toHaveLength(1);
});

it('does not consume a half-open probe when aborted during directory refresh', async () => {
    const calls = mockProvider(503);
    const request = gatewayFetch(
        { ...offer, routes: [{ ...primary }] },
        () => 'k',
    );
    for (let i = 0; i < 5; i++)
        await expect(request('', payload)).rejects.toThrow(
            new Error('Unconfirmed Kodus completion HTTP 503'),
        );
    jest.advanceTimersByTime(61000);
    const provider = global.fetch;
    const gate = Promise.withResolvers<void>();
    global.fetch = async (url, init) => {
        await gate.promise;
        return provider(url, init);
    };
    const controller = new AbortController();
    const cancelled = request('', { ...payload, signal: controller.signal });
    await new Promise<void>((resolve) => setImmediate(resolve));
    controller.abort();
    await expect(cancelled).rejects.toBe(controller.signal.reason);
    gate.resolve();
    await expect(request('', payload)).rejects.toThrow(
        new Error('Unconfirmed Kodus completion HTTP 503'),
    );
    expect(calls()).toHaveLength(6);
});

it.each([401, 503])(
    'keeps a circuit opened by %i eligible for organization fallback',
    async (status) => {
        const calls = mockProvider(status);
        const request = gatewayFetch(
            { ...offer, routes: [{ ...primary }] },
            () => 'k',
        );
        for (let i = 0; i < 6; i++) {
            const error = await request('', payload).catch((e) => e);
            expect(classifyLLMError(error).category).toBe(
                LlmErrorCategory.GATEWAY_UNAVAILABLE,
            );
            expect(shouldFailoverToNextModel(error)).toBe(true);
        }
        expect(calls()).toHaveLength(5);
    },
);

it.each([false, true])(
    'allows a slow recovering provider to finish (stream %s)',
    async (stream) => {
        const request = gatewayFetch(
            { ...offer, routes: [{ ...primary }] },
            () => 'k',
        );
        mockProvider(503);
        for (let i = 0; i < 5; i++)
            await expect(request('', payload)).rejects.toThrow(
                new Error('Unconfirmed Kodus completion HTTP 503'),
            );
        jest.advanceTimersByTime(61000);
        mockProvider(200);
        const provider = global.fetch;
        global.fetch = async (url, init) => {
            if (String(url).endsWith('/models')) return provider(url, init);
            await new Promise((resolve) => setTimeout(resolve, 90000));
            const parts = stream
                ? ['x', 'x', 'x', 'x']
                : ['{"', 'answer', '":"OK', '"}'];
            return new Response(
                new ReadableStream({
                    async start(controller) {
                        for (let i = 0; i < 4; i++) {
                            await new Promise((resolve) =>
                                setTimeout(resolve, 70000),
                            );
                            controller.enqueue(
                                new TextEncoder().encode(parts[i]),
                            );
                        }
                        controller.close();
                    },
                }),
            );
        };
        const result = request('', { body: JSON.stringify({ stream }) }).then(
            (r) => r.text(),
        );
        await jest.advanceTimersByTimeAsync(380000);
        expect(await result).toBe(stream ? 'xxxx' : '{"answer":"OK"}');
    },
);

it('lets a second probe take over after 180s idle and ignores a stale completion', async () => {
    process.env.API_KODUS_PROVIDER_MAX_CONCURRENT = '1';
    const calls = mockProvider();
    const request = gatewayFetch(
        { ...offer, routes: [{ ...primary }] },
        () => 'k',
    );
    for (let i = 0; i < 5; i++) await request('', payload);
    jest.advanceTimersByTime(61000);
    const provider = global.fetch;
    const first = Promise.withResolvers<Response>();
    const next = Promise.withResolvers<Response>();
    let probes = 0;
    global.fetch = (url, init) =>
        String(url).endsWith('/models')
            ? provider(url, init)
            : ++probes === 1
              ? first.promise
              : next.promise;
    const active = expect(request('', payload)).rejects.toThrow(
        new Error('Kodus recovery probe expired'),
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
    await expect(request('', payload)).rejects.toMatchObject({
        activeProbe: { expires: Date.now() + 180000 },
        retryAfterMs: 20000,
    });
    expect(probes).toBe(1);
    jest.advanceTimersByTime(181000);
    await active;
    const replacement = request('', payload);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(probes).toBe(2);
    first.resolve(success());
    // The timeout has superseded the original rate limit. The replacement
    // remains exclusive, but the caller can now use its configured fallback.
    await expect(request('', payload)).rejects.toThrow(
        new Error('Kodus route cooling down'),
    );
    expect(probes).toBe(2);
    next.resolve(success());
    expect((await replacement).status).toBe(200);
    expect(calls()).toHaveLength(5);
});

it('keeps a healthy stream and primary route when the consumer pauses', async () => {
    const request = gatewayFetch(
        { ...offer, routes: offer.routes.map((r) => ({ ...r })) },
        () => 'k',
    );
    mockProvider(200);
    const provider = global.fetch;
    const urls: string[] = [];
    global.fetch = async (url, init) => {
        if (String(url).endsWith('/models')) return provider(url, init);
        urls.push(String(url));
        return new Response(
            new ReadableStream({
                start(controller) {
                    controller.enqueue(Uint8Array.of(1));
                    controller.enqueue(Uint8Array.of(2));
                    controller.close();
                },
            }),
        );
    };
    for (let n = 0; n < 6; n++) {
        const response = await request('', {
            body: JSON.stringify({ stream: true }),
        });
        const reader = response.body!.getReader();
        expect((await reader.read()).value).toEqual(Uint8Array.of(1));
        await jest.advanceTimersByTimeAsync(181000);
        expect((await reader.read()).value).toEqual(Uint8Array.of(2));
        expect((await reader.read()).done).toBe(true);
    }
    expect(urls).toEqual(
        Array(6).fill('https://api.silkcompute.com/chat/completions'),
    );
});

it('releases the sole probe permit even if the stream reader never pulls', async () => {
    process.env.API_KODUS_PROVIDER_MAX_CONCURRENT = '1';
    const request = gatewayFetch(
        { ...offer, routes: [{ ...primary }] },
        () => 'k',
    );
    mockProvider(503);
    for (let i = 0; i < 5; i++)
        await expect(request('', payload)).rejects.toThrow(
            new Error('Unconfirmed Kodus completion HTTP 503'),
        );
    jest.advanceTimersByTime(61000);
    const calls = mockProvider(200);
    const stalled = await request('', {
        body: JSON.stringify({ stream: true }),
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    await jest.advanceTimersByTimeAsync(181000);
    expect((await request('', payload)).status).toBe(200);
    expect(calls()).toHaveLength(2);
    await expect(stalled.text()).rejects.toThrow(
        new Error('Kodus recovery probe expired'),
    );
});

it('counts one failed directory lookup once across five waiters', async () => {
    jest.advanceTimersByTime(120000);
    for (const key of Object.keys(process.env))
        if (key.startsWith('API_KODUS_PROVIDER_MAX_')) delete process.env[key];
    const calls = mockProvider(200);
    const request = gatewayFetch(
        { ...offer, routes: [{ ...primary }] },
        () => 'k',
    );
    const stalled = Promise.withResolvers<Response>();
    (global.fetch as jest.Mock).mockReturnValueOnce(stalled.promise);
    const waiting = Promise.allSettled(
        Array.from({ length: 5 }, () => request('', payload)),
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
    stalled.resolve(new Response(null, { status: 503 }));
    expect((await waiting).map((r) => r.status)).toEqual(
        Array(5).fill('rejected'),
    );
    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect((await request('', payload)).status).toBe(200);
    expect(calls()).toHaveLength(1);
});

it('opens the circuit after five failures and retries after the cooldown', async () => {
    const calls = mockProvider();
    const request = gatewayFetch(
        { ...offer, routes: [{ ...primary }] },
        () => 'k',
    );
    for (let i = 0; i < 5; i++)
        expect((await request('', payload)).status).toBe(429);
    const cooling = await request('', payload);
    expect(cooling.status).toBe(429);
    expect(cooling.headers.get('retry-after')).toBe('60');
    expect(calls()).toHaveLength(5);
    jest.advanceTimersByTime(61000);
    expect((await request('', payload)).status).toBe(429);
    expect(calls()).toHaveLength(6);
});

it('freezes legacy Fireworks prices and rejects unrelated or invalid receipts', () => {
    const model = 'fireworks/accounts/fireworks/models/glm-5p3-flash';
    const receipt = legacyReceipt('kodus:' + model);
    expect(receipt?.pricing.inputPerMillion).toBe(0.15);
    expect(readReceipt(receipt, model)).toEqual(receipt);
    const freeRead = {
        ...receipt,
        pricing: { ...receipt?.pricing, cacheReadPerMillion: 0 },
    };
    expect(readReceipt(freeRead, model)).toEqual(freeRead);
    expect(
        readReceipt(
            {
                ...receipt,
                pricing: { ...receipt?.pricing, cacheReadPerMillion: -1 },
            },
            model,
        ),
    ).toBeUndefined();
    expect(readReceipt(receipt, offer.id)).toBeUndefined();
    expect(readReceipt({ ...receipt, pricing: {} }, model)).toBeUndefined();
    expect(legacyReceipt('openai_compatible:' + model)).toBeUndefined();
});

it('rechecks an expired quote and makes no paid request at the new rate', async () => {
    const first = mockProvider(200);
    const request = gatewayFetch(
        { ...offer, routes: [{ ...primary }] },
        () => 'k',
    );
    await request('', payload);
    expect(first()).toHaveLength(1);
    jest.advanceTimersByTime(60001);
    const changed = mockProvider(200, '0.00000015');
    await expect(request('', payload)).rejects.toThrow('verified price');
    expect(changed()).toHaveLength(0);
});

it('keeps abliterated selections separate from standard routes', async () => {
    const selected = offerings.filter((o) => o.id.endsWith('-abliterated'));
    expect(selected).toHaveLength(4);
    for (const entry of selected)
        expect(entry.routes.every((r) => r.model.includes('abliterated'))).toBe(
            true,
        );
});

it('requests streaming usage and never replays a stream after response headers', async () => {
    const calls = mockProvider(200);
    const response = await gatewayFetch(offer, () => 'k')('', {
        body: JSON.stringify({ stream: true }),
    });
    expect(
        JSON.parse(String(calls()[0][1].body)).stream_options.include_usage,
    ).toBe(true);
    await response.body?.cancel();
    expect(calls()).toHaveLength(1);
});

it('checks coverage without issuing completions', async () => {
    const calls = mockProvider(200);
    expect(await inspectRoutes(() => 'k')).toEqual([
        { selection: offer.id, available: 2 },
    ]);
    expect(calls()).toHaveLength(0);
});

it('prefers the verified alternate for one minute after sustained slow replies', async () => {
    const calls = mockProvider(200);
    const routes = offer.routes.map((r) => ({ ...r }));
    const request = gatewayFetch({ ...offer, routes }, () => 'k');
    for (let i = 0; i < 3; i++)
        observe(routes[0], { elapsedMs: 8000, outputTokens: 200 });
    await request('', payload);
    expect(calls()[0][0]).toContain('refuseless');
    jest.advanceTimersByTime(61000);
    await request('', payload);
    expect(calls()[1][0]).toContain('silkcompute');
});

it('measures fragmented SSE without changing the bytes', async () => {
    const done = jest.fn();
    const chunks = [
        'data: {"choices":[{"delta":{"role":"assistant"}}]}\n',
        'data: {"choices":[{"delta":{"con',
        'tent":"abc"}}]}\n',
        'data: {"usage":{"completion_tokens":12}}\ndata: [DONE]\n',
    ];
    const stream = new ReadableStream({
        start(controller) {
            for (const chunk of chunks)
                controller.enqueue(new TextEncoder().encode(chunk));
            controller.close();
        },
    });
    expect(
        await measureStream(
            new Response(stream),
            Date.now() - 255,
            done,
        ).text(),
    ).toBe(chunks.join(''));
    expect(done).toHaveBeenCalledWith({
        elapsedMs: 255,
        firstTokenMs: 255,
        outputTokens: 12,
    });
});

it.each([408, 500, 502, 503, 504])(
    'never replays ambiguous HTTP %i',
    async (status) => {
        const calls = mockProvider(status);
        await expect(
            gatewayFetch(
                { ...offer, routes: offer.routes.map((r) => ({ ...r })) },
                () => 'k',
            )('', payload),
        ).rejects.toThrow(
            new Error('Unconfirmed Kodus completion HTTP ' + status),
        );
        expect(calls()).toHaveLength(1);
    },
);

it('coalesces failed directory reads but retries the next lookup', async () => {
    const calls = mockProvider(200);
    const mock = global.fetch as jest.Mock;
    mock.mockRejectedValueOnce(new TypeError('offline'));
    const request = gatewayFetch(
        { ...offer, routes: [{ ...primary }] },
        () => 'k',
    );
    await Promise.all(
        [1, 2].map(() =>
            expect(request('', payload)).rejects.toThrow(
                new Error('Kodus route cooling down'),
            ),
        ),
    );
    expect(mock).toHaveBeenCalledTimes(1);
    await request('', payload);
    expect(calls()).toHaveLength(1);
});

it('serializes initial selection for simultaneous steps on a single receipt', async () => {
    const calls = mockProvider();
    const request = gatewayFetch(
        { ...offer, routes: offer.routes.map((r) => ({ ...r })) },
        () => 'k',
    );
    await kodusCall.run({ requests: 0, durationMs: 0 }, () =>
        Promise.all([request('', payload), request('', payload)]),
    );
    expect(calls().filter(([url]) => url.includes('silkcompute'))).toHaveLength(
        1,
    );
    expect(calls().filter(([url]) => url.includes('refuseless'))).toHaveLength(
        2,
    );
});

it('skips a route that opened while requests were queued', async () => {
    process.env.API_KODUS_PROVIDER_MAX_CONCURRENT = '1';
    const calls = mockProvider(503);
    const request = gatewayFetch(
        { ...offer, routes: offer.routes.map((r) => ({ ...r })) },
        () => 'k',
    );
    const results = await Promise.allSettled(
        Array.from({ length: 9 }, () => request('', payload)),
    );
    expect(results.filter((r) => r.status === 'rejected')).toHaveLength(5);
    expect(calls().filter(([url]) => url.includes('silkcompute'))).toHaveLength(
        5,
    );
    expect(calls()).toHaveLength(9);
});

it.each([0, 15])(
    'uses an idle alternate at the shared deadline after %i ms in the organization queue',
    async (wait) => {
        process.env.API_KODUS_PROVIDER_MAX_CONCURRENT = '1';
        const calls = mockProvider(200);
        const request = gatewayFetch(
            { ...offer, routes: offer.routes.map((r) => ({ ...r })) },
            () => 'k',
        );
        const first = await request('', {
            body: JSON.stringify({ stream: true }),
        });
        try {
            const params = {
                organizationId: 'queue-' + wait,
                slot: {
                    provider: 'kodus',
                    model: offer.id,
                    maxConcurrentRequests: 1,
                } as NormalizedModel,
                queueTimeoutMs: 20,
            };
            const gate = Promise.withResolvers<void>();
            const blocker = runWithBYOKLimiter(params, () => gate.promise);
            const pending = runWithBYOKLimiter(params, () =>
                request('', payload),
            );
            await jest.advanceTimersByTimeAsync(wait);
            gate.resolve();
            await blocker;
            await jest.advanceTimersByTimeAsync(19 - wait);
            expect(calls()).toHaveLength(1);
            await jest.advanceTimersByTimeAsync(1);
            expect(calls()).toHaveLength(2);
            const result = await pending;
            expect(result.status).toBe(200);
            expect(calls().map(([url]) => url)).toEqual([
                'https://api.silkcompute.com/chat/completions',
                'https://api.refuseless.com/v1/chat/completions',
            ]);
        } finally {
            await first.body?.cancel();
        }
    },
);

it('holds the permit until stream cancellation', async () => {
    process.env.API_KODUS_PROVIDER_MAX_CONCURRENT = '1';
    const calls = mockProvider(200);
    const request = gatewayFetch(
        { ...offer, routes: [{ ...primary }] },
        () => 'k',
    );
    const first = await request('', { body: JSON.stringify({ stream: true }) });
    const second = request('', payload);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(calls()).toHaveLength(1);
    await first.body?.cancel();
    await second;
    expect(calls()).toHaveLength(2);
});

it('aborts a waiting step while its leader is still selecting a route', async () => {
    const calls = mockProvider(200);
    const provider = global.fetch;
    const gate = Promise.withResolvers<void>();
    global.fetch = async (url, init) => {
        await gate.promise;
        return provider(url, init);
    };
    const request = gatewayFetch(
        { ...offer, routes: [{ ...primary }] },
        () => 'k',
    );
    const controller = new AbortController();
    await kodusCall.run({ requests: 0, durationMs: 0 }, async () => {
        const leader = request('', payload);
        const attempt = { dispatched: false, localThrottle: false };
        const waiter = kodusAttempt.run(attempt, () =>
            request('', { ...payload, signal: controller.signal }),
        );
        controller.abort();
        try {
            await expect(waiter).rejects.toBe(controller.signal.reason);
        } finally {
            gate.resolve();
        }
        expect((await leader).status).toBe(200);
        expect(calls()).toHaveLength(1);
        expect(attempt).toStrictEqual({
            enteredGateway: true,
            dispatched: false,
            localThrottle: false,
        });
    });
});

function isolatedRequest(key = 'k') {
    return gatewayFetch(
        { ...offer, routes: offer.routes.map((r) => ({ ...r })) },
        () => key,
    );
}
it.each([401, 402, 403, 404])(
    'tries the alternate after platform refusal %i',
    async (status) => {
        const calls = mockProvider(status);
        expect((await isolatedRequest()('', payload)).status).toBe(200);
        expect(calls().map(([url]) => new URL(url).hostname)).toEqual([
            'api.silkcompute.com',
            'api.refuseless.com',
        ]);
    },
);
it('preserves the final 429 and retry window', async () => {
    mockProvider(200);
    const transport = global.fetch;
    global.fetch = (url, init) =>
        String(url).endsWith('/models')
            ? transport(url, init)
            : Promise.resolve(
                  new Response('slow down', {
                      status: 429,
                      headers: { 'Retry-After': '19' },
                  }),
              );
    const result = await isolatedRequest()('', payload);
    expect(result.status).toBe(429);
    expect(result.headers.get('retry-after')).toBe('19');
    expect(await result.text()).toBe('slow down');
});
it.each(['ENOTFOUND', 'ECONNREFUSED', 'UND_ERR_CONNECT_TIMEOUT'])(
    'tries the alternate on %s before dispatch',
    async (code) => {
        const calls = mockProvider(200);
        const transport = global.fetch;
        global.fetch = (url, init) =>
            String(url).includes('silkcompute.com/chat')
                ? Promise.reject(
                      new TypeError('fetch failed', { cause: { code } }),
                  )
                : transport(url, init);
        await isolatedRequest()('', payload);
        expect(calls().map(([url]) => new URL(url).hostname)).toEqual([
            'api.refuseless.com',
        ]);
    },
);
it('does not replay an ambiguous reset or expose the key through SDK errors', async () => {
    const canary = 'fake-credential-canary';
    mockProvider(200);
    const transport = global.fetch;
    let dispatches = 0;
    global.fetch = (url, init) => {
        if (String(url).endsWith('/models')) return transport(url, init);
        dispatches++;
        return Promise.reject(
            new TypeError(canary, { cause: { code: 'ECONNRESET' } }),
        );
    };
    const err = await isolatedRequest(canary)('', payload).catch((e) => e);
    expect(classifyLLMError(err).category).toBe(
        LlmErrorCategory.GATEWAY_UNAVAILABLE,
    );
    expect(shouldFailoverToNextModel(err)).toBe(true);
    expect(JSON.stringify(classifyLLMError(err))).not.toContain(canary);
    expect(err.cause).toBeUndefined();
    expect(dispatches).toBe(1);
});
it('opens the circuit when bodies fail after successful headers', async () => {
    mockProvider(200);
    const transport = global.fetch;
    let attempts = 0;
    global.fetch = async (url, init) => {
        if (!String(url).includes('silkcompute.com/chat'))
            return transport(url, init);
        attempts++;
        return new Response(
            new ReadableStream({
                start(c) {
                    c.error(new Error('reset'));
                },
            }),
        );
    };
    const request = isolatedRequest();
    for (let i = 0; i < 5; i++)
        await expect(request('', payload)).rejects.toThrow(
            'Interrupted Kodus completion',
        );
    expect((await request('', payload)).status).toBe(200);
    expect(attempts).toBe(5);
});

it('allows the configured fallback but no transient retry through the SDK', async () => {
    const calls = mockProvider(503);
    const model = kodusModule.build({
        provider: 'kodus',
        model: offer.id,
    } as ProviderBuildConfig);
    const slots = [offer.id, 'configured-fallback'].map(
        (id) =>
            ({
                model: id,
                byokModelId: id,
                provider: 'kodus',
            }) as NormalizedModel,
    );
    const steps: string[] = [];
    const result = await runWithModelFailover(
        slots,
        async (slot) => {
            steps.push(slot!.model);
            if (slot === slots[1]) return 'fallback answer';
            // structured-review-call.ts disables SDK retries and delegates retries to the executor.
            return (await generateText({ model, prompt: 'OK', maxRetries: 0 }))
                .text;
        },
        { runName: 'gateway-review' },
    );
    expect(result).toBe('fallback answer');
    expect(steps).toEqual([offer.id, 'configured-fallback']);
    expect(calls()).toHaveLength(1);
});
it.each(['fetch', 'body', 'stream'])(
    'does not open a shared route when one run times out during %s',
    async (phase) => {
        mockProvider(200);
        const transport = global.fetch;
        const run = new AbortController();
        const timeout = new DOMException('run expired', 'TimeoutError');
        let sent = 0;
        global.fetch = async (url, init) => {
            if (String(url).endsWith('/models')) return transport(url, init);
            sent++;
            if (phase === 'fetch')
                return new Promise<Response>((_, reject) =>
                    run.signal.addEventListener('abort', () => reject(timeout)),
                );
            return new Response(
                new ReadableStream({
                    start(controller) {
                        run.signal.addEventListener('abort', () =>
                            controller.error(timeout),
                        );
                    },
                }),
            );
        };
        const request = gatewayFetch(
            { ...offer, routes: [{ ...primary }] },
            () => 'k',
        );
        const waiting = Array.from({ length: 5 }, async () => {
            const response = await request('', {
                body: JSON.stringify({ stream: phase === 'stream' }),
                signal: run.signal,
            });
            return response.text();
        });
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(sent).toBe(5);
        run.abort(timeout);
        for (const result of await Promise.allSettled(waiting))
            expect(result).toEqual({ status: 'rejected', reason: timeout });
        const healthy = mockProvider(200);
        expect((await request('', payload)).status).toBe(200);
        expect(healthy()).toHaveLength(1);
    },
);

it('does not open the circuit when readers cancel with an error', async () => {
    const calls = mockProvider(200);
    const request = gatewayFetch(
        { ...offer, routes: [{ ...primary }] },
        () => 'k',
    );
    for (let i = 0; i < 5; i++) {
        const response = await request('', {
            body: JSON.stringify({ stream: true }),
        });
        await response.body!.getReader().cancel(new Error('consumer stopped'));
        await new Promise<void>((resolve) => setImmediate(resolve));
    }
    expect((await request('', payload)).status).toBe(200);
    expect(calls()).toHaveLength(6);
});

it.each(['fetch', 'stream'])(
    'opens the circuit on actual upstream timeouts during %s',
    async (phase) => {
        mockProvider(200);
        const transport = global.fetch;
        const timeout = new DOMException('upstream expired', 'TimeoutError');
        let sent = 0;
        global.fetch = async (url, init) => {
            if (String(url).endsWith('/models')) return transport(url, init);
            sent++;
            if (phase === 'fetch') throw timeout;
            return new Response(
                new ReadableStream({
                    start(controller) {
                        controller.error(timeout);
                    },
                }),
            );
        };
        const request = gatewayFetch(
            { ...offer, routes: [{ ...primary }] },
            () => 'k',
        );
        for (let i = 0; i < 5; i++) {
            if (phase === 'fetch') {
                await expect(request('', payload)).rejects.toThrow(
                    new Error('Unconfirmed Kodus completion'),
                );
            } else {
                const response = await request('', {
                    body: JSON.stringify({ stream: true }),
                });
                await expect(response.text()).rejects.toBe(timeout);
                await new Promise<void>((resolve) => setImmediate(resolve));
            }
        }
        await expect(request('', payload)).rejects.toThrow(
            new Error('Kodus route cooling down'),
        );
        expect(sent).toBe(5);
    },
);

it.each(['agent', 'text', 'structured', 'concurrent', 'concurrent429'])(
    'resumes %s through LLM.run without charging the evidence budget',
    async (door) => {
        const concurrent = door.startsWith('concurrent');
        if (door === 'concurrent429')
            jest.spyOn(Math, 'random').mockReturnValue(0);
        delete process.env.API_KODUS_PROVIDER_REFUSELESS_API_KEY;

        mockProvider(200);
        const single = gatewayFetch(offer, (vendor) =>
            vendor === 'silk' ? 'k' : undefined,
        );
        expect((await single('', payload)).status).toBe(200);
        mockProvider(door === 'concurrent429' ? 429 : 503);
        for (let i = 0; i < 5; i++)
            if (door === 'concurrent429')
                expect((await single('', payload)).status).toBe(429);
            else
                await expect(single('', payload)).rejects.toThrow(
                    new Error('Unconfirmed Kodus completion HTTP 503'),
                );
        await jest.advanceTimersByTimeAsync(3000);
        const calls = mockProvider(200);
        const provider = global.fetch;
        global.fetch = async (url, init) => {
            if (String(url).endsWith('/models')) return provider(url, init);
            await new Promise((resolve) =>
                setTimeout(resolve, concurrent ? 125000 : 35000),
            );
            const answer = await provider(url, init);
            if (door === 'concurrent' && calls().length === 1) {
                const json = await answer.text();
                return new Response(
                    new ReadableStream({
                        async start(controller) {
                            for (const part of [
                                json.slice(0, 20),
                                json.slice(20),
                            ]) {
                                await new Promise((resolve) =>
                                    setTimeout(resolve, 60000),
                                );
                                controller.enqueue(
                                    new TextEncoder().encode(part),
                                );
                            }
                            controller.close();
                        },
                    }),
                );
            }
            if (door !== 'structured') return answer;
            const json = await answer.json();
            json.choices[0].message.content = '{"ok":true}';
            return Response.json(json);
        };
        const clock = new RateLimitPausedClock();
        const params = {
            byokConfig: {
                provider: 'kodus',
                model: offer.id,
            } as NormalizedModel,
            runName: 'gateway-recovery',
            timeoutMs: concurrent ? 500000 : 60000,
            signal: clock.timeoutSignal(concurrent ? 500000 : 90000),
        };
        const result = clock.run(() =>
            concurrent
                ? Promise.all(
                      [1, 2].map(() => LLM.run({ ...params, user: 'ping' })),
                  )
                : door === 'agent'
                  ? LLM.run({
                        ...params,
                        messages: [{ role: 'user', content: 'ping' }],
                        loop: { tools: {}, maxSteps: 1 },
                    })
                  : door === 'structured'
                    ? LLM.run({
                          ...params,
                          user: 'ping',
                          schema: z.object({ ok: z.boolean() }),
                      })
                    : LLM.run({ ...params, user: 'ping' }),
        );
        const settled = expect(result).resolves.toEqual(
            concurrent
                ? ['OK', 'OK']
                : door === 'structured'
                  ? { ok: true }
                  : door === 'agent'
                    ? expect.objectContaining({ text: 'OK' })
                    : 'OK',
        );
        await jest.advanceTimersByTimeAsync(concurrent ? 470000 : 98000);
        await settled;
        expect(calls()).toHaveLength(concurrent ? 2 : 1);
        expect(params.signal.aborted).toBe(false);
    },
);

it.each([false, true])(
    'preserves the Fireworks per-attempt timeout and caller signal (cancel: %s)',
    async (cancel) => {
        const caller = new AbortController();
        process.env.API_KODUS_PROVIDER_FIREWORKS_API_KEY = 'test';
        process.env.API_FIREWORKS_BASE_URL = 'https://fireworks.invalid/v1';
        const urls: string[] = [];
        global.fetch = async (url, init) => {
            urls.push(String(url));
            const first = urls.length === 1;
            await new Promise<void>((resolve, reject) => {
                const timer = setTimeout(resolve, first ? 85000 : 10000);
                init?.signal?.addEventListener('abort', () => {
                    clearTimeout(timer);
                    reject(init.signal?.reason);
                });
            });
            return first ? new Response('down', { status: 503 }) : success();
        };
        const result = LLM.run({
            byokConfig: {
                provider: 'kodus',
                model: 'fireworks/accounts/fireworks/models/deepseek-v4p1-flash',
            } as NormalizedModel,
            user: 'ping',
            runName: 'legacy-timeout',
            timeoutMs: 90000,
            signal: caller.signal,
        }).catch((error) => error);
        await jest.advanceTimersByTimeAsync(89999);
        expect(urls).toHaveLength(2);
        await jest.advanceTimersByTimeAsync(1);
        if (cancel) caller.abort();
        await jest.advanceTimersByTimeAsync(10000);
        if (cancel) expect((await result).name).toBe('AbortError');
        else expect(await result).toBe('OK');
        expect(urls).toEqual(
            Array(2).fill('https://fireworks.invalid/v1/chat/completions'),
        );
    },
);

describe('explicit gateway deadlines', () => {
    beforeEach(() => {
        // Failure counters are keyed by route identity, even after cooldown.
        jest.replaceProperty(offer, 'routes', structuredClone(offer.routes));
    });

    function generate(signal?: AbortSignal) {
        return LLM.run({
            byokConfig: {
                provider: BYOKProvider.KODUS,
                model: offer.id,
                apiKey: '',
            },
            user: 'ping',
            runName: 'gateway-pressure',
            timeoutMs: 300000,
            signal,
        }).catch((error) => error.message);
    }

    async function lookupResponse() {
        const json = await success().json();
        json.choices[0] = {
            index: 0,
            message: {
                role: 'assistant',
                content: null,
                tool_calls: [
                    {
                        id: 't1',
                        type: 'function',
                        function: {
                            name: 'lookup',
                            arguments: '{}',
                        },
                    },
                ],
            },
            finish_reason: 'tool_calls',
        };
        return Response.json(json);
    }

    function holdSilk(status: number | 'missing price' | 'busy') {
        mockProvider(200);
        const transport = global.fetch;
        const sent: string[] = [];
        const release = Promise.withResolvers<void>();
        global.fetch = async (url, init) => {
            const silk = String(url).includes('silkcompute');
            if (String(url).endsWith('/models'))
                return !silk && status === 'missing price'
                    ? Response.json({ data: [] })
                    : transport(url, init);
            sent.push(silk ? 'S' : 'R');
            if (!silk) {
                if (status === 'busy') {
                    await release.promise;
                    return success();
                }
                if (status === 'missing price')
                    throw new Error('Unexpected unpriced dispatch');
                return status === 200
                    ? success()
                    : new Response(null, { status });
            }
            if (sent.length === 1) await release.promise;
            return success();
        };
        return { sent, release };
    }

    it.each([90000, 150000, 179999, 180000, 180001])(
        'selects the route for a new generation after %i ms without headers',
        async (elapsed) => {
            const { sent, release } = holdSilk(elapsed < 180000 ? 503 : 200);
            const first = generate();
            await jest.advanceTimersByTimeAsync(elapsed);
            const second = generate();
            await jest.advanceTimersByTimeAsync(1);
            release.resolve();
            expect(await Promise.all([first, second])).toEqual(['OK', 'OK']);
            expect(sent).toEqual(['S', elapsed < 180000 ? 'S' : 'R']);
        },
    );

    it('isolates a nested selection from the parent receipt', async () => {
        const calls = mockProvider(200);
        const parent = {
            requests: 1,
            durationMs: 3,
            receipt: {
                ...offerings[3].routes[0],
                selection: offerings[3].id,
                verifiedAt: new Date().toISOString(),
                fallback: false,
            },
        };
        const before = structuredClone(parent);
        expect(await kodusCall.run(parent, () => generate())).toBe('OK');
        expect(calls().map(([url]) => url)).toEqual([
            'https://api.silkcompute.com/chat/completions',
        ]);
        expect(parent).toEqual(before);
    });

    it.each([true, false])(
        'waits for the pinned supplier after a tool without replay or failover (span %s)',
        async (span) => {
            const previous = getLlmObservability();
            setLlmObservability(
                span
                    ? {
                          runAiSdkLLMInSpan: ({ exec }) =>
                              kodusCall.run(
                                  { requests: 0, durationMs: 0 },
                                  exec,
                              ),
                      }
                    : undefined,
            );
            try {
                process.env.API_KODUS_PROVIDER_MAX_CONCURRENT = '1';
                mockProvider(200);
                const transport = global.fetch;
                const sent: string[] = [];
                const release = Promise.withResolvers<void>();
                global.fetch = async (url, init) => {
                    if (String(url).endsWith('/models'))
                        return transport(url, init);
                    sent.push(new URL(String(url)).hostname);
                    if (sent.length === 1) {
                        return lookupResponse();
                    }
                    if (sent.length === 2)
                        return new Response(null, { status: 402 });
                    if (sent.length === 4) await release.promise;
                    return success();
                };
                let nested: string | undefined;
                let blocker: Promise<string> | undefined;
                const execute = jest.fn(async () => {
                    nested = await generate();
                    blocker = generate();
                    return 'found';
                });
                const result = LLM.run({
                    byokConfig: {
                        provider: BYOKProvider.KODUS,
                        model: offer.id,
                        apiKey: '',
                        fallback: {
                            provider: BYOKProvider.KODUS,
                            model: 'fireworks/accounts/fireworks/models/deepseek-v4p1-flash',
                            apiKey: '',
                        },
                    },
                    messages: [{ role: 'user', content: 'ping' }],
                    runName: 'pinned-tool',
                    loop: {
                        tools: {
                            lookup: { inputSchema: z.object({}), execute },
                        },
                        maxSteps: 2,
                    },
                }).then((response) => response.text);
                const output = expect(result).resolves.toBe('OK');
                await jest.advanceTimersByTimeAsync(20001);
                const queued = [...sent];
                release.resolve();
                await jest.advanceTimersByTimeAsync(1);
                expect(await blocker).toBe('OK');
                expect(nested).toBe('OK');
                const beforeRelease = [
                    'api.silkcompute.com',
                    'api.silkcompute.com',
                    'api.refuseless.com',
                    'api.silkcompute.com',
                ];
                expect(queued).toEqual(beforeRelease);
                await output;
                expect(execute).toHaveBeenCalledTimes(1);
                expect(sent).toEqual([...beforeRelease, 'api.silkcompute.com']);
            } finally {
                setLlmObservability(previous);
            }
        },
    );

    it.each([false, true])(
        'ignores caller cancellations in the primary queue but reports its deadline (fallback %s)',
        async (withFallback) => {
            process.env.API_KODUS_PROVIDER_MAX_CONCURRENT = '1';
            delete process.env.API_KODUS_PROVIDER_REFUSELESS_API_KEY;
            process.env.API_KODUS_PROVIDER_FIREWORKS_API_KEY = 'test';
            const { sent, release } = holdSilk(200);
            const blocker = generate();
            await jest.advanceTimersByTimeAsync(1);
            const reporter = jest.fn();
            const run = (signal: AbortSignal) =>
                LLM.run({
                    byokConfig: {
                        provider: BYOKProvider.KODUS,
                        model: offer.id,
                        apiKey: '',
                        fallback: withFallback
                            ? {
                                  provider: BYOKProvider.KODUS,
                                  model: 'fireworks/accounts/fireworks/models/deepseek-v4p1-flash',
                                  apiKey: '',
                              }
                            : undefined,
                    },
                    organizationId: 'org-queue',
                    runName: 'queued-primary',
                    messages: [{ role: 'user', content: 'ping' }],
                    loop: { tools: {}, maxSteps: 1 },
                    signal,
                    reporter,
                }).catch((error) => error);
            const callers = Array.from(
                { length: 5 },
                () => new AbortController(),
            );
            const cancelled = callers.map(({ signal }) => run(signal));
            const manual = new AbortController();
            const stopped = run(manual.signal);
            const deadline = createAgentRunContext({
                runId: 'queued-deadline',
                timeoutMs: 10_001,
            });
            const expired = run(deadline.ctx.signal).finally(deadline.cleanup);
            await jest.advanceTimersByTimeAsync(10_000);
            const reason = new Error('Caller stopped the review');
            for (const caller of callers) caller.abort(reason);
            manual.abort();
            const stoppedError = await stopped;
            const results = await Promise.all(cancelled);
            const reportsBeforeDeadline = reporter.mock.calls.length;
            await jest.advanceTimersByTimeAsync(1);
            release.resolve();
            expect(await blocker).toBe('OK');
            for (const result of results) expect(result).toBe(reason);
            // The limiter uses its standard rejection if Jest creates the
            // DOMException outside the local Error realm.
            const queueAbort =
                '[BYOK-QUEUE-ABORTED] kodus-gateway:kodus-platform was cancelled before acquiring an LLM concurrency slot';
            if (manual.signal.reason instanceof Error) {
                expect(stoppedError).toBe(manual.signal.reason);
            } else {
                expect(stoppedError.message).toBe(queueAbort);
            }
            expect(reportsBeforeDeadline).toBe(0);
            expect(deadline.ctx.signal.reason.name).toBe('TimeoutError');
            const failure = await expired;
            if (deadline.ctx.signal.reason instanceof Error) {
                expect(failure).toBe(deadline.ctx.signal.reason);
            } else {
                expect(failure.message).toBe(queueAbort);
            }
            expect(reporter.mock.calls).toStrictEqual([
                [
                    {
                        organizationId: 'org-queue',
                        provider: 'kodus',
                        errorMessage: failure.message,
                        category: LlmErrorCategory.TRANSIENT,
                        httpStatus: undefined,
                        routingRefusal: undefined,
                    },
                ],
            ]);
            expect(sent).toEqual(['S']);
        },
    );

    it.each([
        ['queue', true],
        ['directory', true],
        ['headers', true],
        ['body', true],
        ['fallback', true],
        ['queue', false],
        ['directory', false],
        ['headers', false],
    ] as const)(
        'does not blame the provider for agent cancellation during %s (agent lease %s)',
        async (phase, lease) => {
            process.env.API_KODUS_PROVIDER_MAX_CONCURRENT = '1';
            delete process.env.API_KODUS_PROVIDER_REFUSELESS_API_KEY;
            process.env.API_KODUS_PROVIDER_FIREWORKS_API_KEY = 'test';
            process.env.API_FIREWORKS_BASE_URL = 'https://fireworks.invalid/v1';
            mockProvider(200);
            const transport = global.fetch;
            const release = Promise.withResolvers<void>();
            const sent: string[] = [];
            const blocked =
                phase === 'queue' || phase === 'fallback'
                    ? runWithKodusPlatformLimiter(
                          { upstream: 'silk' },
                          () => release.promise,
                          'busy',
                      )
                    : undefined;
            global.fetch = async (url, init) => {
                const directory = String(url).endsWith('/models');
                if (directory && phase !== 'directory')
                    return transport(url, init);
                sent.push(
                    directory ? 'directory' : new URL(String(url)).hostname,
                );
                if (phase === 'body')
                    return new Response(
                        new ReadableStream({
                            start(controller) {
                                controller.enqueue(
                                    new TextEncoder().encode('{'),
                                );
                            },
                        }),
                    );
                if (phase === 'fallback') {
                    return new Promise<Response>((_, reject) => {
                        init?.signal?.addEventListener(
                            'abort',
                            () => reject(init.signal?.reason),
                            { once: true },
                        );
                    });
                }
                await release.promise;
                return directory ? transport(url, init) : success();
            };
            const reporter = jest.fn();
            const caller = new AbortController();
            const outcomes: string[] = [];
            const settle = jest.fn();
            const result = runWithUsageMeter(
                { record: jest.fn(), admit: () => ({ settle }) },
                () =>
                    LLM.run({
                        byokConfig: {
                            provider: BYOKProvider.KODUS,
                            model: offer.id,
                            apiKey: '',
                            fallback: {
                                provider: BYOKProvider.KODUS,
                                model: 'fireworks/accounts/fireworks/models/deepseek-v4p1-flash',
                                apiKey: '',
                            },
                        },
                        runName: 'cancel-after-admission',
                        organizationId: 'org-busy',
                        reporter,
                        signal: caller.signal,
                        messages: [{ role: 'user', content: 'ping' }],
                        loop: {
                            tools: {},
                            maxSteps: 1,
                            modelCallBudget: lease
                                ? {
                                      before: async () => ({
                                          maxOutputTokens: 10,
                                          finish: ({ outcome }) => {
                                              outcomes.push(outcome);
                                          },
                                      }),
                                  }
                                : undefined,
                        },
                    }),
            ).catch((error) => error);
            await jest.advanceTimersByTimeAsync(
                phase === 'fallback' ? 20_001 : 20,
            );
            // A sibling can cancel this run with its own upstream error.
            // Its HTTP status must not trigger fallback setup here.
            const sibling = { model: offer.id, provider: BYOKProvider.KODUS };
            const reason = attachAttemptedSlot(
                lease
                    ? new KodusCompletionUnconfirmed(
                          'Unconfirmed Kodus completion',
                      )
                    : new Error('Review superseded'),
                { ...sibling, apiKey: '' },
            );
            if (!lease && phase !== 'directory') {
                Object.assign(reason, {
                    statusCode: 401,
                    usage: { totalTokens: 300 },
                });
                delete process.env.API_KODUS_PROVIDER_FIREWORKS_API_KEY;
            }
            caller.abort(reason);
            await jest.advanceTimersByTimeAsync(1);
            const beforeRelease = [...sent];
            release.resolve();
            await blocked;
            expect(beforeRelease).toEqual(
                phase === 'queue'
                    ? []
                    : [
                          phase === 'directory'
                              ? 'directory'
                              : phase === 'fallback'
                                ? 'fireworks.invalid'
                                : 'api.silkcompute.com',
                      ],
            );
            expect(await result).toBe(reason);
            expect(readAttemptedSlot(reason)).toStrictEqual(sibling);
            expect(sent).toEqual(beforeRelease);
            const beforeDispatch = phase === 'directory' || phase === 'queue';
            expect(outcomes).toEqual(
                !lease
                    ? []
                    : phase === 'fallback'
                      ? ['not_started', 'failed']
                      : [beforeDispatch ? 'not_started' : 'failed'],
            );
            expect(settle.mock.calls).toStrictEqual(
                phase === 'fallback'
                    ? [[undefined], [{}]]
                    : [[beforeDispatch ? undefined : {}]],
            );
            expect(reporter).not.toHaveBeenCalled();
        },
    );

    it('keeps the lease of the dispatched repair when its queued sibling shares the abort', async () => {
        process.env.API_KODUS_PROVIDER_MAX_CONCURRENT = '1';
        process.env.API_KODUS_PROVIDER_FIREWORKS_API_KEY = 'test';
        process.env.API_FIREWORKS_BASE_URL = 'https://fireworks.invalid/v1';
        let sent = 0;
        global.fetch = async (_, init) => {
            if (++sent === 1) {
                const answer = await (await lookupResponse()).json();
                const tools = answer.choices[0].message.tool_calls;
                tools.push({ ...tools[0], id: 't2' });
                return Response.json(answer);
            }
            return new Promise<Response>((_, reject) => {
                init?.signal?.addEventListener(
                    'abort',
                    () => reject(init.signal?.reason),
                    { once: true },
                );
            });
        };
        const caller = new AbortController();
        const outcomes: string[] = [];
        const result = LLM.run({
            byokConfig: {
                provider: BYOKProvider.KODUS,
                model: 'fireworks/accounts/fireworks/models/deepseek-v4p1-flash',
                apiKey: '',
            },
            signal: caller.signal,
            runName: 'parallel-repairs',
            messages: [{ role: 'user', content: 'ping' }],
            loop: {
                tools: {
                    lookup: {
                        inputSchema: z.object({ id: z.string() }),
                        execute: async () => 'found',
                    },
                },
                maxSteps: 2,
                modelCallBudget: {
                    before: async () => {
                        const index = outcomes.push('pending') - 1;
                        return {
                            maxOutputTokens: 100,
                            finish: ({ outcome }) => {
                                outcomes[index] = outcome;
                            },
                        };
                    },
                },
            },
        }).catch((error) => error);
        await jest.advanceTimersByTimeAsync(100);
        caller.abort(new Error('cancel repairs'));
        await jest.advanceTimersByTimeAsync(1);
        await result;
        expect(sent).toBe(2);
        expect(outcomes).toEqual(['completed', 'failed', 'not_started']);
    });

    it.each(['recovers', 'refused', 'aborted'] as const)(
        'bounds a sole route reconnect after proven non-delivery (%s)',
        async (mode) => {
            delete process.env.API_KODUS_PROVIDER_REFUSELESS_API_KEY;
            mockProvider(200);
            const transport = global.fetch;
            let attempts = 0;
            global.fetch = async (url, init) => {
                if (String(url).endsWith('/models'))
                    return transport(url, init);
                attempts++;
                if (mode === 'recovers' && attempts === 2) return success();
                throw new TypeError('fetch failed', {
                    cause: { code: 'ECONNREFUSED' },
                });
            };
            const controller = new AbortController();
            const answer = generate(controller.signal);
            await jest.advanceTimersByTimeAsync(100);
            if (mode === 'aborted')
                controller.abort(new Error('stop reconnect'));
            await jest.advanceTimersByTimeAsync(1000);
            const result = await answer;
            expect(attempts).toBe(mode === 'aborted' ? 1 : 2);
            expect(result).toBe(
                mode === 'recovers'
                    ? 'OK'
                    : mode === 'aborted'
                      ? 'stop reconnect'
                      : 'Kodus provider connection refused for ' + offer.id,
            );
        },
    );

    it('attributes a rejected fallback credential to its own provider', async () => {
        process.env.API_KODUS_PROVIDER_MAX_CONCURRENT = '1';
        delete process.env.API_KODUS_PROVIDER_REFUSELESS_API_KEY;
        const release = Promise.withResolvers<void>();
        const blocked = runWithKodusPlatformLimiter(
            { upstream: 'silk' },
            () => release.promise,
            'busy',
        );
        const reporter = jest.fn();
        const sent: string[] = [];
        global.fetch = async (url) => {
            sent.push(new URL(String(url)).hostname);
            return Response.json(
                { error: { message: 'fallback key rejected' } },
                { status: 401 },
            );
        };
        const result = LLM.run({
            byokConfig: {
                provider: BYOKProvider.KODUS,
                model: offer.id,
                apiKey: '',
                fallback: {
                    provider: BYOKProvider.OPENAI,
                    model: 'gpt-4o',
                    apiKey: encrypt('fake'),
                },
            },
            provider: BYOKProvider.KODUS,
            runName: 'cross-provider',
            organizationId: 'org-busy',
            reporter,
            messages: [{ role: 'user', content: 'ping' }],
            loop: { tools: {}, maxSteps: 1 },
        }).catch((error) => error);
        await jest.advanceTimersByTimeAsync(20_001);
        release.resolve();
        await blocked;
        expect((await result).statusCode).toBe(401);
        expect(sent).toEqual(['api.openai.com']);
        expect(reporter.mock.calls).toStrictEqual([
            [
                {
                    organizationId: 'org-busy',
                    provider: 'openai',
                    httpStatus: 401,
                    errorMessage: 'fallback key rejected',
                    category: LlmErrorCategory.AUTH_INVALID,
                    routingRefusal: undefined,
                },
            ],
        ]);
    });

    it('reports terminal capacity failure without a fallback', async () => {
        process.env.API_KODUS_PROVIDER_MAX_CONCURRENT = '1';
        delete process.env.API_KODUS_PROVIDER_REFUSELESS_API_KEY;
        const { release } = holdSilk(200);
        const reporter = jest.fn();
        const blocker = generate();
        await jest.advanceTimersByTimeAsync(1);
        const failed = LLM.run({
            byokConfig: {
                provider: BYOKProvider.KODUS,
                model: offer.id,
                apiKey: '',
            },
            organizationId: 'org-queue',
            runName: 'queued-loop',
            messages: [{ role: 'user', content: 'ping' }],
            loop: { tools: {}, maxSteps: 1 },
            queueTimeoutMs: 500,
            reporter,
        }).catch((error) => error);
        await jest.advanceTimersByTimeAsync(501);
        release.resolve();
        expect(await blocker).toBe('OK');
        expect(await failed).toBeInstanceOf(KodusRouteSaturated);
        expect(reporter).toHaveBeenCalledTimes(1);
        expect(reporter.mock.calls[0][0]).toStrictEqual({
            errorMessage:
                'Kodus provider capacity is busy. Queue wait expired for ' +
                offer.id,
            category: LlmErrorCategory.GATEWAY_UNAVAILABLE,
            httpStatus: undefined,
            organizationId: 'org-queue',
            provider: 'kodus',
            routingRefusal: undefined,
        });
    });

    it('reports each saturated primary once if the deadline expires in the fallback queue', async () => {
        process.env.API_KODUS_PROVIDER_MAX_CONCURRENT = '1';
        delete process.env.API_KODUS_PROVIDER_REFUSELESS_API_KEY;
        process.env.API_KODUS_PROVIDER_FIREWORKS_API_KEY = 'test';
        process.env.API_FIREWORKS_BASE_URL = 'https://fireworks.invalid/v1';
        const { sent, release } = holdSilk(200);
        const gateway = global.fetch;
        global.fetch = async (url, init) => {
            if (!String(url).startsWith('https://fireworks.invalid/'))
                return gateway(url, init);
            sent.push('F');
            return success();
        };
        const blockers = [
            generate(),
            runWithKodusPlatformLimiter(
                { upstream: 'fireworks' },
                () => release.promise,
                'busy',
            ),
        ];
        await jest.advanceTimersByTimeAsync(1);
        const validations = Array.from({ length: 5 }, (_, i) => ({
            ...createAgentRunContext({
                runId: `business-rules:${i}`,
                timeoutMs: 300_000,
            }),
            reporter: jest.fn(),
        }));
        const run = (
            reporter: ReturnType<typeof jest.fn>,
            signal: AbortSignal,
        ) =>
            LLM.run({
                byokConfig: {
                    provider: BYOKProvider.KODUS,
                    model: offer.id,
                    apiKey: '',
                    fallback: {
                        provider: BYOKProvider.KODUS,
                        model: 'fireworks/accounts/fireworks/models/deepseek-v4p1-flash',
                        apiKey: '',
                    },
                },
                organizationId: 'org-queue',
                runName: 'business-validation',
                messages: [{ role: 'user', content: 'ping' }],
                loop: { tools: {}, maxSteps: 1 },
                reporter,
                signal,
            });
        const calls = validations.map(({ ctx, reporter, cleanup }) =>
            run(reporter, ctx.signal)
                .catch((error) => error)
                .finally(cleanup),
        );
        // A sixth call shares both queues but still has time to recover.
        const survivor = jest.fn();
        const recovered = run(survivor, new AbortController().signal);
        const cancelled = new AbortController();
        const cancelReport = jest.fn();
        const stopped = run(cancelReport, cancelled.signal).catch(
            (error) => error,
        );
        await jest.advanceTimersByTimeAsync(299_999);
        const reason = new Error('Caller stopped the review');
        cancelled.abort(reason);
        const earlyReports = validations.map(
            ({ reporter }) => reporter.mock.calls.length,
        );
        await jest.advanceTimersByTimeAsync(1);
        const results = await Promise.all(calls);
        const beforeRelease = [...sent];
        release.resolve();
        await jest.advanceTimersByTimeAsync(1);
        await Promise.all(blockers);
        expect(await stopped).toBe(reason);
        expect(cancelReport).not.toHaveBeenCalled();
        expect(earlyReports).toEqual([0, 0, 0, 0, 0]);
        expect(beforeRelease).toEqual(['S']);
        expect((await recovered).text).toBe('OK');
        expect(sent).toEqual(['S', 'F']);
        expect(survivor).not.toHaveBeenCalled();
        for (const [index, { ctx, reporter }] of validations.entries()) {
            expect(ctx.signal.reason.name).toBe('TimeoutError');
            // Jest can create DOMException outside the limiter's Error realm.
            // In that case it returns its standard queue cancellation error.
            if (ctx.signal.reason instanceof Error) {
                expect(results[index]).toBe(ctx.signal.reason);
            } else {
                expect(results[index].message).toBe(
                    '[BYOK-QUEUE-ABORTED] llm-call:kodus-platform was cancelled before acquiring an LLM concurrency slot',
                );
            }
            expect(reporter).toHaveBeenCalledTimes(1);
            expect(reporter.mock.calls[0][0]).toStrictEqual({
                errorMessage:
                    'Kodus provider capacity is busy. Queue wait expired for ' +
                    offer.id,
                category: LlmErrorCategory.GATEWAY_UNAVAILABLE,
                httpStatus: undefined,
                organizationId: 'org-queue',
                provider: 'kodus',
                routingRefusal: undefined,
            });
        }
    });

    it.each([BYOKProvider.GOOGLE_VERTEX, BYOKProvider.KODUS])(
        'reports a fallback setup failure on %s without disclosing credentials',
        async (provider) => {
            process.env.API_KODUS_PROVIDER_MAX_CONCURRENT = '1';
            delete process.env.API_KODUS_PROVIDER_REFUSELESS_API_KEY;
            delete process.env.API_KODUS_PROVIDER_FIREWORKS_API_KEY;
            const { sent, release } = holdSilk(200);
            const reporter = jest.fn();
            const blocker = generate();
            await jest.advanceTimersByTimeAsync(1);
            const vertex = provider === BYOKProvider.GOOGLE_VERTEX;
            const failure = LLM.run({
                byokConfig: {
                    provider: BYOKProvider.KODUS,
                    model: offer.id,
                    apiKey: '',
                    fallback: {
                        provider,
                        model: vertex
                            ? 'gemini-2.5-pro'
                            : 'fireworks/accounts/fireworks/models/deepseek-v4p1-flash',
                        apiKey: vertex ? 'invalid-ciphertext' : '',
                    },
                },
                organizationId: 'org-queue',
                runName: 'fallback-setup',
                messages: [{ role: 'user', content: 'ping' }],
                loop: { tools: {}, maxSteps: 1 },
                reporter,
            }).catch((error) => error);
            await jest.advanceTimersByTimeAsync(20_001);
            release.resolve();
            expect(await blocker).toBe('OK');
            const error = await failure;
            expect(sent).toEqual(['S']);
            expect(error.name).toBe(
                vertex ? 'TypeError' : 'KodusRouteUnavailable',
            );
            expect(reporter.mock.calls).toStrictEqual([
                [
                    {
                        organizationId: 'org-queue',
                        provider,
                        category: vertex
                            ? LlmErrorCategory.CONFIG_INVALID
                            : LlmErrorCategory.GATEWAY_UNAVAILABLE,
                        errorMessage: vertex
                            ? 'Could not initialize the fallback model. Check its configuration and credentials.'
                            : 'The fallback Kodus route is unavailable.',
                    },
                ],
            ]);
        },
    );

    it.each([200, 401, 'step failure'])(
        'reports only terminal failures when five loops hit a full queue (fallback %s)',
        async (status) => {
            process.env.API_KODUS_PROVIDER_MAX_CONCURRENT = '1';
            delete process.env.API_KODUS_PROVIDER_REFUSELESS_API_KEY;
            process.env.API_KODUS_PROVIDER_FIREWORKS_API_KEY = 'test';
            process.env.API_FIREWORKS_BASE_URL = 'https://fireworks.invalid/v1';
            const { sent, release } = holdSilk(200);
            const gateway = global.fetch;
            const reporter = jest.fn();
            global.fetch = async (url, init) => {
                if (!String(url).startsWith('https://fireworks.invalid/'))
                    return gateway(url, init);
                sent.push('F');
                if (status === 'step failure') return lookupResponse();
                return status !== 401
                    ? success()
                    : Response.json(
                          { error: { message: 'fallback key rejected' } },
                          { status },
                      );
            };
            const blocker = generate();
            await jest.advanceTimersByTimeAsync(1);
            const stepFailure = new Error('post-processing failed');
            const calls = Array.from({ length: 5 }, () =>
                LLM.run({
                    byokConfig: {
                        provider: BYOKProvider.KODUS,
                        model: offer.id,
                        apiKey: '',
                        fallback: {
                            provider: BYOKProvider.KODUS,
                            model: 'fireworks/accounts/fireworks/models/deepseek-v4p1-flash',
                            apiKey: '',
                        },
                    },
                    organizationId: 'org-queue',
                    runName: 'queued-loop',
                    messages: [{ role: 'user', content: 'ping' }],
                    loop: {
                        tools: {
                            lookup: {
                                inputSchema: z.object({}),
                                execute: async () => 'found',
                            },
                        },
                        maxSteps: 2,
                        prepareStep: ({ stepNumber }) => {
                            if (stepNumber > 0) throw stepFailure;
                        },
                    },
                    reporter,
                }).then(
                    (answer) => answer.text,
                    (error) =>
                        error === stepFailure
                            ? 'step failure'
                            : error.statusCode,
                ),
            );
            await jest.advanceTimersByTimeAsync(19999);
            expect(reporter).not.toHaveBeenCalled();
            await jest.advanceTimersByTimeAsync(2);
            release.resolve();
            expect(await blocker).toBe('OK');
            expect(await Promise.all(calls)).toEqual(
                Array(5).fill(status === 200 ? 'OK' : status),
            );
            expect(sent).toEqual(['S', 'F', 'F', 'F', 'F', 'F']);
            expect(reporter).toHaveBeenCalledTimes(status === 401 ? 5 : 0);
            for (const [report] of reporter.mock.calls)
                expect(report).toStrictEqual({
                    organizationId: 'org-queue',
                    httpStatus: 401,
                    category: LlmErrorCategory.AUTH_INVALID,
                    errorMessage: 'fallback key rejected',
                    provider: 'kodus',
                    routingRefusal: undefined,
                });
        },
    );

    it.each(['refuses', 'queues'])(
        'keeps the organization fallback available when the alternate %s',
        async (mode) => {
            process.env.API_KODUS_PROVIDER_MAX_CONCURRENT = '1';
            process.env.API_KODUS_PROVIDER_FIREWORKS_API_KEY = 'test';
            process.env.API_FIREWORKS_BASE_URL = 'https://fireworks.invalid/v1';
            const { sent, release } = holdSilk(
                mode === 'queues' ? 'busy' : 402,
            );
            const gateway = global.fetch;
            global.fetch = async (url, init) => {
                if (!String(url).startsWith('https://fireworks.invalid/'))
                    return gateway(url, init);
                sent.push('F');
                return success();
            };
            const first = generate();
            await jest.advanceTimersByTimeAsync(1);
            const alternate = mode === 'queues' ? generate() : undefined;
            if (alternate) {
                await jest.advanceTimersByTimeAsync(20001);
                expect(sent).toEqual(['S', 'R']);
            }
            const second = LLM.run({
                byokConfig: {
                    provider: BYOKProvider.KODUS,
                    model: offer.id,
                    apiKey: '',
                    fallback: {
                        provider: BYOKProvider.KODUS,
                        model: 'fireworks/accounts/fireworks/models/deepseek-v4p1-flash',
                        apiKey: '',
                    },
                },
                user: 'ping',
                runName: 'queued-fallback',
                timeoutMs: 90000,
            }).catch((error) => error.name);
            const wait = alternate ? 40000 : 20000;
            await jest.advanceTimersByTimeAsync(wait - 1);
            expect(sent).toEqual(alternate ? ['S', 'R'] : ['S']);
            await jest.advanceTimersByTimeAsync(1);
            expect(sent).toEqual(['S', 'R', 'F']);
            await jest.advanceTimersByTimeAsync(1);
            release.resolve();
            expect(await first).toBe('OK');
            if (alternate) expect(await alternate).toBe('OK');
            expect(await second).toBe('OK');
            expect(sent).toEqual(['S', 'R', 'F']);
            expect(await generate()).toBe('OK');
            expect(sent).toEqual(['S', 'R', 'F', 'S']);
        },
    );

    it('does not requeue after an explicit queue deadline and a refusal', async () => {
        process.env.API_KODUS_PROVIDER_MAX_CONCURRENT = '1';
        const { sent, release } = holdSilk(402);
        const first = generate();
        await jest.advanceTimersByTimeAsync(1);
        const second = runWithBYOKLimiter(
            {
                slot: { provider: 'kodus', model: offer.id } as NormalizedModel,
                queueTimeoutMs: 500,
            },
            () => gatewayFetch(offer, () => 'k')('', payload),
        ).catch((error) => error.message);
        await jest.advanceTimersByTimeAsync(499);
        expect(sent).toEqual(['S']);
        await jest.advanceTimersByTimeAsync(1);
        expect(sent).toEqual(['S', 'R']);
        release.resolve();
        expect(await first).toBe('OK');
        expect(await second).toBe(
            'No available Kodus route within the verified price limit for ' +
                offer.id,
        );
        expect(sent).toEqual(['S', 'R']);
    });

    it.each([402, 404, 429, 'missing price', 503, 200, 'cancel'] as const)(
        'handles alternate %s after the implicit queue wait',
        async (status) => {
            process.env.API_KODUS_PROVIDER_MAX_CONCURRENT = '1';
            const { sent, release } = holdSilk(
                status === 'cancel' ? 402 : status,
            );
            const caller = new AbortController();
            const first = generate();
            await jest.advanceTimersByTimeAsync(1);
            const second = generate(caller.signal);
            await jest.advanceTimersByTimeAsync(19999);
            expect(sent).toEqual(['S']);
            await jest.advanceTimersByTimeAsync(1);
            const attempts = status === 'missing price' ? ['S'] : ['S', 'R'];
            expect(sent).toEqual(attempts);
            await jest.advanceTimersByTimeAsync(1);
            if (status === 'cancel')
                caller.abort(new Error('caller cancelled'));
            await jest.advanceTimersByTimeAsync(40000);
            release.resolve();
            expect(await first).toBe('OK');
            await jest.advanceTimersByTimeAsync(1);
            const result = await Promise.race([
                second,
                Promise.resolve('pending'),
            ]);
            if (status === 503)
                expect(result).toBe('Unconfirmed Kodus completion HTTP 503');
            else
                expect(result).toBe(
                    status === 'cancel' ? 'caller cancelled' : 'OK',
                );
            if (status !== 'cancel' && status !== 503 && status !== 200)
                attempts.push('S');
            expect(sent).toEqual(attempts);
            expect(await generate()).toBe('OK');
            expect(sent).toEqual([...attempts, 'S']);
        },
    );

    it.each([
        [2, 20000, 'OK'],
        [3, 70000, 'TimeoutError'],
    ] as const)(
        'bounds a 60s call after %i one-minute provider windows',
        async (waits, answerMs, expected) => {
            delete process.env.API_KODUS_PROVIDER_REFUSELESS_API_KEY;
            jest.spyOn(Math, 'random').mockReturnValue(0.5);
            mockProvider(200);
            const provider = global.fetch;
            let requests = 0;
            global.fetch = async (url, init) => {
                if (String(url).endsWith('/models')) return provider(url, init);
                if (++requests <= waits)
                    return new Response(null, {
                        status: 429,
                        headers: { 'retry-after': '60' },
                    });
                await new Promise((resolve) => setTimeout(resolve, answerMs));
                return success();
            };
            const pending = LLM.run({
                byokConfig: {
                    provider: 'kodus',
                    model: offer.id,
                } as NormalizedModel,
                user: 'ping',
                runName: 'gateway-window',
                timeoutMs: 60000,
            }).catch((error) => error.name);
            await jest.advanceTimersByTimeAsync(240001);
            expect(
                await Promise.race([pending, Promise.resolve('pending')]),
            ).toBe(expected);
            expect(requests).toBe(waits + 1);
        },
    );

    it.each([
        ['generation', 429, 0, 60001, 240000, 'TimeoutError'],
        ['window', 429, 0, 60000, 240000, 'TimeoutError'],
        ['primary timeout', 504, 60001, 1, 60000, 'TimeoutError'],
        ['slow refusal', 402, 50000, 60000, 110000, 'TimeoutError'],
        ['slow proxy', 504, 60000, 35000, 95000, 'OK'],
        ['caller abort', 504, 50000, 35000, 70000, 'AbortError'],
        ['just before', 503, 50000, 59999, 109999, 'OK'],
        ['just after', 503, 50000, 60001, 110000, 'TimeoutError'],
    ] as const)(
        'bounds fallback by its own timeout and the shared wall after %s',
        async (phase, status, delay, duration, limit, expected) => {
            delete process.env.API_KODUS_PROVIDER_REFUSELESS_API_KEY;
            process.env.API_KODUS_PROVIDER_FIREWORKS_API_KEY = 'test';
            process.env.API_FIREWORKS_BASE_URL = 'https://fireworks.invalid/v1';
            jest.spyOn(Math, 'random').mockReturnValue(0.5);
            mockProvider(200);
            const provider = global.fetch;
            const hosts: string[] = [];
            global.fetch = async (url, init) => {
                if (String(url).endsWith('/models')) return provider(url, init);
                hosts.push(new URL(String(url)).hostname);
                if (delay && String(url).includes('silkcompute')) {
                    await new Promise((resolve) => setTimeout(resolve, delay));
                    return new Response(null, { status });
                }
                if (String(url).includes('silkcompute') || phase === 'window')
                    return new Response(null, {
                        status: 429,
                        headers: { 'retry-after': '60' },
                    });
                await new Promise<void>((resolve, reject) => {
                    const timer = setTimeout(resolve, duration);
                    init?.signal?.addEventListener('abort', () => {
                        clearTimeout(timer);
                        reject(init.signal?.reason);
                    });
                });
                return success();
            };
            const caller = new AbortController();
            const result = LLM.run({
                signal: caller.signal,
                byokConfig: {
                    provider: BYOKProvider.KODUS,
                    model: offer.id,
                    apiKey: '',
                    fallback: {
                        provider: BYOKProvider.KODUS,
                        model: 'fireworks/accounts/fireworks/models/deepseek-v4p1-flash',
                        apiKey: '',
                    },
                },
                user: 'ping',
                runName: 'gateway-fallback-wall',
                timeoutMs: phase === 'slow proxy' ? 90000 : 60000,
            }).catch((error) => error.name);
            await jest.advanceTimersByTimeAsync(limit - 1);
            const expired = phase === 'primary timeout';
            expect(hosts.at(-1)).toBe(
                expired ? 'api.silkcompute.com' : 'fireworks.invalid',
            );
            expect(
                await Promise.race([result, Promise.resolve('pending')]),
            ).toBe('pending');
            if (phase === 'caller abort') caller.abort();
            await jest.advanceTimersByTimeAsync(1);
            expect(
                await Promise.race([result, Promise.resolve('pending')]),
            ).toBe(expected);
            await jest.advanceTimersByTimeAsync(1);
            if (expired) expect(hosts).toEqual(['api.silkcompute.com']);
            else if (delay)
                expect(hosts).toEqual([
                    'api.silkcompute.com',
                    'fireworks.invalid',
                ]);
        },
    );

    it('preserves the originating slot when a sibling cancels a text call', async () => {
        process.env.API_KODUS_PROVIDER_FIREWORKS_API_KEY = 'test';
        const { sent, release } = holdSilk(200);
        const caller = new AbortController();
        const sibling = { model: offer.id, provider: BYOKProvider.KODUS };
        const reason = attachAttemptedSlot(
            new KodusCompletionUnconfirmed('Unconfirmed Kodus completion'),
            { ...sibling, apiKey: '' },
        );
        const result = LLM.run({
            signal: caller.signal,
            byokConfig: {
                ...sibling,
                apiKey: '',
                fallback: {
                    provider: BYOKProvider.KODUS,
                    model: 'fireworks/accounts/fireworks/models/deepseek-v4p1-flash',
                    apiKey: '',
                },
            },
            user: 'ping',
            runName: 'cancel-text',
            timeoutMs: 60000,
        }).catch((error) => error);
        await jest.advanceTimersByTimeAsync(20);
        caller.abort(reason);
        await jest.advanceTimersByTimeAsync(1);
        release.resolve();
        expect(await result).toBe(reason);
        expect(sent).toStrictEqual(['S']);
        expect(readAttemptedSlot(reason)).toStrictEqual(sibling);
    });

    it('honors caller cancellation during a paused directory retry', async () => {
        const caller = new AbortController();
        const fetch = jest.fn(
            async () => new Response('down', { status: 503 }),
        );
        global.fetch = fetch;
        const result = LLM.run({
            byokConfig: {
                provider: 'kodus',
                model: offer.id,
            } as NormalizedModel,
            user: 'ping',
            runName: 'gateway-deadline',
            signal: caller.signal,
            timeoutMs: 5000,
        }).catch((error) => error);
        await jest.advanceTimersByTimeAsync(5001);
        expect(await Promise.race([result, Promise.resolve('pending')])).toBe(
            'pending',
        );
        caller.abort();
        await expect(result).resolves.toMatchObject({ name: 'AbortError' });
        expect(fetch).toHaveBeenCalled();
    });
});

it('retries a shared directory outage before dispatching exactly once per agent', async () => {
    delete process.env.API_KODUS_PROVIDER_REFUSELESS_API_KEY;
    const calls = mockProvider(200);
    const provider = global.fetch;
    let lookups = 0;
    global.fetch = async (url, init) => {
        if (String(url).endsWith('/models') && ++lookups === 1) {
            await new Promise((resolve) => setTimeout(resolve, 100));
            return new Response(null, { status: 503 });
        }
        return provider(url, init);
    };
    const runs = Promise.all(
        Array.from({ length: 3 }, () =>
            LLM.run({
                byokConfig: {
                    provider: 'kodus',
                    model: offer.id,
                } as NormalizedModel,
                messages: [{ role: 'user', content: 'ping' }],
                loop: { tools: {}, maxSteps: 1 },
                runName: 'directory-recovery',
            }),
        ),
    );
    const result = expect(runs).resolves.toEqual(
        Array(3).fill(expect.objectContaining({ text: 'OK' })),
    );
    await jest.advanceTimersByTimeAsync(1000);
    expect(calls()).toHaveLength(0);
    await jest.advanceTimersByTimeAsync(2500);
    await result;
    expect(lookups).toBe(2);
    expect(calls()).toHaveLength(3);
});

it('releases a healthy route when the caller aborts an unread stream', async () => {
    process.env.API_KODUS_PROVIDER_MAX_CONCURRENT = '1';
    const calls = mockProvider(200);
    const request = gatewayFetch(
        { ...offer, routes: [{ ...primary }] },
        () => 'k',
    );
    const controller = new AbortController();
    const unread = await request('', {
        body: JSON.stringify({ stream: true }),
        signal: controller.signal,
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    controller.abort(new Error('caller left'));
    const next = request('', payload);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(calls()).toHaveLength(2);
    expect(await (await next).json()).toEqual(await success().json());
    await expect(unread.text()).rejects.toBe(controller.signal.reason);
});

it.each(['currency', 'request', 'higher first', 'higher last'])(
    'rejects ambiguous or extra provider charges before dispatch (%s)',
    async (scenario) => {
        const calls = mockProvider(200);
        const provider = global.fetch;
        global.fetch = async (url, init) => {
            const response = await provider(url, init);
            if (!String(url).endsWith('/models')) return response;
            const { data } = await response.json();
            const [entry] = data;
            if (scenario === 'currency') entry.pricing.currency = 'EUR';
            else if (scenario === 'request') entry.pricing.request = '0.05';
            else {
                const higher = structuredClone(entry);
                higher.pricing.prompt = '0.00000015';
                if (scenario === 'higher first') data.unshift(higher);
                else data.push(higher);
            }
            return Response.json({ data });
        };
        const request = gatewayFetch(
            { ...offer, routes: [{ ...primary }] },
            () => 'k',
        );
        await expect(request('', payload)).rejects.toThrow(
            new Error(
                'No available Kodus route within the verified price limit for ' +
                    offer.id,
            ),
        );
        expect(calls()).toHaveLength(0);
    },
);

it.each([false, true])(
    'bounds five agent calls behind a stalled probe (replacement stalls: %s)',
    async (alwaysStalled) => {
        delete process.env.API_KODUS_PROVIDER_REFUSELESS_API_KEY;
        mockProvider(200);
        const single = gatewayFetch(offer, (vendor) =>
            vendor === 'silk' ? 'k' : undefined,
        );
        expect((await single('', payload)).status).toBe(200);
        mockProvider(503);
        for (let i = 0; i < 5; i++) {
            await expect(single('', payload)).rejects.toThrow(
                new Error('Unconfirmed Kodus completion HTTP 503'),
            );
        }
        await jest.advanceTimersByTimeAsync(3000);
        mockProvider(200);
        const provider = global.fetch;
        const started = Date.now();
        const sent: number[] = [];
        global.fetch = async (url, init) => {
            if (String(url).endsWith('/models')) return provider(url, init);
            sent.push(Date.now() - started);
            if (alwaysStalled || sent.length === 1)
                return new Promise<Response>(() => {});
            await new Promise((resolve) => setTimeout(resolve, 20000));
            return provider(url, init);
        };
        const runs = Promise.allSettled(
            Array.from({ length: 5 }, () =>
                LLM.run({
                    byokConfig: {
                        provider: 'kodus',
                        model: offer.id,
                    } as NormalizedModel,
                    messages: [{ role: 'user', content: 'ping' }],
                    loop: { tools: {}, maxSteps: 1 },
                    runName: 'stalled-probe',
                }),
            ),
        );
        await jest.advanceTimersByTimeAsync(1438000);
        const results = await runs;
        const answers = results.flatMap((r) =>
            r.status === 'fulfilled' ? [r.value.text] : [],
        );
        expect(answers).toEqual(alwaysStalled ? [] : ['OK', 'OK', 'OK', 'OK']);
        const failures = results.flatMap((r) =>
            r.status === 'rejected' ? [r.reason.message] : [],
        );
        expect(failures.sort()).toEqual(
            alwaysStalled
                ? [
                      'Kodus recovery probe expired',
                      'Kodus recovery probe expired',
                      'Kodus route cooling down',
                      'Kodus route cooling down',
                      'Kodus route cooling down',
                  ]
                : ['Kodus recovery probe expired'],
        );
        expect(sent).toEqual(
            alwaysStalled
                ? [57000, 237000]
                : [57000, 237000, 257000, 257000, 257000],
        );
    },
);

it('refunds a synthetic 429 lease but keeps an identical upstream 429 charged', async () => {
    delete process.env.API_KODUS_PROVIDER_REFUSELESS_API_KEY;
    const single = gatewayFetch(offer, (vendor) =>
        vendor === 'silk' ? 'k' : undefined,
    );
    mockProvider(200);
    expect((await single('', payload)).status).toBe(200);
    mockProvider(429);
    for (let i = 0; i < 5; i++)
        expect((await single('', payload)).status).toBe(429);
    await jest.advanceTimersByTimeAsync(3000);

    mockProvider(200);
    const provider = global.fetch;
    let dispatched = 0;
    global.fetch = async (url, init) => {
        if (String(url).endsWith('/models')) return provider(url, init);
        if (++dispatched === 1)
            return Response.json(
                { error: { message: 'Kodus route cooling down' } },
                { status: 429, headers: { 'Retry-After': '60' } },
            );
        return provider(url, init);
    };
    const outcomes: [string, number][] = [];
    const result = LLM.run({
        byokConfig: { provider: 'kodus', model: offer.id } as NormalizedModel,
        messages: [{ role: 'user', content: 'x'.repeat(60000) }],
        loop: {
            tools: {},
            maxSteps: 1,
            modelCallBudget: {
                before: async () => ({
                    maxOutputTokens: 7,
                    finish: ({ outcome }) => {
                        outcomes.push([outcome, dispatched]);
                    },
                }),
            },
        },
        runName: 'runtime-lease',
    });
    await jest.advanceTimersByTimeAsync(180000);
    expect((await result).text).toBe('OK');
    expect(outcomes).toEqual([
        ['not_started', 0],
        ['failed', 1],
        ['completed', 2],
    ]);
});

it('does not mark dispatch on a refused connection followed by a cooling alternate', async () => {
    mockProvider(200);
    const routes = offer.routes.map((route) => ({ ...route }));
    const alternate = gatewayFetch(
        { ...offer, routes: [routes[1]] },
        () => 'k',
    );
    const transport = global.fetch;
    global.fetch = (url, init) => {
        if (String(url).endsWith('/models')) return transport(url, init);
        if (String(url).includes('silkcompute'))
            return Promise.reject(
                new TypeError('fetch failed', {
                    cause: { code: 'ECONNREFUSED' },
                }),
            );
        return Promise.resolve(new Response(null, { status: 503 }));
    };
    for (let i = 0; i < 5; i++)
        await expect(alternate('', payload)).rejects.toThrow(
            new Error('Unconfirmed Kodus completion HTTP 503'),
        );
    const attempt = { dispatched: false, localThrottle: false };
    const request = gatewayFetch({ ...offer, routes }, () => 'k');
    await expect(
        kodusAttempt.run(attempt, () => request('', payload)),
    ).rejects.toThrow(new Error('Kodus route cooling down'));
    expect(attempt.dispatched).toBe(false);
});

it.each([1, 32])(
    'moves new spans off a silent primary without replaying the original (cap %i)',
    async (cap) => {
        process.env.API_KODUS_PROVIDER_MAX_CONCURRENT = String(cap);
        const calls = mockProvider(200);
        const fetcher = global.fetch;
        const release = Promise.withResolvers<void>();
        let silk = 0;
        global.fetch = async (url, init) => {
            if (
                String(url).includes('silkcompute') &&
                !String(url).endsWith('/models')
            ) {
                silk++;
                await release.promise;
            }
            return fetcher(url, init);
        };
        const request = isolatedRequest();
        const first = request('', payload);
        await jest.advanceTimersByTimeAsync(cap === 1 ? 1000 : 180000);
        const second = request('', payload);
        await jest.advanceTimersByTimeAsync(20000);
        expect(calls().map(([url]) => url)).toEqual([
            'https://api.refuseless.com/v1/chat/completions',
        ]);
        expect((await second).status).toBe(200);
        release.resolve();
        expect((await first).status).toBe(200);
        expect((await request('', payload)).status).toBe(200);
        expect(silk).toBe(2);
    },
);

it('opens a silent primary without replaying stalled calls or relying on caller deadlines', async () => {
    mockProvider(200);
    const transport = global.fetch;
    const sent: string[] = [];
    global.fetch = async (url, init) => {
        if (String(url).endsWith('/models')) return transport(url, init);
        sent.push(new URL(String(url)).hostname);
        if (String(url).includes('silkcompute'))
            return new Promise<Response>(() => {});
        return transport(url, init);
    };
    const request = isolatedRequest();
    for (let i = 0; i < 5; i++) {
        const call = request('', payload).catch((error) => error.message);
        await jest.advanceTimersByTimeAsync(1200001);
        expect(await Promise.race([call, Promise.resolve('pending')])).toBe(
            'Kodus completion stalled',
        );
    }
    expect((await request('', payload)).status).toBe(200);
    expect(sent).toEqual([
        ...Array(5).fill('api.silkcompute.com'),
        'api.refuseless.com',
    ]);
});

it.each([false, true])(
    'keeps the full request budget before headers on ordinary calls (stream %s)',
    async (stream) => {
        mockProvider(200);
        const transport = global.fetch;
        global.fetch = async (url, init) => {
            if (!String(url).endsWith('/models'))
                await new Promise((resolve) => setTimeout(resolve, 200000));
            return transport(url, init);
        };
        const check = expect(
            isolatedRequest()('', { body: JSON.stringify({ stream }) }).then(
                (r) => r.json(),
            ),
        ).resolves.toEqual(await success().json());
        await jest.advanceTimersByTimeAsync(200001);
        await check;
    },
);

it.each([
    [1200000, false],
    [90000, false],
    [90000, true],
] as const)(
    'counts silence once per %i ms deadline (early headers %s)',
    async (duration, early) => {
        mockProvider(200);
        const transport = global.fetch;
        const sent: string[] = [];
        global.fetch = async (url, init) => {
            if (String(url).endsWith('/models')) return transport(url, init);
            sent.push(new URL(String(url)).hostname);
            if (String(url).includes('silkcompute'))
                return early
                    ? new Response(new ReadableStream())
                    : new Promise<Response>(() => {});
            return transport(url, init);
        };
        const request = isolatedRequest();
        for (let i = 0; i < 5; i++) {
            const scope = new AbortController();
            const timeout = new DOMException('deadline', 'TimeoutError');
            setTimeout(() => scope.abort(timeout), duration);
            const pending = Promise.allSettled(
                Array.from({ length: i === 0 ? 5 : 1 }, () =>
                    request('', { ...payload, signal: scope.signal }),
                ),
            );
            await jest.advanceTimersByTimeAsync(duration + 1);
            expect(
                (await pending).map(
                    (r) => r.status === 'rejected' && r.reason === timeout,
                ),
            ).toEqual(Array(i === 0 ? 5 : 1).fill(true));
        }
        const next = request('', payload);
        await jest.advanceTimersByTimeAsync(1);
        expect(sent).toEqual([
            ...Array(9).fill('api.silkcompute.com'),
            'api.refuseless.com',
        ]);
        expect((await next).status).toBe(200);
    },
);

it.each([90000, 180000])(
    'pauses a stalled recovery probe after %i ms when the alternate can serve the next span',
    async (duration) => {
        const request = isolatedRequest();
        mockProvider(503);
        for (let i = 0; i < 5; i++)
            await expect(request('', payload)).rejects.toThrow(
                new Error('Unconfirmed Kodus completion HTTP 503'),
            );
        jest.advanceTimersByTime(61000);
        const transport = global.fetch;
        const sent: string[] = [];
        global.fetch = async (url, init) => {
            if (String(url).endsWith('/models')) return transport(url, init);
            sent.push(new URL(String(url)).hostname);
            if (String(url).includes('silkcompute'))
                return new Promise<Response>(() => {});
            return transport(url, init);
        };
        const scope = new AbortController();
        const timeout = new DOMException('severity', 'TimeoutError');
        const stalled = expect(
            request('', { ...payload, signal: scope.signal }),
        ).rejects;
        const check =
            duration === 90000
                ? stalled.toBe(timeout)
                : stalled.toThrow(new Error('Kodus recovery probe expired'));
        if (duration === 90000)
            setTimeout(() => scope.abort(timeout), duration);
        await jest.advanceTimersByTimeAsync(duration + 1);
        await check;
        const next = request('', payload);
        await jest.advanceTimersByTimeAsync(1);
        expect(sent).toEqual(['api.silkcompute.com', 'api.refuseless.com']);
        expect((await next).status).toBe(200);
    },
);

it('allows a normal JSON body to finish 200s after early headers', async () => {
    mockProvider(200);
    const transport = global.fetch;
    global.fetch = async (url, init) =>
        String(url).endsWith('/models')
            ? transport(url, init)
            : new Response(
                  new ReadableStream({
                      start(controller) {
                          setTimeout(() => {
                              controller.enqueue(
                                  new TextEncoder().encode(
                                      '{"answer":"critical"}',
                                  ),
                              );
                              controller.close();
                          }, 200000);
                      },
                  }),
              );
    const result = expect(
        isolatedRequest()('', payload).then((r) => r.json()),
    ).resolves.toEqual({ answer: 'critical' });
    await jest.advanceTimersByTimeAsync(200001);
    await result;
});

it('counts delayed headers as activity without extending the caller deadline', async () => {
    mockProvider(200);
    const transport = global.fetch;
    const sent: string[] = [];
    global.fetch = async (url, init) => {
        if (String(url).endsWith('/models')) return transport(url, init);
        sent.push(new URL(String(url)).hostname);
        if (sent.length > 5) return transport(url, init);
        await new Promise((resolve) => setTimeout(resolve, 80000));
        return new Response(new ReadableStream());
    };
    const request = isolatedRequest();
    for (let i = 0; i < 5; i++) {
        const scope = new AbortController();
        const timeout = new DOMException('deadline', 'TimeoutError');
        const pending = expect(
            request('', { ...payload, signal: scope.signal }),
        ).rejects.toBe(timeout);
        await jest.advanceTimersByTimeAsync(90000);
        scope.abort(timeout);
        await pending;
    }
    expect((await request('', payload)).status).toBe(200);
    expect(sent).toEqual(Array(6).fill('api.silkcompute.com'));
});

it.each([true, false])(
    'allows a sole route to recover after 200s of JSON generation (early headers %s)',
    async (early) => {
        const request = gatewayFetch(
            { ...offer, routes: [{ ...primary }] },
            () => 'k',
        );
        mockProvider(503);
        for (let i = 0; i < 5; i++)
            await expect(request('', payload)).rejects.toThrow(
                new Error('Unconfirmed Kodus completion HTTP 503'),
            );
        await jest.advanceTimersByTimeAsync(61000);
        mockProvider(200);
        const provider = global.fetch;
        let calls = 0;
        global.fetch = async (url, init) => {
            if (String(url).endsWith('/models')) return provider(url, init);
            calls++;
            if (early)
                return new Response(
                    new ReadableStream({
                        start(controller) {
                            setTimeout(() => {
                                if (init?.signal?.aborted) return;
                                controller.enqueue(
                                    new TextEncoder().encode('{"ok":true}'),
                                );
                                controller.close();
                            }, 200000);
                        },
                    }),
                );
            await new Promise((resolve) => setTimeout(resolve, 200000));
            return Response.json({ ok: true });
        };
        const first = expect(request('', payload)).rejects.toThrow(
            new Error('Kodus recovery probe expired'),
        );
        await jest.advanceTimersByTimeAsync(180001);
        await first;
        for (let i = 0; i < 2; i++) {
            const result = request('', payload).then((r) => r.json());
            await jest.advanceTimersByTimeAsync(200001);
            expect(await result).toEqual({ ok: true });
        }
        expect(calls).toBe(3);
    },
);

it('preserves an explicit cache write tariff in a receipt', () => {
    const receipt = {
        ...primary,
        selection: offer.id,
        verifiedAt: new Date().toISOString(),
        fallback: false,
        pricing: { ...primary.pricing, cacheWritePerMillion: 0.4 },
    };
    expect(readReceipt(receipt, offer.id)).toEqual(receipt);
});
