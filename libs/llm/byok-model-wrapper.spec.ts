import { KodusRouteNotStarted } from './providers/kodus/route-error';
import { BYOKProvider } from '@libs/llm/model-providers';
import type { NormalizedModel } from '@libs/llm/byok-config';

// The tpm gate estimates prompt tokens with the LIFTED shared estimator
// (`@libs/llm/token-estimate`, tiktoken-backed). Mock it so reservoir arithmetic
// is DETERMINISTIC — the estimator itself is proven in token-estimator.spec.ts.
// byok-to-vercel.ts (the reservoir) does NOT import this module, so the mock
// only controls the wrapper's pre-call estimate, never the reservoir math.
jest.mock('@libs/llm/token-estimate', () => ({
    estimateTextTokens: jest.fn(),
}));

import { estimateTextTokens } from '@libs/llm/token-estimate';
import { wrapByokModel } from './byok-model-wrapper';
import { runWithUsageMeter } from './usage-meter';
import { clearRefusals, MAX_REFUSAL_RETRIES } from './rejected-reasoning-field';
import { getLimiterForSlot } from './byok-to-vercel';

const estimateMock = estimateTextTokens as unknown as jest.Mock;

// ─── test doubles ─────────────────────────────────────────────────────────────
// Drive the PUBLIC seam: build a minimal LanguageModelV4-shaped inner model and
// call the wrapped model's `doGenerate` (which invokes middleware.wrapGenerate).
// NOT a MockLanguageModelV4 — a plain fake whose doGenerate we control.

// The prompt type the wrapped model's `doGenerate` expects, derived from the
// SDK so the literal `role`/`type` narrow to the required unions.
type Prompt = Parameters<
    ReturnType<typeof wrapByokModel>['doGenerate']
>[0]['prompt'];
const PROMPT: Prompt = [
    { role: 'user', content: [{ type: 'text', text: 'hello world' }] },
];

function makeModel(opts: { usageTotal: number; onStart?: () => void }) {
    const doGenerate = jest.fn(async () => {
        opts.onStart?.();
        return {
            content: [{ type: 'text', text: 'ok' }],
            finishReason: 'stop',
            usage: {
                inputTokens: opts.usageTotal,
                outputTokens: 0,
                totalTokens: opts.usageTotal,
            },
            warnings: [],
        };
    });
    return {
        specificationVersion: 'v4',
        provider: 'test-provider',
        modelId: 'test-model',
        supportedUrls: {},
        doGenerate,
        doStream: jest.fn(async () => ({ stream: undefined })),
    } as any;
}

// Unique apiKey per slot → unique limiter cache key → isolated reservoir state.
function tpmSlot(
    apiKey: string,
    opts: {
        tpm?: number;
        rpm?: number;
        maxConcurrentRequests?: number;
        maxOutputTokens?: number;
    } = {},
): NormalizedModel {
    return {
        provider: BYOKProvider.OPENAI,
        apiKey,
        model: 'gpt-4o',
        ...opts,
    } as NormalizedModel;
}

// `wrapByokModel` returns the concrete wrapped model (a `LanguageModelV*`), so
// the tests drive it directly via `.doGenerate` — no cast needed.
function wrap(model: any, slot?: NormalizedModel) {
    return wrapByokModel(model, {
        byokConfig: slot,
        organizationId: 'org-1',
        provider: 'openai',
    });
}

function flushMicrotasks(): Promise<void> {
    return (async () => {
        for (let i = 0; i < 8; i++) await Promise.resolve();
    })();
}

describe('wrapByokModel — tpm admission gate (fake timers)', () => {
    beforeEach(() => {
        jest.useFakeTimers({ now: 0 });
        estimateMock.mockReset();
    });
    afterEach(() => {
        jest.clearAllTimers();
        jest.useRealTimers();
    });

    it('HOLDS a call whose estimate exceeds the reservoir until it refills, then runs', async () => {
        // capacity = 1000; refill = 1000 tokens/min ⇒ 1 token / 60ms.
        estimateMock.mockReturnValue(900);
        const slot = tpmSlot('cipher-hold', { tpm: 1000 });
        const model = makeModel({ usageTotal: 900 }); // actual == estimate
        const wrapped = wrap(model, slot);

        // Call 1: debits 900 → reservoir 100; reconcile keeps it at 100.
        await wrapped.doGenerate({ prompt: PROMPT });
        expect(model.doGenerate).toHaveBeenCalledTimes(1);

        // Call 2: estimate 900 > reservoir 100 ⇒ HELD (not fired immediately).
        const p2 = wrapped.doGenerate({ prompt: PROMPT });
        Promise.resolve(p2).catch(() => undefined);
        await flushMicrotasks();
        expect(model.doGenerate).toHaveBeenCalledTimes(1); // still held

        // Refill 800 tokens: 800 * 60ms = 48000ms.
        jest.advanceTimersByTime(48_000);
        await flushMicrotasks();
        expect(model.doGenerate).toHaveBeenCalledTimes(2); // released
        await p2;
    });

    it('debits using the tiktoken estimateTextTokens (not a char/4 count)', async () => {
        estimateMock.mockReturnValue(10);
        const slot = tpmSlot('cipher-estimator', { tpm: 1000 });
        const model = makeModel({ usageTotal: 10 });
        const wrapped = wrap(model, slot);

        await wrapped.doGenerate({ prompt: PROMPT });

        // The shared tiktoken estimator was the token source for admission.
        expect(estimateMock).toHaveBeenCalled();
        const arg = estimateMock.mock.calls[0][0];
        expect(typeof arg).toBe('string');
        expect(arg).toContain('hello world'); // derived from params.prompt
    });

    it('reconciles from real post-call usage — an OVER-estimate credits tokens back', async () => {
        // estimate 800, real usage only 200 ⇒ net debit should be 200, not 800.
        estimateMock.mockReturnValue(800);
        const slot = tpmSlot('cipher-over', { tpm: 1000 });
        const model = makeModel({ usageTotal: 200 });
        const wrapped = wrap(model, slot);

        // Call 1: admit (1000→200), reconcile credits +600 ⇒ reservoir 800.
        await wrapped.doGenerate({ prompt: PROMPT });
        expect(model.doGenerate).toHaveBeenCalledTimes(1);

        // Call 2: estimate 800 ≤ reservoir 800 ⇒ admits IMMEDIATELY (no wait).
        // Without post-call reconcile the balance would be 200 and this HANGS.
        await wrapped.doGenerate({ prompt: PROMPT });
        expect(model.doGenerate).toHaveBeenCalledTimes(2);
    });

    it('reconciles from real post-call usage — an UNDER-estimate debits the shortfall', async () => {
        // estimate 200, real usage 900 ⇒ net debit 900, next call must wait.
        estimateMock.mockReturnValue(200);
        const slot = tpmSlot('cipher-under', { tpm: 1000 });
        const model = makeModel({ usageTotal: 900 });
        const wrapped = wrap(model, slot);

        // Call 1: admit (1000→800), reconcile −700 ⇒ reservoir 100.
        await wrapped.doGenerate({ prompt: PROMPT });
        expect(model.doGenerate).toHaveBeenCalledTimes(1);

        // Call 2: estimate 200 > reservoir 100 ⇒ HELD until +100 refills.
        const p2 = wrapped.doGenerate({ prompt: PROMPT });
        Promise.resolve(p2).catch(() => undefined);
        await flushMicrotasks();
        expect(model.doGenerate).toHaveBeenCalledTimes(1);

        jest.advanceTimersByTime(6_000); // 100 tokens * 60ms
        await flushMicrotasks();
        expect(model.doGenerate).toHaveBeenCalledTimes(2);
        await p2;
    });

    it('composes tpm with rpm and concurrency on ONE per-slot limiter', async () => {
        // tpm huge (never gates) + rpm:60 (1000ms spacing) + concurrency:5.
        estimateMock.mockReturnValue(50);
        const slot = tpmSlot('cipher-compose', {
            tpm: 1_000_000,
            rpm: 60,
            maxConcurrentRequests: 5,
        });
        const starts: number[] = [];
        const model = makeModel({
            usageTotal: 50,
            onStart: () => starts.push(Date.now()),
        });
        const wrapped = wrap(model, slot);

        const p1 = wrapped.doGenerate({ prompt: PROMPT });
        const p2 = wrapped.doGenerate({ prompt: PROMPT });
        Promise.resolve(p1).catch(() => undefined);
        Promise.resolve(p2).catch(() => undefined);

        await flushMicrotasks();
        expect(starts.length).toBe(1); // rpm gate blocks the 2nd start
        jest.advanceTimersByTime(1000);
        await flushMicrotasks();
        expect(starts.length).toBe(2);
        expect(starts).toEqual([0, 1000]); // rpm still spaces; tpm didn't deadlock
        await Promise.all([p1, p2]);
    });

    it('isolates reservoirs per slot — draining one does not throttle another', async () => {
        estimateMock.mockReturnValue(900);
        const slotA = tpmSlot('cipher-iso-a', { tpm: 1000 });
        const slotB = tpmSlot('cipher-iso-b', { tpm: 1000 });
        const modelA = makeModel({ usageTotal: 900 });
        const modelB = makeModel({ usageTotal: 900 });
        const wrappedA = wrap(modelA, slotA);
        const wrappedB = wrap(modelB, slotB);

        // Drain A near-empty (1000→100).
        await wrappedA.doGenerate({ prompt: PROMPT });
        // A second A call would be held; B is untouched and admits immediately.
        await wrappedB.doGenerate({ prompt: PROMPT });
        expect(modelB.doGenerate).toHaveBeenCalledTimes(1);
    });

    it('does NOT create a new limiter when a non-identity field changes (tpm is not a cache-key identity field)', async () => {
        estimateMock.mockReturnValue(900);
        // Identity-equal slots (same provider/apiKey/baseURL/model); only the
        // NON-identity maxOutputTokens differs → SAME cache key, SAME reservoir.
        const first = tpmSlot('cipher-retune', {
            tpm: 1000,
            maxOutputTokens: 100,
        });
        const second = tpmSlot('cipher-retune', {
            tpm: 1000,
            maxOutputTokens: 200,
        });
        const model = makeModel({ usageTotal: 900 });

        // Call 1 drains the shared reservoir to 100.
        await wrap(model, first).doGenerate({ prompt: PROMPT });
        expect(model.doGenerate).toHaveBeenCalledTimes(1);

        // Call 2 on the identity-equal slot: if a NEW limiter were built it would
        // have a full 1000 and admit; the SHARED reservoir (100) HOLDS it instead.
        estimateMock.mockReturnValue(200);
        const p2 = wrap(model, second).doGenerate({ prompt: PROMPT });
        Promise.resolve(p2).catch(() => undefined);
        await flushMicrotasks();
        expect(model.doGenerate).toHaveBeenCalledTimes(1); // held ⇒ shared limiter

        jest.advanceTimersByTime(6_000); // 100 tokens refill
        await flushMicrotasks();
        expect(model.doGenerate).toHaveBeenCalledTimes(2);
        await p2;
    });
});

describe('wrapByokModel — no-tpm path unchanged (behaves as 05-01)', () => {
    beforeEach(() => estimateMock.mockReset());

    it('a slot with NO tpm skips estimation and reconcile entirely', async () => {
        estimateMock.mockReturnValue(999);
        const slot = tpmSlot('cipher-notpm', { maxConcurrentRequests: 1 });
        const model = makeModel({ usageTotal: 500 });
        const wrapped = wrap(model, slot);

        const result: any = await wrapped.doGenerate({ prompt: PROMPT });

        expect(result.usage.totalTokens).toBe(500);
        expect(model.doGenerate).toHaveBeenCalledTimes(1);
        // No tpm ⇒ zero estimation overhead: the estimator is never called.
        expect(estimateMock).not.toHaveBeenCalled();
    });

    it('a bare slot (no concurrency/rpm/tpm) runs via the limiter fast path', async () => {
        estimateMock.mockReturnValue(999);
        const slot = tpmSlot('cipher-bare');
        const model = makeModel({ usageTotal: 42 });
        const wrapped = wrap(model, slot);

        const result: any = await wrapped.doGenerate({ prompt: PROMPT });
        expect(result.usage.totalTokens).toBe(42);
        expect(estimateMock).not.toHaveBeenCalled();
    });
});

// ─── cooldown arming (429-armed) through the PUBLIC seam ─────────────────────
// The wrapper catch classifies the provider error and — ONLY on a RATE_LIMIT
// (429-rate) and when the slot carries cooldownMs — arms the slot's limiter
// cooldown before rethrowing. A QUOTA_EXCEEDED (429-billing) or TRANSIENT
// (5xx/network) NEVER arms. Arming is a DELAY, never a retry: the reporter and
// the rethrow are untouched.

function makeFailingModel(err: unknown) {
    return {
        specificationVersion: 'v4',
        provider: 'test-provider',
        modelId: 'test-model',
        supportedUrls: {},
        doGenerate: jest.fn(async () => {
            throw err;
        }),
        doStream: jest.fn(async () => ({ stream: undefined })),
    } as any;
}

function cooldownSlot(apiKey: string, cooldownMs?: number): NormalizedModel {
    return {
        provider: BYOKProvider.OPENAI,
        apiKey,
        model: 'gpt-4o',
        ...(cooldownMs ? { cooldownMs } : {}),
    } as NormalizedModel;
}

describe('wrapByokModel — cooldown armed on classified RATE_LIMIT only', () => {
    beforeEach(() => estimateMock.mockReset());

    it.each(['wrapped', 'independent'])(
        'attributes a 429 racing cancellation to the right request (%s)',
        async (kind) => {
            const slot = cooldownSlot('cancel-' + kind, 60_000);
            const stop = new AbortController();
            const sibling = Object.assign(new Error('rate limit exceeded'), {
                statusCode: 429,
                usage: { inputTokens: 500, outputTokens: 5 },
            });
            const error =
                kind === 'wrapped'
                    ? new Error('cancelled', { cause: sibling })
                    : Object.assign(new Error('rate limit exceeded'), {
                          statusCode: 429,
                      });
            const reporter = jest.fn();
            const settle = jest.fn();
            const model = makeFailingModel(error);
            model.doGenerate.mockImplementationOnce(async () => {
                stop.abort(sibling);
                throw error;
            });
            const wrapped = wrapByokModel(model, {
                organizationId: 'org-1',
                byokConfig: slot,
                provider: 'openai',
                reporter,
            });
            await expect(
                runWithUsageMeter(
                    { record: jest.fn(), admit: () => ({ settle }) },
                    async () =>
                        wrapped.doGenerate({
                            prompt: PROMPT,
                            abortSignal: stop.signal,
                        }),
                ),
            ).rejects.toBe(error);
            const independent = kind === 'independent';
            expect(reporter).toHaveBeenCalledTimes(independent ? 1 : 0);
            expect(
                getLimiterForSlot({
                    slot,
                    organizationId: 'org-1',
                })!.isInCooldown(),
            ).toBe(independent);
            expect(settle.mock.calls).toStrictEqual([
                [independent ? undefined : {}],
            ]);
        },
    );

    it('arms the slot cooldown on a 429 RATE_LIMIT (rate, not quota)', async () => {
        const slot = cooldownSlot('cipher-arm-rate', 60_000);
        const err: any = new Error('rate limit exceeded, too many requests');
        err.status = 429;
        const wrapped = wrap(makeFailingModel(err), slot);

        await expect(
            wrapped.doGenerate({ prompt: PROMPT }),
        ).rejects.toThrow('rate limit exceeded');

        expect(getLimiterForSlot({ slot, organizationId: 'org-1' })!.isInCooldown()).toBe(true);
    });

    it('does NOT arm on a 429 QUOTA_EXCEEDED (billing)', async () => {
        const slot = cooldownSlot('cipher-arm-quota', 60_000);
        const err: any = new Error('You exceeded your current quota, billing');
        err.status = 429;
        const wrapped = wrap(makeFailingModel(err), slot);

        await expect(
            wrapped.doGenerate({ prompt: PROMPT }),
        ).rejects.toThrow('quota');

        expect(getLimiterForSlot({ slot, organizationId: 'org-1' })!.isInCooldown()).toBe(false);
    });

    it('does NOT arm on a TRANSIENT (5xx) failure', async () => {
        const slot = cooldownSlot('cipher-arm-transient', 60_000);
        const err: any = new Error('service unavailable');
        err.status = 503;
        const wrapped = wrap(makeFailingModel(err), slot);

        await expect(
            wrapped.doGenerate({ prompt: PROMPT }),
        ).rejects.toThrow('service unavailable');

        expect(getLimiterForSlot({ slot, organizationId: 'org-1' })!.isInCooldown()).toBe(false);
    });

    it('a RATE_LIMIT on a slot WITHOUT cooldownMs never arms (opt-in)', async () => {
        // No cooldownMs, but keep a limiter reachable via a concurrency gate.
        const slot = {
            provider: BYOKProvider.OPENAI,
            apiKey: 'cipher-arm-nocd',
            model: 'gpt-4o',
            maxConcurrentRequests: 1,
        } as NormalizedModel;
        const err: any = new Error('rate limit exceeded');
        err.status = 429;
        const wrapped = wrap(makeFailingModel(err), slot);

        await expect(
            wrapped.doGenerate({ prompt: PROMPT }),
        ).rejects.toThrow('rate limit');

        expect(getLimiterForSlot({ slot, organizationId: 'org-1' })!.isInCooldown()).toBe(false);
    });

    it('arming emits no key material to any console sink', async () => {
        const sinks = ['log', 'warn', 'error', 'info', 'debug'] as const;
        const spies = sinks.map((s) =>
            jest.spyOn(console, s).mockImplementation(() => undefined),
        );
        const secret = 'cipher-arm-secret-must-not-log';
        const slot = cooldownSlot(secret, 60_000);
        const err: any = new Error('rate limit exceeded');
        err.status = 429;
        const wrapped = wrap(makeFailingModel(err), slot);
        try {
            await expect(
                wrapped.doGenerate({ prompt: PROMPT }),
            ).rejects.toThrow('rate limit');
            for (const spy of spies) {
                for (const call of spy.mock.calls) {
                    expect(JSON.stringify(call)).not.toContain(secret);
                }
            }
        } finally {
            spies.forEach((s) => s.mockRestore());
        }
    });
});

describe('wrapByokModel — secret hygiene on the tpm path', () => {
    beforeEach(() => estimateMock.mockReset());

    it('emits no plaintext/ciphertext key material to any console sink', async () => {
        estimateMock.mockReturnValue(10);
        const sinks = ['log', 'warn', 'error', 'info', 'debug'] as const;
        const spies = sinks.map((s) =>
            jest.spyOn(console, s).mockImplementation(() => undefined),
        );
        const secret = 'cipher-secret-must-not-log';
        const slot = tpmSlot(secret, { tpm: 1000 });
        const model = makeModel({ usageTotal: 10 });
        const wrapped = wrap(model, slot);
        try {
            await wrapped.doGenerate({ prompt: PROMPT });
            for (const spy of spies) {
                for (const call of spy.mock.calls) {
                    expect(JSON.stringify(call)).not.toContain(secret);
                }
            }
        } finally {
            spies.forEach((s) => s.mockRestore());
        }
    });
});

// ─── failure reporting (#1871) ────────────────────────────────────────────────
// The reporter feeds the "your key is failing" banner, the in-app notification
// and the email. For an AI SDK `APICallError` the `message` is a restatement of
// the status ("Provider returned error") and the cause lives in `responseBody`,
// so reporting `err.message` told owners nothing — and without the category the
// banner could only guess at billing.
describe('wrapByokModel — failure reporting', () => {
    function failingModel(err: unknown) {
        return {
            specificationVersion: 'v4',
            provider: 'test-provider',
            modelId: 'test-model',
            supportedUrls: {},
            doGenerate: jest.fn(async () => {
                throw err;
            }),
            doStream: jest.fn(async () => ({ stream: undefined })),
        } as any;
    }

    function apiCallError() {
        return Object.assign(new Error('Provider returned error'), {
            statusCode: 429,
            responseBody: JSON.stringify({
                error: {
                    message: 'Rate limit exceeded: free-models-per-day',
                    code: 429,
                },
            }),
        });
    }

    it('reports what the provider said, not the SDK restatement', async () => {
        const reporter = jest.fn();
        const wrapped = wrapByokModel(failingModel(apiCallError()), {
            organizationId: 'org-1',
            provider: 'open_router',
            reporter,
        });

        await expect(
            wrapped.doGenerate({ prompt: PROMPT } as any),
        ).rejects.toThrow('Provider returned error');

        expect(reporter).toHaveBeenCalledTimes(1);
        const entry = reporter.mock.calls[0][0];
        expect(entry.errorMessage).toContain(
            'Rate limit exceeded: free-models-per-day',
        );
        expect(entry.category).toBe('RATE_LIMIT');
        expect(entry.httpStatus).toBe(429);
    });

    it('falls back to the error message when the provider body says nothing', async () => {
        const reporter = jest.fn();
        const wrapped = wrapByokModel(
            failingModel(new Error('socket hang up')),
            { organizationId: 'org-1', provider: 'openai', reporter },
        );

        await expect(
            wrapped.doGenerate({ prompt: PROMPT } as any),
        ).rejects.toThrow('socket hang up');

        expect(reporter.mock.calls[0][0].errorMessage).toBe('socket hang up');
    });

    it('reports a routing refusal as such, decided on the full error', async () => {
        const reporter = jest.fn();
        const err = Object.assign(new Error('Not Found'), {
            statusCode: 404,
            cause: new Error(
                'No allowed providers are available for the selected model.',
            ),
        });
        const wrapped = wrapByokModel(failingModel(err), {
            organizationId: 'org-1',
            provider: 'open_router',
            reporter,
        });

        await expect(
            wrapped.doGenerate({ prompt: PROMPT } as any),
        ).rejects.toThrow('Not Found');

        expect(reporter.mock.calls[0][0]).toEqual(
            expect.objectContaining({
                category: 'MODEL_NOT_FOUND',
                routingRefusal: true,
            }),
        );
    });
});

describe('wrapByokModel — a reasoning field the upstream refuses', () => {
    // Each layer of the retry is pinned on its own here, with a fake model whose
    // error states the body it "sent": the end-to-end suites cannot separate
    // them, because a real body always agrees with the provider options.
    const refusal = (field: string, sent: Record<string, unknown>) =>
        Object.assign(new Error(`json: unknown field "${field}"`), {
            statusCode: 400,
            responseBody: `{"error":{"message":"invalid request body: json: unknown field \\"${field}\\""}}`,
            requestBodyValues: sent,
        });
    const OK = {
        content: [{ type: 'text', text: 'ok' }],
        finishReason: 'stop',
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        warnings: [],
    };
    const fakeModel = (answer: (params: any, n: number) => unknown) => {
        let n = 0;
        return {
            specificationVersion: 'v4',
            provider: 'test-provider',
            modelId: 'test-model',
            supportedUrls: {},
            doGenerate: jest.fn(async (params: any) => {
                n += 1;
                // A runaway loop must fail this test, not hang it.
                if (n > 10) throw new Error('runaway retry');
                const out = answer(params, n);
                if (out instanceof Error) throw out;
                return out;
            }),
            doStream: jest.fn(),
        } as any;
    };
    const slot = (apiKey: string) =>
        ({
            provider: 'openai_compatible',
            apiKey,
            model: 'glm-5.3-flash',
            baseURL: 'https://opencode.ai/zen/go/v1',
        }) as unknown as NormalizedModel;
    const withThinking = {
        prompt: PROMPT,
        providerOptions: {
            openaiCompatible: {
                thinking: { type: 'enabled' },
                reasoningEffort: 'high',
            },
        },
    } as any;

    afterEach(() => clearRefusals());

    it('does not ask again when the options carry nothing to drop, whatever the error claims', async () => {
        // The error says `thinking` went out, but no provider option renders it:
        // a second request would be the same request.
        const model = fakeModel(() =>
            refusal('thinking', { model: 'm', thinking: { type: 'enabled' } }),
        );
        await expect(
            wrap(model, slot('w-1')).doGenerate({ prompt: PROMPT } as any),
        ).rejects.toThrow('unknown field');
        expect(model.doGenerate).toHaveBeenCalledTimes(1);
    });

    it('stops after one ask per field even when every error claims the field is still there', async () => {
        // An upstream (or a recorder) that keeps naming a field present in the
        // body it reports: only the cap and the options running out stop it.
        const model = fakeModel(() =>
            refusal('thinking', { model: 'm', thinking: { type: 'enabled' } }),
        );
        await expect(
            wrap(model, slot('w-2')).doGenerate(withThinking),
        ).rejects.toThrow('unknown field');
        expect(model.doGenerate).toHaveBeenCalledTimes(2);
    });

    it('never exceeds the cap when the error alternates between both fields', async () => {
        const model = fakeModel((_p, n) =>
            refusal(n % 2 ? 'thinking' : 'reasoning_effort', {
                model: 'm',
                thinking: { type: 'enabled' },
                reasoning_effort: 'high',
            }),
        );
        await expect(
            wrap(model, slot('w-3')).doGenerate(withThinking),
        ).rejects.toThrow('unknown field');
        expect(model.doGenerate.mock.calls.length).toBeLessThanOrEqual(
            1 + MAX_REFUSAL_RETRIES,
        );
    });

    it('asks again with only the refused option gone', async () => {
        const model = fakeModel((params, n) =>
            n === 1
                ? refusal('thinking', {
                      model: 'm',
                      thinking: { type: 'enabled' },
                  })
                : OK,
        );
        await wrap(model, slot('w-4')).doGenerate(withThinking);
        expect(model.doGenerate).toHaveBeenCalledTimes(2);
        expect(model.doGenerate.mock.calls[1][0].providerOptions).toEqual({
            openaiCompatible: { reasoningEffort: 'high' },
        });
    });

    it('reports nothing and changes nothing on a call that succeeds', async () => {
        const reporter = jest.fn();
        const model = fakeModel(() => OK);
        await wrapByokModel(model, {
            byokConfig: slot('w-5'),
            organizationId: 'org-1',
            reporter,
        }).doGenerate(withThinking);
        expect(model.doGenerate).toHaveBeenCalledTimes(1);
        expect(model.doGenerate.mock.calls[0][0].providerOptions).toEqual(
            withThinking.providerOptions,
        );
        expect(reporter).not.toHaveBeenCalled();
    });

    it('reports a refusal once, when it finally reaches the caller', async () => {
        const reporter = jest.fn();
        const model = fakeModel(() =>
            refusal('thinking', { model: 'm', thinking: { type: 'enabled' } }),
        );
        await expect(
            wrapByokModel(model, {
                byokConfig: slot('w-6'),
                organizationId: 'org-1',
                reporter,
            }).doGenerate(withThinking),
        ).rejects.toThrow();
        expect(reporter).toHaveBeenCalledTimes(1);
    });

    it('does not report a refusal it recovered from', async () => {
        const reporter = jest.fn();
        const model = fakeModel((_p, n) =>
            n === 1
                ? refusal('thinking', {
                      model: 'm',
                      thinking: { type: 'enabled' },
                  })
                : OK,
        );
        await wrapByokModel(model, {
            byokConfig: slot('w-7'),
            organizationId: 'org-1',
            reporter,
        }).doGenerate(withThinking);
        expect(reporter).not.toHaveBeenCalled();
    });
});

describe('wrapByokModel — spend cap admission (#2451)', () => {
    const answering = (usage: unknown) => ({
        specificationVersion: 'v4',
        provider: 'test-provider',
        modelId: 'test-model',
        supportedUrls: {},
        doGenerate: jest.fn(async () => ({
            content: [{ type: 'text', text: 'ok' }],
            finishReason: 'stop',
            usage,
            warnings: [],
        })),
        doStream: jest.fn(),
    });

    beforeEach(() => {
        estimateMock.mockReset();
        estimateMock.mockReturnValue(1200);
    });

    it('admits each request with its prompt and answer cap, then settles what it billed', async () => {
        const settle = jest.fn();
        const admit = jest.fn(() => ({ settle }));
        const model = answering({
            inputTokens: { total: 1000, cacheRead: 200, cacheWrite: 0 },
            outputTokens: { total: 50, reasoning: 10 },
        });

        const tools = [
            { type: 'function', name: 'readFile', inputSchema: {} },
        ];

        await runWithUsageMeter({ record: jest.fn(), admit }, async () =>
            wrap(model).doGenerate({
                prompt: PROMPT,
                tools,
                maxOutputTokens: 500,
            } as any),
        );

        // The estimate counts the prompt and the tool definitions it sends,
        // one message and one tool at a time (each a memo hit on the next step).
        const counted = estimateMock.mock.calls.map((c) => c[0] as string);
        expect(counted).toHaveLength(PROMPT.length + tools.length);
        expect(counted.join('\n')).toContain('hello world');
        expect(counted.join('\n')).toContain('readFile');
        expect(admit).toHaveBeenCalledWith({
            inputTokens: 1200 * counted.length,
            // No tokenizer makes more tokens than the bytes sent, plus framing.
            inputTokensUpperBound: expect.any(Number),
            maxOutputTokens: 500,
        });
        const { inputTokensUpperBound } = (admit.mock.calls[0] as any[])[0];
        expect(inputTokensUpperBound).toBe(
            Buffer.byteLength(JSON.stringify({ prompt: PROMPT, tools }), 'utf8') + 2_000,
        );
        expect(settle).toHaveBeenCalledWith({
            inputTokens: 1000,
            outputTokens: 50,
            totalTokens: 1050,
            reasoningTokens: 10,
            cacheReadTokens: 200,
            cacheWriteTokens: 0,
        });
    });

    it('settles an answer that carried no usage as answered, with its totals unknown', async () => {
        const settle = jest.fn();

        await runWithUsageMeter(
            { record: jest.fn(), admit: () => ({ settle }) },
            async () => wrap(answering(undefined)).doGenerate({ prompt: PROMPT }),
        );

        expect(settle).toHaveBeenCalledWith({});
    });

    it('settles unknown totals as unknown, never as a zero', async () => {
        const settle = jest.fn();

        await runWithUsageMeter(
            { record: jest.fn(), admit: () => ({ settle }) },
            async () =>
                wrap(
                    answering({ inputTokens: {}, outputTokens: {} }),
                ).doGenerate({ prompt: PROMPT }),
        );

        expect(settle.mock.calls[0][0].totalTokens).toBeUndefined();
    });

    const thinking = {
        anthropic: { thinking: { type: 'enabled', budgetTokens: 32_000 } },
    };
    const admittedWith = async (slot: NormalizedModel, providerOptions: any) => {
        const admit = jest.fn(() => ({ settle: jest.fn() }));
        await runWithUsageMeter({ record: jest.fn(), admit }, async () =>
            wrap(answering({}), slot).doGenerate({
                prompt: PROMPT,
                maxOutputTokens: 16_000,
                providerOptions,
            } as any),
        );
        return (admit.mock.calls as unknown[][])[0][0] as any;
    };

    it('admits an Anthropic request with the thinking budget its adapter adds to max_tokens', async () => {
        const slot = { provider: BYOKProvider.ANTHROPIC, apiKey: 'k-anthropic-budget', model: 'claude-sonnet-4-5' } as NormalizedModel;
        // A larger budget under a key the Anthropic adapter never reads is not
        // counted.
        const elsewhere = {
            ...thinking,
            amazonBedrock: { reasoningConfig: { type: 'enabled', budgetTokens: 64_000 } },
        };

        expect(await admittedWith(slot, elsewhere)).toEqual(
            expect.objectContaining({
                maxOutputTokens: 16_000,
                reasoningBudgetTokens: 32_000,
            }),
        );
    });

    it("reserves Anthropic's default thinking budget when thinking is enabled without one", async () => {
        const slot = { provider: BYOKProvider.ANTHROPIC, apiKey: 'k-anthropic-default', model: 'claude-sonnet-4-5' } as NormalizedModel;

        expect(
            (await admittedWith(slot, { anthropic: { thinking: { type: 'enabled' } } }))
                .reasoningBudgetTokens,
        ).toBe(1024);
    });

    it('bounds a prompt it cannot serialize as unbounded, so a cap refuses it', async () => {
        const admit = jest.fn(() => ({ settle: jest.fn() }));
        const cyclic: any = { role: 'user', content: 'x' };
        cyclic.self = cyclic;
        await runWithUsageMeter({ record: jest.fn(), admit }, async () =>
            wrap(answering({})).doGenerate({ prompt: [cyclic] } as any),
        ).catch(() => undefined);

        expect((admit.mock.calls as any[])[0][0].inputTokensUpperBound).toBe(Number.POSITIVE_INFINITY);
    });

    it('never counts a budget the served adapter does not add or does not read', async () => {
        // OpenAI keeps reasoning inside the answer cap, and never reads the
        // anthropic namespace anyway.
        const openai = tpmSlot('k-openai-budget');

        expect((await admittedWith(openai, thinking)).reasoningBudgetTokens).toBeUndefined();
    });

    it('never counts a budget under the own key of an adapter that keeps it inside the answer cap', async () => {
        // The shape the OpenAI-compatible module sends a thinking model.
        const compatible = {
            provider: BYOKProvider.OPENAI_COMPATIBLE,
            apiKey: 'k-compatible-budget',
            model: 'deepseek-v4',
            baseURL: 'https://api.deepseek.com/v1',
        } as NormalizedModel;

        const admitted = await admittedWith(compatible, {
            openaiCompatible: { thinking: { type: 'enabled', budget_tokens: 32_000 } },
        });

        expect(admitted.reasoningBudgetTokens).toBeUndefined();
    });

    it("counts a Bedrock budget under the adapter's legacy alias, and its own key over the alias", async () => {
        const bedrock = {
            provider: BYOKProvider.AMAZON_BEDROCK,
            awsAccessKeyId: 'k-bedrock-budget',
            awsSecretAccessKey: 's',
            awsRegion: 'us-east-1',
            model: 'anthropic.claude-sonnet-4-5-20250929-v1:0',
        } as unknown as NormalizedModel;
        const budget = (budgetTokens: number) => ({
            reasoningConfig: { type: 'enabled', budgetTokens },
        });

        expect((await admittedWith(bedrock, { bedrock: budget(24_000) })).reasoningBudgetTokens).toBe(24_000);
        // @ai-sdk/amazon-bedrock parses `amazonBedrock` and reads `bedrock`
        // only when it is absent.
        expect(
            (await admittedWith(bedrock, { amazonBedrock: budget(8_000), bedrock: budget(24_000) }))
                .reasoningBudgetTokens,
        ).toBe(8_000);
    });

    it('sends the answer cap a request was admitted at when it set none', async () => {
        const capped = answering({});
        const admit = () => ({ settle: jest.fn(), maxOutputTokens: 4_000 });

        await runWithUsageMeter({ record: jest.fn(), admit }, async () =>
            wrap(capped).doGenerate({ prompt: PROMPT }),
        );
        const sentCapped = (capped.doGenerate.mock.calls as unknown[][])[0];
        expect((sentCapped[0] as any).maxOutputTokens).toBe(4_000);

        // Zero is no cap: the request goes as it was.
        const zero = answering({});
        await runWithUsageMeter(
            {
                record: jest.fn(),
                admit: () => ({ settle: jest.fn(), maxOutputTokens: 0 }),
            },
            async () => wrap(zero).doGenerate({ prompt: PROMPT }),
        );
        const sentZero = (zero.doGenerate.mock.calls as unknown[][])[0];
        expect((sentZero[0] as any).maxOutputTokens).toBeUndefined();

        const own = answering({});
        await runWithUsageMeter({ record: jest.fn(), admit }, async () =>
            wrap(own).doGenerate({ prompt: PROMPT, maxOutputTokens: 900 }),
        );
        const sentOwn = (own.doGenerate.mock.calls as unknown[][])[0];
        expect((sentOwn[0] as any).maxOutputTokens).toBe(900);
    });

    it('never sends a request the meter refuses', async () => {
        const model = answering({});
        const admit = jest.fn(() => {
            throw new Error('spend cap reached');
        });

        await expect(
            runWithUsageMeter({ record: jest.fn(), admit }, async () =>
                wrap(model).doGenerate({ prompt: PROMPT }),
            ),
        ).rejects.toThrow('spend cap reached');
        expect(model.doGenerate).not.toHaveBeenCalled();
    });

    it('settles a request lost after it left as billed, its totals unknown', async () => {
        const settle = jest.fn();
        const model = answering({});
        // The provider may have processed it before the connection dropped.
        model.doGenerate.mockRejectedValue(new Error('socket hang up'));

        await expect(
            runWithUsageMeter(
                { record: jest.fn(), admit: () => ({ settle }) },
                async () => wrap(model).doGenerate({ prompt: PROMPT }),
            ),
        ).rejects.toThrow('socket hang up');
        expect(settle).toHaveBeenCalledWith({});
    });

    it.each([429, 503])('reports HTTP %i to the admission without changing settlement', async (statusCode) => {
        const onProviderFailure = jest.fn();
        const settle = jest.fn();
        const model = answering({});
        const err = Object.assign(new Error('unavailable'), { statusCode });
        model.doGenerate.mockRejectedValue(err);
        await expect(runWithUsageMeter(
            { record: jest.fn(), admit: () => ({ settle, onProviderFailure }) },
            async () => wrap(model).doGenerate({ prompt: PROMPT }),
        )).rejects.toThrow('unavailable');
        expect(onProviderFailure).toHaveBeenCalledTimes(1);
        expect(settle).toHaveBeenCalledWith(statusCode === 429 ? undefined : {});
    });

    it('settles a request the provider refused with an error status as unbilled, and one lost after it left as billed', async () => {
        const run = async (error: Error) => {
            const settle = jest.fn();
            const model = answering({});
            model.doGenerate.mockRejectedValue(error);
            await runWithUsageMeter(
                { record: jest.fn(), admit: () => ({ settle }) },
                async () => wrap(model).doGenerate({ prompt: PROMPT }),
            ).catch(() => undefined);
            return settle.mock.calls[0][0];
        };

        expect(await run(new KodusRouteNotStarted('No verified route'))).toBeUndefined();
        // The provider answered with a status: refused, nothing billed,
        // wherever the error carries it.
        expect(await run(Object.assign(new Error('Too Many Requests'), { statusCode: 429 }))).toBeUndefined();
        expect(
            await run(Object.assign(new Error('retries exhausted'), {
                lastError: Object.assign(new Error('Overloaded'), { status: 529 }),
            })),
        ).toBeUndefined();
        // No answer at all: it may have been processed, so it is billed.
        expect(await run(new Error('socket hang up'))).toEqual({});
        // A server error or a timeout says nothing of whether it ran: a
        // gateway answers 502/504 after forwarding a billable inference.
        for (const status of [500, 502, 503, 504, 408]) {
            expect(await run(Object.assign(new Error(`HTTP ${status}`), { statusCode: status }))).toEqual({});
        }
    });

    it('never asks the meter for room on behalf of a caller that already aborted', async () => {
        const admit = jest.fn(() => ({ settle: jest.fn() }));
        const caller = new AbortController();
        caller.abort(new Error('caller gave up'));

        await expect(
            runWithUsageMeter({ record: jest.fn(), admit }, async () =>
                wrap(answering({})).doGenerate({ prompt: PROMPT, abortSignal: caller.signal } as any),
            ),
        ).rejects.toThrow('caller gave up');
        expect(admit).not.toHaveBeenCalled();
    });

    it('stops waiting for room when the caller aborts, giving back room granted later', async () => {
        const settle = jest.fn();
        let grant!: (a: any) => void;
        const admit = jest.fn(() => new Promise((resolve) => (grant = resolve)));
        const model = answering({});
        const caller = new AbortController();

        const call = runWithUsageMeter({ record: jest.fn(), admit } as any, async () =>
            wrap(model).doGenerate({ prompt: PROMPT, abortSignal: caller.signal } as any),
        );
        await new Promise((r) => setImmediate(r));
        caller.abort(new Error('caller gave up'));

        await expect(call).rejects.toThrow('caller gave up');
        grant({ settle });
        await new Promise((r) => setImmediate(r));
        expect(model.doGenerate).not.toHaveBeenCalled();
        expect(settle).toHaveBeenCalledWith(undefined);
    });

    it('settles a request aborted after its admission, before it left, as unbilled', async () => {
        const settle = jest.fn();
        const model = answering({});
        model.doGenerate.mockRejectedValue(
            Object.assign(new Error('This operation was aborted'), { name: 'AbortError' }),
        );
        const aborted = new AbortController();
        // The caller gives up once the request is admitted (waiting in the
        // provider's queue): the transport refuses it before sending.
        const admit = () => {
            aborted.abort();
            return { settle };
        };

        await expect(
            runWithUsageMeter(
                { record: jest.fn(), admit },
                async () =>
                    wrap(model).doGenerate({
                        prompt: PROMPT,
                        abortSignal: aborted.signal,
                    } as any),
            ),
        ).rejects.toThrow('aborted');
        expect(settle).toHaveBeenCalledWith(undefined);
    });

    it('holds a request until the meter has room for it', async () => {
        const settle = jest.fn();
        let grant!: (a: any) => void;
        const admit = jest.fn(() => new Promise((resolve) => (grant = resolve)));
        const model = answering({});

        const call = runWithUsageMeter({ record: jest.fn(), admit } as any, async () =>
            wrap(model).doGenerate({ prompt: PROMPT }),
        );
        await new Promise((r) => setImmediate(r));
        expect(model.doGenerate).not.toHaveBeenCalled();

        grant({ settle });
        await call;
        expect(model.doGenerate).toHaveBeenCalledTimes(1);
    });

    it('counts the prompt only inside a run that admits its requests', async () => {
        const admit = jest.fn(() => ({ settle: jest.fn() }));
        await runWithUsageMeter({ record: jest.fn(), admit }, async () =>
            wrap(answering({})).doGenerate({ prompt: PROMPT }),
        );
        expect(admit).toHaveBeenCalledTimes(1);
        expect(estimateMock).toHaveBeenCalledTimes(1);

        estimateMock.mockClear();
        await wrap(answering({})).doGenerate({ prompt: PROMPT });
        await runWithUsageMeter({ record: jest.fn() }, async () =>
            wrap(answering({})).doGenerate({ prompt: PROMPT }),
        );
        expect(estimateMock).not.toHaveBeenCalled();
    });

    it('settles what a failed request was billed when the error carries it', async () => {
        const settle = jest.fn();
        const model = answering({});
        model.doGenerate.mockRejectedValue(
            Object.assign(new Error('no object generated'), {
                usage: { inputTokens: 700, outputTokens: 30 },
            }),
        );

        await expect(
            runWithUsageMeter(
                { record: jest.fn(), admit: () => ({ settle }) },
                async () => wrap(model).doGenerate({ prompt: PROMPT }),
            ),
        ).rejects.toThrow('no object generated');
        expect(settle).toHaveBeenCalledWith(
            expect.objectContaining({ inputTokens: 700, outputTokens: 30 }),
        );
    });

    it('refuses to stream in a run that admits its requests, and streams elsewhere', async () => {
        const model = answering({});
        model.doStream.mockResolvedValue({ stream: 'ok' });

        await expect(
            runWithUsageMeter(
                { record: jest.fn(), admit: () => ({ settle: jest.fn() }) },
                async () => wrap(model).doStream({ prompt: PROMPT }),
            ),
        ).rejects.toThrow(/spend-capped run cannot stream/);
        await expect(
            wrap(model).doStream({ prompt: PROMPT }),
        ).resolves.toEqual({ stream: 'ok' });
    });
});
