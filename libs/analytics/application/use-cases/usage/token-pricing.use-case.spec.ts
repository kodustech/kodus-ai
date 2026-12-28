import axios from 'axios';

import { TokenPricingUseCase } from './token-pricing.use-case';

jest.mock('axios');
const mockedAxios = axios as jest.Mocked<typeof axios>;

const MODELS_DEV_URL = 'https://models.dev/api.json';
const LITELLM_URL =
    'https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json';

/**
 * models.dev fixture — provider-nested, prices in US$ per 1M tokens.
 * kimi-k2.6 is the issue's motivating case: bare id under a provider key.
 */
const modelsDevFixture = {
    'moonshotai': {
        id: 'moonshotai',
        models: {
            'kimi-k2.6': {
                id: 'kimi-k2.6',
                cost: { input: 0.929, output: 3.858 },
            },
        },
    },
    // A deep-pathed model is served by Kodus as `accounts/fireworks/models/<id>`
    // but the catalog only lists the bare `<id>` — the price path must reduce to
    // the bare last segment to avoid a $0.00 under-report.
    'fireworks-ai': {
        id: 'fireworks-ai',
        models: {
            'deepseek-v4-flash-0731': {
                id: 'deepseek-v4-flash-0731',
                cost: { input: 0.13, output: 0.28, cache_read: 0.03 },
            },
        },
    },
    'google': {
        id: 'google',
        models: {
            'gemini-2.5-pro': {
                id: 'gemini-2.5-pro',
                cost: {
                    input: 1.25,
                    output: 10,
                    cache_read: 0.31,
                    tiers: [
                        {
                            input: 2.5,
                            output: 15,
                            cache_read: 0.25,
                            tier: { type: 'context', size: 200_000 },
                        },
                    ],
                    context_over_200k: {
                        input: 2.5,
                        output: 15,
                        cache_read: 0.25,
                    },
                },
            },
        },
    },
    'openrouter': {
        id: 'openrouter',
        models: {
            'shared-model': {
                id: 'shared-model',
                cost: { input: 99, output: 99 },
            },
        },
    },
    'zhipuai': {
        id: 'zhipuai',
        models: {
            'shared-model': {
                id: 'shared-model',
                cost: { input: 1, output: 2 },
            },
        },
    },
    // Multi-tier model: two context breakpoints, each with its own rate.
    'aihubmix': {
        id: 'aihubmix',
        models: {
            'doubao-seed': {
                id: 'doubao-seed',
                cost: {
                    input: 0.48,
                    output: 2,
                    tiers: [
                        {
                            input: 0.72,
                            output: 3,
                            tier: { type: 'context', size: 32_000 },
                        },
                        {
                            input: 1.45,
                            output: 6,
                            tier: { type: 'context', size: 128_000 },
                        },
                    ],
                },
            },
        },
    },
    // A reseller enumerated BEFORE the vendor (`google-vertex` below),
    // exposing the same flagship id with only flat input/output (no tier, no
    // cache). The bare alias must NOT land here — it would strip the tier and
    // cache the vendor entry carries.
    '302ai': {
        id: '302ai',
        models: {
            'gemini-flagship': {
                id: 'gemini-flagship',
                cost: { input: 1.25, output: 10 },
            },
        },
    },
    // Native vendor, enumerated AFTER the reseller: same id, but with the
    // >200k tier and a cache-read rate. Richness must win the bare alias.
    'google-vertex': {
        id: 'google-vertex',
        models: {
            'gemini-flagship': {
                id: 'gemini-flagship',
                cost: {
                    input: 1.25,
                    output: 10,
                    cache_read: 0.31,
                    tiers: [
                        {
                            input: 2.5,
                            output: 15,
                            tier: { type: 'context', size: 200_000 },
                        },
                    ],
                },
            },
        },
    },
};

/** LiteLLM fixture — flat keys, prices already per-token. */
const liteLLMFixture = {
    'legacy-only-model': {
        input_cost_per_token: 3e-6,
        output_cost_per_token: 9e-6,
        litellm_provider: 'legacy',
    },
    'vertex_ai/gemini-1.5-pro-tiered': {
        input_cost_per_token: 1e-6,
        input_cost_per_token_above_200k_tokens: 2e-6,
        output_cost_per_token: 5e-6,
        litellm_provider: 'vertex_ai',
    },
};

const makeCache = () => {
    const store = new Map<string, unknown>();
    return {
        getFromCache: jest.fn(async (key: string) => store.get(key) ?? null),
        addToCache: jest.fn(async (key: string, value: unknown) => {
            store.set(key, value);
        }),
    };
};

const mockCatalogs = (opts?: { modelsDevFails?: boolean }) => {
    mockedAxios.get.mockImplementation(async (url: string) => {
        if (url === MODELS_DEV_URL) {
            if (opts?.modelsDevFails) throw new Error('models.dev down');
            return { data: modelsDevFixture };
        }
        if (url === LITELLM_URL) return { data: liteLLMFixture };
        throw new Error(`Unexpected URL ${url}`);
    });
};

describe('TokenPricingUseCase', () => {
    let useCase: TokenPricingUseCase;
    let cache: ReturnType<typeof makeCache>;

    beforeEach(() => {
        jest.clearAllMocks();
        cache = makeCache();
        useCase = new TokenPricingUseCase(cache as any);
    });

    it('resolves a bare model id against the provider-nested models.dev catalog, converting per-1M to per-token', async () => {
        mockCatalogs();

        const info = await useCase.execute('kimi-k2.6');

        expect(info.pricing.input.default).toBeCloseTo(0.929e-6, 12);
        expect(info.pricing.output.default).toBeCloseTo(3.858e-6, 12);
        expect(info.provider).toBe('moonshotai');
        // The motivating regression: this must never be "unpriced".
        expect(
            info.pricing.input.default > 0 || info.pricing.output.default > 0,
        ).toBe(true);
    });

    it('resolves provider-prefixed queries too', async () => {
        mockCatalogs();

        const info = await useCase.execute('moonshotai/kimi-k2.6');

        expect(info.pricing.input.default).toBeCloseTo(0.929e-6, 12);
    });

    it('prices a DEEP-PATHED Fireworks id via its bare last segment (was $0.00)', async () => {
        mockCatalogs();

        // The exact form deriveTu stores: `gen_ai.response.model.split(':').pop()`
        // of `anthropic_compatible:accounts/fireworks/models/deepseek-v4-flash-0731`.
        // `withoutPrefix` only strips `accounts/`, so this used to miss every
        // catalog key and resolve to all-zero; the bare-segment candidate fixes it.
        const info = await useCase.execute(
            'accounts/fireworks/models/deepseek-v4-flash-0731',
        );

        expect(info.pricing.input.default).toBeCloseTo(0.13e-6, 12);
        expect(info.pricing.output.default).toBeCloseTo(0.28e-6, 12);
        expect(info.pricing.cacheRead.default).toBeCloseTo(0.03e-6, 12);
        expect(
            info.pricing.input.default > 0 || info.pricing.output.default > 0,
        ).toBe(true);
    });

    it('maps models.dev tiers[].tier.size to a tiered per-token rate', async () => {
        mockCatalogs();

        const info = await useCase.execute('gemini-2.5-pro');

        expect(info.pricing.input).toEqual({
            default: 1.25e-6,
            tiers: [{ threshold: 200_000, rate: 2.5e-6 }],
        });
        expect(info.pricing.output.tiers).toEqual([
            { threshold: 200_000, rate: 15e-6 },
        ]);
        expect(info.pricing.cacheRead).toEqual({
            default: 0.31e-6,
            tiers: [{ threshold: 200_000, rate: 0.25e-6 }],
        });
    });

    it('falls back to the LiteLLM catalog for models missing from models.dev', async () => {
        mockCatalogs();

        const info = await useCase.execute('legacy-only-model');

        // LiteLLM prices are already per-token — no conversion.
        expect(info.pricing.input.default).toBe(3e-6);
        expect(info.pricing.output.default).toBe(9e-6);
        expect(info.provider).toBe('legacy');
    });

    it('still prices models when the models.dev fetch fails', async () => {
        mockCatalogs({ modelsDevFails: true });

        const info = await useCase.execute('legacy-only-model');

        expect(info.pricing.input.default).toBe(3e-6);
    });

    it('prefers a native provider over an aggregator for the bare-id alias', async () => {
        mockCatalogs();

        const info = await useCase.execute('shared-model');

        expect(info.provider).toBe('zhipuai');
        expect(info.pricing.input.default).toBeCloseTo(1e-6, 12);
    });

    // Regression: a reseller enumerated first exposed the same flagship id
    // with flat input/output only, and the bare alias landed on it — dropping
    // the >200k tier and the cache-read rate the vendor entry carries.
    it('resolves a flagship to the vendor entry that keeps tier + cache, not a flat reseller listed first', async () => {
        mockCatalogs();

        const info = await useCase.execute('gemini-flagship');

        expect(info.provider).toBe('google-vertex');
        // tier survived
        expect(info.pricing.input.tiers).toEqual([
            { threshold: 200_000, rate: 2.5e-6 },
        ]);
        expect(info.pricing.output.tiers?.[0]?.rate).toBeCloseTo(15e-6, 12);
        // cache rate survived
        expect(info.pricing.cacheRead.default).toBeCloseTo(0.31e-6, 12);
    });

    describe('a model many providers sell at different prices', () => {
        const offer = (id: string, input: number, tiers?: unknown[]) => ({
            id,
            models: {
                'open-model-4.1': {
                    id: 'open-model-4.1',
                    cost: {
                        input,
                        output: input * 4,
                        cache_read: input / 50,
                        ...(tiers ? { tiers } : {}),
                    },
                },
            },
        });
        const offers = [
            offer('cortecs', 0.306),
            offer('opencode', 0.12),
            offer('opencode-go', 0.15, [
                {
                    input: 0.3,
                    output: 1.2,
                    tier: { type: 'context', size: 128_000 },
                },
            ]),
            offer('requesty', 0.5),
            offer('azure', 0.3),
        ];
        const pricingOf = (listed: typeof offers) => {
            mockedAxios.get.mockResolvedValue({
                data: Object.fromEntries(listed.map((o) => [o.id, o])),
            } as any);
            return new TokenPricingUseCase(makeCache() as any);
        };

        it('reads a model named like a built-in property', async () => {
            const named = {
                id: 'shop',
                models: {
                    constructor: {
                        id: 'constructor',
                        cost: { input: 2, output: 4 },
                    },
                },
            };
            const useCase = pricingOf([...offers, named as any]);

            const info = await useCase.execute('constructor');
            expect(info.pricing.input.default).toBeCloseTo(2 / 1e6, 12);
            // The rest of the catalog still loads.
            const other = await useCase.execute('opencode_go/open-model-4.1');
            expect(other.id).toBe('opencode-go/open-model-4.1');
            // Not listed: no price, never the built-in property.
            const missing = await pricingOf(offers).execute('constructor');
            expect(missing.pricing.input.default).toBe(0);
        });

        it.each([
            'opencode_go/open-model-4.1',
            'openai_compatible:opencode_go/open-model-4.1',
        ])('prices %s at the provider it names', async (model) => {
            const info = await pricingOf(offers).execute(model);

            expect(info.id).toBe('opencode-go/open-model-4.1');
            expect(info.pricing.input.default).toBeCloseTo(0.15 / 1e6, 12);
        });

        it.each([
            // Who the customer pays sets the price, not the name of the model.
            ['open-model-4.1', 'opencode-go', 0.15, 'provider'],
            // Not on the seller's list: the best guess for the bare name.
            ['open-model-4.1', 'someone-else', undefined, 'estimated'],
        ])('prices %s sold by %s', async (model, seller, input, basis) => {
            const useCase = pricingOf(offers);
            const info = await useCase.execute(model, undefined, seller);
            const bare = await useCase.execute(model);

            expect(info.basis).toBe(basis);
            expect(info.pricing.input.default).toBeCloseTo(
                input ? input / 1e6 : bare.pricing.input.default,
                12,
            );
        });

        it('lists the tiers under the name the usage was stored with', async () => {
            const tiers = await pricingOf(offers).tieredInputThresholds();

            expect(tiers.get('opencode_go/open-model-4.1')).toEqual([128_000]);
        });

        it('prices the bare name the same whatever order the providers come in', async () => {
            const orders = offers.map((_, i) => [
                ...offers.slice(i),
                ...offers.slice(0, i),
            ]);
            const prices: number[] = [];
            for (const order of orders) {
                const info = await pricingOf(order).execute('open-model-4.1');
                prices.push(info.pricing.input.default);
            }

            // The middle offer: neither the cheapest nor the dearest.
            for (const price of prices) {
                expect(price).toBeCloseTo(0.3 / 1e6, 12);
            }
        });
    });

    describe('how sure a price is', () => {
        const sell = (id: string, models: Record<string, number>) => ({
            id,
            models: Object.fromEntries(
                Object.entries(models).map(([model, input]) => [
                    model,
                    {
                        id: model,
                        cost: { input, output: input * 4, cache_read: 0.01 },
                    },
                ]),
            ),
        });
        const catalog = [
            sell('cheap', {
                'kimi-k9': 0.1,
                'moonshotai/kimi-k9': 0.2,
                'open-7b': 0.1,
                'google/gemma-9': 0.1,
                'same-7b': 1,
                'glm-9': 0.1,
            }),
            sell('dear', {
                'kimi-k9': 9,
                'moonshotai/kimi-k9': 9,
                'open-7b': 9,
                'same-7b': 1,
                'glm-9': 9,
            }),
            sell('alibaba', { 'deepseek-v9': 5, 'glm-9': 7 }),
            sell('other', { 'deepseek-v9': 1 }),
            sell('zhipuai', { 'glm-9': 2 }),
            sell('zai', { 'glm-9': 3 }),
            sell('google', { 'gemma-9': 0 }),
            sell('moonshotai', { 'kimi-k9': 3 }),
            sell('fireworks-ai', { 'accounts/fireworks/models/x-1': 4 }),
            sell('copycat', { 'accounts/fireworks/models/x-1': 8 }),
        ];
        it.each([
            ['kimi-k9', 3, 'maker'],
            ['glm-9', 3, 'maker'],
            // The provider the id names, not a reseller's id that reads alike.
            ['moonshotai/kimi-k9', 3, 'provider'],
            ['accounts/fireworks/models/x-1', 4, 'provider'],
            // Free at its maker, sold elsewhere: still priced.
            ['google/gemma-9', 0.1, 'maker'],
            ['same-7b', 1, 'maker'],
            ['open-7b', 9, 'estimated'],
            // A big provider reselling another maker's model is a reseller.
            ['deepseek-v9', 5, 'estimated'],
            // Only a variant is listed.
            ['open-7', 0.1, 'estimated'],
        ])('%s costs %d, %s', async (model, input, basis) => {
            for (const listed of [catalog, [...catalog].reverse()]) {
                mockedAxios.get.mockResolvedValue({
                    data: Object.fromEntries(listed.map((p) => [p.id, p])),
                } as any);
                const info = await new TokenPricingUseCase(
                    makeCache() as any,
                ).execute(model);
                expect(info.pricing.input.default).toBeCloseTo(input / 1e6, 12);
                expect(info.basis).toBe(basis);
            }
        });
    });

    describe('a price the catalogs only half know', () => {
        const priced = (dev: object, litellm: object) => {
            mockedAxios.get.mockImplementation(async (url: string) => ({
                data: url === MODELS_DEV_URL ? dev : litellm,
            }));
            return new TokenPricingUseCase(makeCache() as any);
        };
        const sells = (id: string, cost: object) => ({
            [id]: { id, models: { m: { id: 'claude-old', cost } } },
        });

        it('takes the maker price LiteLLM keeps over a reseller', async () => {
            const info = await priced(
                {
                    ...sells('shop-a', { input: 5, output: 20 }),
                    ...sells('shop-b', { input: 6, output: 20 }),
                },
                {
                    'claude-old': {
                        litellm_provider: 'anthropic',
                        input_cost_per_token: 3e-6,
                        output_cost_per_token: 15e-6,
                    },
                },
            ).execute('claude-old');

            expect(info.basis).toBe('maker');
            expect(info.pricing.input.default).toBe(3e-6);
        });

        it('bills the cache as input when the seller lists no price for it', async () => {
            const info = await priced(
                sells('shop-a', { input: 5, output: 20 }),
                {},
            ).execute('claude-old', undefined, 'shop-a');

            expect(info.pricing.cacheRead.default).toBeCloseTo(5e-6, 12);
            expect(info.pricing.cacheWrite.default).toBeCloseTo(5e-6, 12);
        });
    });

    it('returns all-zero pricing for an unknown model', async () => {
        mockCatalogs();

        const info = await useCase.execute('does-not-exist-anywhere');

        expect(info.pricing.input.default).toBe(0);
        expect(info.pricing.output.default).toBe(0);
    });

    // Fix A: last-known-good — a fetch failure AFTER a prior successful fetch
    // (i.e. the cache expired and the upstream blipped) must keep pricing from
    // the in-memory copy, not degrade every priced model to $0.
    it('serves the last-known-good catalog when models.dev fails after cache expiry', async () => {
        mockCatalogs();
        const first = await useCase.execute('kimi-k2.6');
        expect(first.pricing.input.default).toBeCloseTo(0.929e-6, 12);

        // Cache now misses (24h TTL elapsed) AND the upstream is down.
        cache.getFromCache.mockResolvedValue(null);
        mockedAxios.get.mockImplementation(async (url: string) => {
            if (url === MODELS_DEV_URL) throw new Error('models.dev down');
            if (url === LITELLM_URL) return { data: liteLLMFixture };
            throw new Error(`Unexpected URL ${url}`);
        });

        const second = await useCase.execute('kimi-k2.6');
        // Still priced from the last-known-good, not unpriced.
        expect(second.pricing.input.default).toBeCloseTo(0.929e-6, 12);
    });

    // Fix B: the prefix fallback must NOT price a bare family stem with no
    // version signal — `gemini` would otherwise land on the shortest `gemini-*`
    // variant and show a wrong number. Unpriced (all-zero) is the correct,
    // overridable outcome.
    it('does NOT price a bare family stem (no version) via the prefix fallback', async () => {
        mockCatalogs();

        const info = await useCase.execute('gemini');

        expect(info.pricing.input.default).toBe(0);
        expect(info.pricing.output.default).toBe(0);
    });

    // Fix B: a SPECIFIC versioned id still resolves via the prefix fallback —
    // `deepseek-v4-flash` (a real BYOK config id) lands on the catalog's
    // `deepseek-v4-flash-0731`. The digit in the query is the version signal.
    it('still prices a versioned id missing its suffix via the prefix fallback', async () => {
        mockCatalogs();

        const info = await useCase.execute('deepseek-v4-flash');

        expect(info.pricing.input.default).toBeCloseTo(0.13e-6, 12);
        expect(info.pricing.output.default).toBeCloseTo(0.28e-6, 12);
    });

    it('fetches each catalog at most once thanks to the cache', async () => {
        mockCatalogs();

        await useCase.execute('kimi-k2.6');
        await useCase.execute('gemini-2.5-pro');
        await useCase.executeMany(['kimi-k2.6', 'legacy-only-model']);

        const urls = mockedAxios.get.mock.calls.map((c) => c[0]);
        expect(urls.filter((u) => u === MODELS_DEV_URL)).toHaveLength(1);
        expect(urls.filter((u) => u === LITELLM_URL)).toHaveLength(1);
    });

    it('fetches each catalog once for callers that miss the cache together', async () => {
        mockCatalogs();

        // Before the first fetch lands: many scans starting at once.
        await Promise.all(
            Array.from({ length: 50 }, (_, i) =>
                useCase.execute(i % 2 ? 'kimi-k2.6' : 'legacy-only-model'),
            ),
        );

        const urls = mockedAxios.get.mock.calls.map((c) => c[0]);
        expect(urls.filter((u) => u === MODELS_DEV_URL)).toHaveLength(1);
        expect(urls.filter((u) => u === LITELLM_URL)).toHaveLength(1);
    });

    it('fetches again after a fetch that failed, instead of holding its failure', async () => {
        mockCatalogs({ modelsDevFails: true });
        await Promise.all(
            [useCase.getModelsDevCatalog(), useCase.getModelsDevCatalog()].map(
                (p) => p.catch(() => undefined),
            ),
        );
        mockCatalogs();

        await expect(useCase.getModelsDevCatalog()).resolves.toBeDefined();
        const urls = mockedAxios.get.mock.calls.map((c) => c[0]);
        expect(urls.filter((u) => u === MODELS_DEV_URL)).toHaveLength(2);
    });

    describe('tieredInputThresholds', () => {
        it('includes tiered models from both catalogs under every canonical name', async () => {
            mockCatalogs();

            const thresholds = await useCase.tieredInputThresholds();

            // models.dev tier (per-model size), bare and prefixed forms.
            expect(thresholds.get('gemini-2.5-pro')).toEqual([200_000]);
            expect(thresholds.get('google/gemini-2.5-pro')).toEqual([200_000]);
            // LiteLLM *_above_200k_tokens tier.
            expect(thresholds.get('gemini-1.5-pro-tiered')).toEqual([200_000]);
            expect(thresholds.get('vertex_ai/gemini-1.5-pro-tiered')).toEqual([
                200_000,
            ]);
            // Non-tiered models are absent.
            expect(thresholds.has('kimi-k2.6')).toBe(false);
        });

        it('carries every breakpoint for a multi-tier model, sorted', async () => {
            mockCatalogs();

            const thresholds = await useCase.tieredInputThresholds();

            // Doubao-style: two context breakpoints (32K + 128K).
            expect(thresholds.get('doubao-seed')).toEqual([32_000, 128_000]);
        });
    });

    it('builds a per-token tier list for a multi-tier (Doubao-style) model', async () => {
        mockCatalogs();

        const info = await useCase.execute('doubao-seed');

        expect(info.pricing.input.default).toBeCloseTo(0.48e-6, 12);
        const tiers = info.pricing.input.tiers!;
        expect(tiers).toHaveLength(2);
        expect(tiers[0].threshold).toBe(32_000);
        expect(tiers[0].rate).toBeCloseTo(0.72e-6, 12);
        expect(tiers[1].threshold).toBe(128_000);
        expect(tiers[1].rate).toBeCloseTo(1.45e-6, 12);
    });
});
