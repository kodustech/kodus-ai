import { createLogger } from '@libs/core/log/logger';
import { canonicalModelId } from '@libs/common/utils/canonical-model';
import { Injectable } from '@nestjs/common';
import axios from 'axios';

import { CacheService } from '@libs/core/cache/cache.service';

const MODELS_DEV_URL = 'https://models.dev/api.json';
// v2: bare names carry how sure their price is.
const MODELS_DEV_CACHE_KEY = 'token-pricing:modelsdev:v2';
const LITELLM_PRICING_URL =
    'https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json';
const LITELLM_CACHE_KEY = 'token-pricing:litellm-normalized:v2';
// cache-manager v7 expects TTL in milliseconds.
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 15_000;
// Hard cap on a pricing-catalog response. Both catalogs are a few MB; 64MB is
// generous headroom while still blocking a memory-exhaustion payload.
const MAX_CATALOG_BYTES = 64 * 1024 * 1024;

/** models.dev prices are US$ per 1M tokens; we store per-token. */
const PER_MILLION = 1_000_000;

/**
 * The token threshold encoded in the LiteLLM catalog's `*_above_200k_tokens`
 * field names and models.dev's `context_over_200k` object. models.dev's
 * `tiers[].tier.size` carries an explicit per-model breakpoint, which takes
 * precedence when present.
 */
const TIER_THRESHOLD_200K = 200_000;

/**
 * Known first-party vendor ids on models.dev. Used only as a tiebreak when two
 * providers expose the same bare model id and the richness signal (below)
 * can't separate them — an incomplete list is safe because it never overrides
 * a richer entry. models.dev has ~50 providers (many resellers: 302ai, venice,
 * helicone, openrouter, …); blocklisting them is whack-a-mole, so we prefer the
 * authoritative entry by its data instead.
 */
const NATIVE_PROVIDERS = new Set([
    'openai',
    'anthropic',
    'google',
    'google-vertex',
    'google-ai-studio',
    'moonshotai',
    'zhipuai',
    'zai',
    'minimax',
    'deepseek',
    'xai',
    'alibaba',
    'mistral',
    'meta',
    'meta-llama',
    'cohere',
    'amazon-bedrock',
]);

/**
 * Who makes a model, by the family its id starts with. A native provider also
 * resells other makers' models, so "native" alone does not make its price the
 * maker's. The first one listed bills in US$ worldwide.
 */
const MAKERS: Array<[RegExp, string[]]> = [
    [/^claude/, ['anthropic']],
    [/^(gpt|o\d|codex|chatgpt)/, ['openai']],
    [/^gemini/, ['google', 'google-vertex', 'google-ai-studio', 'vertex_ai']],
    [/^kimi/, ['moonshotai', 'moonshot']],
    [/^glm/, ['zai', 'zhipuai']],
    [/^deepseek/, ['deepseek']],
    [/^grok/, ['xai']],
    [/^(mistral|codestral|devstral|magistral|ministral|pixtral)/, ['mistral']],
    [/^(qwen|qwq)/, ['alibaba']],
    [/^minimax/, ['minimax']],
    [/^command/, ['cohere']],
    [/^muse/, ['meta']],
    [/^mimo/, ['xiaomi']],
];

const makersOf = (modelId: string): string[] => {
    const id = modelId.toLowerCase().split('/').pop()!;
    // gpt-oss is open weights: OpenAI does not sell it, resellers do.
    if (id.startsWith('gpt-oss')) return [];
    return MAKERS.find(([family]) => family.test(id))?.[1] ?? [];
};

/**
 * How sure a catalog price is for the model asked:
 * - `provider`: the id names the provider, and this is that provider's price;
 * - `maker`: no provider named; the maker's price, or the one every seller asks;
 * - `estimated`: sellers disagree and none is known to be the customer's, or
 *   only a close variant of the model is listed.
 */
export type PriceBasis = 'provider' | 'maker' | 'estimated';

type ModelsDevCostTier = {
    input?: number;
    output?: number;
    cache_read?: number;
    cache_write?: number;
    tier?: { type?: string; size?: number };
};

type ModelsDevCost = {
    input?: number;
    output?: number;
    cache_read?: number;
    cache_write?: number;
    reasoning?: number;
    tiers?: ModelsDevCostTier[];
    context_over_200k?: {
        input?: number;
        output?: number;
        cache_read?: number;
        cache_write?: number;
    };
};

type ModelsDevModel = {
    id?: string;
    cost?: ModelsDevCost;
};

type ModelsDevProvider = {
    id?: string;
    models?: Record<string, ModelsDevModel>;
};

type LiteLLMModel = {
    input_cost_per_token?: number;
    input_cost_per_token_above_200k_tokens?: number;
    output_cost_per_token?: number;
    output_cost_per_token_above_200k_tokens?: number;
    cache_read_input_token_cost?: number;
    cache_read_input_token_cost_above_200k_tokens?: number;
    cache_creation_input_token_cost?: number;
    cache_creation_input_token_cost_above_200k_tokens?: number;
    litellm_provider?: string;
    mode?: string;
};

/**
 * Per-token rate with optional context tiers, sorted ascending by threshold.
 * A call whose input exceeds `tiers[k].threshold` (and no higher one) bills
 * entirely at `tiers[k].rate`; at or below the first threshold, `default`.
 * Per-request-total tiering (Gemini/Doubao), not graduated. Most models have
 * one tier; a few (Doubao) have several.
 */
export type TokenPrice = {
    default: number;
    tiers?: Array<{ threshold: number; rate: number }>;
};

/**
 * Normalized pricing for a single model. Prices are per-token, NOT per
 * million. Callers that render "$X per 1M" must multiply by 1e6.
 *
 * `prompt`/`completion`/`internal_reasoning` are kept as flat scalars for
 * backward compatibility with existing UI consumers; they mirror the
 * `default` tier of input/output. Cost calculations should prefer the rich
 * input/output/cacheRead/cacheWrite shape.
 */
export type ModelPricingInfo = {
    id: string;
    provider?: string;
    basis: PriceBasis;
    pricing: {
        input: TokenPrice;
        output: TokenPrice;
        cacheRead: TokenPrice;
        cacheWrite: TokenPrice;
        prompt: number;
        completion: number;
        internal_reasoning: number;
    };
};

/**
 * Source-agnostic catalog entry, already converted to per-token rates. Both
 * the models.dev and LiteLLM payloads normalize into this at fetch time (the
 * normalized form is what gets cached), so lookup and pricing logic never
 * touch source-specific field names or units again.
 */
export type CatalogEntry = {
    provider?: string;
    input: TokenPrice;
    output: TokenPrice;
    cacheRead: TokenPrice;
    cacheWrite: TokenPrice;
    /** Per-token reasoning rate when the source prices it separately. */
    reasoning?: number;
    /** Set on an entry filed under a bare model name; absent = 'provider'. */
    basis?: Exclude<PriceBasis, 'provider'>;
};

export type PricingCatalog = Record<string, CatalogEntry>;

@Injectable()
export class TokenPricingUseCase {
    private readonly logger = createLogger(TokenPricingUseCase.name);

    // Last successfully-fetched + normalized catalog per source, kept in-memory
    // so a fetch failure RIGHT at cache expiry serves the last-known-good instead
    // of degrading the whole read to "unpriced" (and re-hitting the network on
    // every request until the upstream recovers). Repopulated on the next OK
    // fetch; lost on restart (the first successful fetch refills it).
    private lastGoodModelsDev?: PricingCatalog;
    private lastGoodLiteLLM?: PricingCatalog;

    // One fetch per source at a time: callers that miss the cache while it is
    // in flight wait for it. Without this, every call that starts before the
    // first fetch lands (and every one at each expiry) downloads and parses
    // the multi-MB catalog itself: 1,000 deep scans starting together fetched
    // it ~1,000 times and ~2,700 of those fetches timed out (2026-12-21,
    // evals/security-scan/load.js).
    private readonly inFlight = new Map<string, Promise<PricingCatalog>>();

    private once(
        key: string,
        load: () => Promise<PricingCatalog>,
    ): Promise<PricingCatalog> {
        const pending = this.inFlight.get(key);
        if (pending) return pending;
        const started = load().finally(() => this.inFlight.delete(key));
        this.inFlight.set(key, started);
        return started;
    }

    constructor(private readonly cacheService: CacheService) {}

    async execute(
        model: string,
        provider?: string,
        /** Who sells it to the customer (models.dev id): its price comes first. */
        seller?: string,
    ): Promise<ModelPricingInfo> {
        try {
            const own = seller && (await this.sellerPrice(model, seller));
            if (own) return own;
            return await this.getModelInfo(model, provider);
        } catch (error) {
            this.logger.error({
                message: 'Error fetching token pricing',
                error,
                context: TokenPricingUseCase.name,
                metadata: { model, provider },
            });
            return this.emptyPricing(model, provider);
        }
    }

    /**
     * Batch variant: resolve many models in one call. The catalogs are cached,
     * so this fetches each source at most once regardless of model count —
     * collapsing the screen's per-model N+1 into a single request.
     */
    async executeMany(
        models: string[],
        provider?: string,
    ): Promise<Record<string, ModelPricingInfo>> {
        const unique = Array.from(
            new Set(models.map((m) => m?.trim()).filter(Boolean)),
        );
        const entries = await Promise.all(
            unique.map(
                async (model) =>
                    [model, await this.execute(model, provider)] as const,
            ),
        );
        return Object.fromEntries(entries);
    }

    /**
     * Canonical model name → its sorted INPUT tier breakpoints. The Token
     * Usage read buckets each call by which of these thresholds its input
     * exceeds, without a per-request DB scan to discover the models present.
     * A model with N input tiers maps to N thresholds (Doubao: [32000,
     * 128000]); a flat model is absent. Catalogs are cached (24h) → near-free.
     *
     * Keys are canonicalized the same way the write path stores
     * `attributes.tu.model` (strip provider prefix, keep the last id segment),
     * so `vertex_ai/gemini-2.5-pro` and a bare `gemini-2.5-pro` both collapse to
     * the stored name and match in the aggregation's `$switch`.
     */
    async tieredInputThresholds(): Promise<Map<string, number[]>> {
        const out = new Map<string, number[]>();
        // Fallback first, primary second — primary wins on key collisions.
        // Each fetch is guarded: this feeds the Token Usage READ (every
        // summary/overview call), so a catalog outage must degrade to "no
        // tiers" (everything priced at default), never fail the whole read.
        const catalogs: PricingCatalog[] = [];
        for (const [source, getCatalog] of [
            ['litellm', () => this.getLiteLLMCatalog()],
            ['models.dev', () => this.getModelsDevCatalog()],
        ] as const) {
            try {
                catalogs.push(await getCatalog());
            } catch (error) {
                this.logger.warn({
                    message: 'Tier-threshold catalog fetch failed',
                    error,
                    context: TokenPricingUseCase.name,
                    metadata: { source },
                });
            }
        }
        for (const catalog of catalogs) {
            for (const [key, entry] of Object.entries(catalog)) {
                const tiers = entry.input.tiers;
                if (!tiers?.length) continue;
                const thresholds = tiers.map((t) => t.threshold);
                for (const name of this.canonicalNames(key)) {
                    out.set(name, thresholds);
                }
            }
        }
        return out;
    }

    /**
     * Every form a catalog key can appear as in `attributes.tu.model`, so the
     * read-time tier `$switch` matches however the id was stored.
     *
     * The write path (deriveTu) stores `canonicalModelId(gen_ai.response.model)`
     * — it strips a `provider:` prefix and a Bedrock `:<version>` suffix, but KEEPS
     * a `provider/` one. So a stored id may be the canonical key
     * (`vertex_ai/gemini-2.5-pro`) OR the fully bare last segment
     * (`gemini-2.5-pro`). Emitting only the bare form (as a previous version did)
     * missed slash-prefixed ids and under-reported their tiered cost — so emit BOTH.
     */
    private canonicalNames(key: string): string[] {
        const colonStripped = canonicalModelId(key);
        const bare = colonStripped.split('/').pop()!;
        if (colonStripped === bare) return [colonStripped];
        // A gateway writes `opencode_go/x` where models.dev lists `opencode-go/x`.
        const slash = colonStripped.indexOf('/');
        const underscored =
            colonStripped.slice(0, slash).replaceAll('-', '_') +
            colonStripped.slice(slash);
        return [...new Set([colonStripped, underscored, bare])];
    }

    /**
     * Primary catalog (models.dev), flattened from its provider-nested shape
     * into `provider/model` keys plus bare-id aliases, normalized to per-token
     * rates. Cached post-normalization.
     */
    async getModelsDevCatalog(): Promise<PricingCatalog> {
        const cached =
            await this.cacheService.getFromCache<PricingCatalog>(
                MODELS_DEV_CACHE_KEY,
            );
        if (cached) return cached;
        return this.once(MODELS_DEV_CACHE_KEY, () => this.loadModelsDev());
    }

    private async loadModelsDev(): Promise<PricingCatalog> {
        try {
            const raw =
                await this.fetchJson<Record<string, ModelsDevProvider>>(
                    MODELS_DEV_URL,
                );
            const catalog = this.flattenModelsDev(raw);
            await this.cacheService.addToCache(
                MODELS_DEV_CACHE_KEY,
                catalog,
                CACHE_TTL_MS,
            );
            this.lastGoodModelsDev = catalog;
            return catalog;
        } catch (error) {
            // Serve the last-known-good rather than let a transient upstream blip
            // at cache expiry turn every priced model into "unpriced".
            if (this.lastGoodModelsDev) {
                this.logger.warn({
                    message:
                        'models.dev fetch failed; serving last-known-good catalog',
                    error,
                    context: TokenPricingUseCase.name,
                });
                return this.lastGoodModelsDev;
            }
            throw error;
        }
    }

    /** Secondary catalog (LiteLLM), kept as a fallback during the cutover. */
    async getLiteLLMCatalog(): Promise<PricingCatalog> {
        const cached =
            await this.cacheService.getFromCache<PricingCatalog>(
                LITELLM_CACHE_KEY,
            );
        if (cached) return cached;
        return this.once(LITELLM_CACHE_KEY, () => this.loadLiteLLM());
    }

    private async loadLiteLLM(): Promise<PricingCatalog> {
        try {
            const raw =
                await this.fetchJson<Record<string, LiteLLMModel>>(
                    LITELLM_PRICING_URL,
                );
            const catalog: PricingCatalog = {};
            for (const [key, entry] of Object.entries(raw)) {
                if (!entry || typeof entry !== 'object') continue;
                const priced = this.fromLiteLLM(entry);
                catalog[key] = key.includes('/')
                    ? priced
                    : {
                          ...priced,
                          basis: makersOf(key).includes(priced.provider ?? '')
                              ? 'maker'
                              : 'estimated',
                      };
            }
            await this.cacheService.addToCache(
                LITELLM_CACHE_KEY,
                catalog,
                CACHE_TTL_MS,
            );
            this.lastGoodLiteLLM = catalog;
            return catalog;
        } catch (error) {
            if (this.lastGoodLiteLLM) {
                this.logger.warn({
                    message:
                        'LiteLLM fetch failed; serving last-known-good catalog',
                    error,
                    context: TokenPricingUseCase.name,
                });
                return this.lastGoodLiteLLM;
            }
            throw error;
        }
    }

    private async fetchJson<T>(url: string): Promise<T> {
        const response = await axios.get<unknown>(url, {
            timeout: FETCH_TIMEOUT_MS,
            responseType: 'json',
            // Bound the response so a compromised/oversized upstream can't
            // exhaust the process memory (models.dev ~2MB, LiteLLM ~1MB today).
            maxContentLength: MAX_CATALOG_BYTES,
            maxBodyLength: MAX_CATALOG_BYTES,
        });
        const parsed =
            typeof response.data === 'string'
                ? (JSON.parse(response.data) as T)
                : (response.data as T);
        if (!parsed || typeof parsed !== 'object') {
            throw new Error(`Invalid pricing payload from ${url}`);
        }
        return parsed;
    }

    private flattenModelsDev(
        raw: Record<string, ModelsDevProvider>,
    ): PricingCatalog {
        const catalog: PricingCatalog = {};
        const offers = new Map<string, CatalogEntry[]>();

        for (const [providerKey, provider] of Object.entries(raw)) {
            const providerId = (provider?.id ?? providerKey).toLowerCase();
            const models = provider?.models;
            if (!models || typeof models !== 'object') continue;

            for (const [modelKey, model] of Object.entries(models)) {
                const modelId = (model?.id ?? modelKey).toLowerCase();
                const entry = this.fromModelsDev(model?.cost, providerId);
                catalog[`${providerId}/${modelId}`] = entry;

                // Fireworks' ids carry its account: `accounts/fireworks/…`
                // names the provider, whatever else lists it.
                if (
                    providerId === 'fireworks-ai' &&
                    modelId.startsWith('accounts/fireworks/')
                ) {
                    catalog[modelId] = entry;
                }

                const listed = offers.get(modelId);
                if (listed) listed.push(entry);
                else offers.set(modelId, [entry]);
            }
        }
        for (const [modelId, entries] of offers) {
            // An id may itself read as `provider/model` (`moonshotai/kimi-k3`,
            // listed by resellers): that provider's own entry stands, unless
            // it has no price (Google lists Gemma as free, sold elsewhere).
            const own = Object.hasOwn(catalog, modelId)
                ? catalog[modelId]
                : undefined;
            if (!own?.input.default && !own?.output.default) {
                catalog[modelId] = this.bareOffer(modelId, entries);
            }
        }
        return catalog;
    }

    /**
     * Ranks an offer for the bare-id alias by (priced, rich, native), most
     * significant first. "Rich" = carries tier/cache/reasoning metadata, which
     * only the authoritative vendor entry does — a reseller mirroring the list
     * input/output price strips those. So `gemini-2.5-pro` resolves to Google's
     * tiered entry, not 302ai's flat one, and cache-priced models keep their
     * cache rate. `native` is a weak tiebreak (see NATIVE_PROVIDERS).
     */
    private aliasRank(entry: CatalogEntry): number {
        const priced = entry.input.default > 0 || entry.output.default > 0;
        const rich =
            !!entry.input.tiers?.length ||
            !!entry.output.tiers?.length ||
            entry.cacheRead.default > 0 ||
            entry.cacheWrite.default > 0 ||
            entry.reasoning !== undefined;
        const native = NATIVE_PROVIDERS.has(entry.provider ?? '');
        return (priced ? 4 : 0) + (rich ? 2 : 0) + (native ? 1 : 0);
    }

    /**
     * The entry a bare model id is priced at. Highest rank wins. Among equals
     * (an open model dozens of resellers sell, at prices up to 10x apart) it
     * is the middle offer by price: models.dev reorders its providers between
     * fetches, so taking the first one changed a model's price on its own.
     * The maker's offer, when it is among those equals, comes before that.
     */
    private bareOffer(modelId: string, entries: CatalogEntry[]): CatalogEntry {
        const top = Math.max(...entries.map((e) => this.aliasRank(e)));
        const rates = (e: CatalogEntry) => [
            e.input.default + e.output.default,
            e.input.default,
            e.cacheRead.default,
            e.cacheWrite.default,
        ];
        const equals = entries
            .filter((e) => this.aliasRank(e) === top)
            .sort((a, b) => {
                const other = rates(b);
                const diff = rates(a)
                    .map((rate, i) => rate - other[i])
                    .find((d) => d !== 0);
                return (
                    diff ?? ((a.provider ?? '') < (b.provider ?? '') ? -1 : 1)
                );
            });
        const makers = makersOf(modelId);
        const maker = makers
            .map((id) => equals.find((e) => e.provider === id))
            .find(Boolean);
        const offer = maker ?? equals[Math.floor(equals.length / 2)];
        const price = (e: CatalogEntry) =>
            JSON.stringify([e.input, e.output, e.cacheRead, e.cacheWrite]);
        const agreed = entries
            .filter((e) => e.input.default > 0 || e.output.default > 0)
            .every((e) => price(e) === price(offer));
        return { ...offer, basis: maker || agreed ? 'maker' : 'estimated' };
    }

    private fromModelsDev(
        cost: ModelsDevCost | undefined,
        provider: string,
    ): CatalogEntry {
        const perToken = (perMillion?: number): number | undefined =>
            typeof perMillion === 'number'
                ? perMillion / PER_MILLION
                : undefined;

        // Every context breakpoint (models.dev usually one, Doubao two). The
        // legacy `context_over_200k` object is treated as a synthetic 200k
        // tier when no explicit `tiers` list is present.
        const rawTiers = (cost?.tiers ?? []).filter(
            (t) =>
                (t?.tier?.type ?? 'context') === 'context' &&
                typeof t?.tier?.size === 'number',
        );
        const contextTiers: Array<ModelsDevCostTier & { size: number }> =
            rawTiers.length
                ? rawTiers.map((t) => ({ ...t, size: t.tier!.size! }))
                : cost?.context_over_200k
                  ? [{ ...cost.context_over_200k, size: TIER_THRESHOLD_200K }]
                  : [];

        // Per-token tier list for one cost field (input/output/cache_*),
        // keeping only breakpoints that price that field.
        const tiersFor = (
            key: 'input' | 'output' | 'cache_read' | 'cache_write',
        ) =>
            contextTiers
                .filter((t) => typeof t[key] === 'number')
                .map((t) => ({
                    threshold: t.size,
                    rate: perToken(t[key])!,
                }));

        return {
            provider,
            input: this.toTokenPrice(perToken(cost?.input), tiersFor('input')),
            output: this.toTokenPrice(
                perToken(cost?.output),
                tiersFor('output'),
            ),
            cacheRead: this.toTokenPrice(
                perToken(cost?.cache_read),
                tiersFor('cache_read'),
            ),
            cacheWrite: this.toTokenPrice(
                perToken(cost?.cache_write),
                tiersFor('cache_write'),
            ),
            ...(typeof cost?.reasoning === 'number'
                ? { reasoning: cost.reasoning / PER_MILLION }
                : {}),
        };
    }

    private fromLiteLLM(entry: LiteLLMModel): CatalogEntry {
        const tier = (rate?: number) =>
            typeof rate === 'number'
                ? [{ threshold: TIER_THRESHOLD_200K, rate }]
                : undefined;
        return {
            provider: entry.litellm_provider,
            input: this.toTokenPrice(
                entry.input_cost_per_token,
                tier(entry.input_cost_per_token_above_200k_tokens),
            ),
            output: this.toTokenPrice(
                entry.output_cost_per_token,
                tier(entry.output_cost_per_token_above_200k_tokens),
            ),
            cacheRead: this.toTokenPrice(
                entry.cache_read_input_token_cost,
                tier(entry.cache_read_input_token_cost_above_200k_tokens),
            ),
            cacheWrite: this.toTokenPrice(
                entry.cache_creation_input_token_cost,
                tier(entry.cache_creation_input_token_cost_above_200k_tokens),
            ),
        };
    }

    private async getModelInfo(
        model: string,
        provider?: string,
    ): Promise<ModelPricingInfo> {
        // models.dev is the source of truth; LiteLLM stays as a fallback so
        // nothing it priced regresses during the cutover. Each source failing
        // to fetch is non-fatal as long as the other resolves the model.
        const primary = await this.lookupIn(
            () => this.getModelsDevCatalog(),
            'models.dev',
            model,
            provider,
        );
        let match = primary;
        // models.dev drops a maker's older ids that resellers keep: the
        // maker's own price in LiteLLM beats the middle reseller.
        if (!primary || primary.data.basis === 'estimated') {
            const fallback = await this.lookupIn(
                () => this.getLiteLLMCatalog(),
                'litellm',
                model,
                provider,
            );
            const priced =
                !!fallback?.data.input.default ||
                !!fallback?.data.output.default;
            if (!primary || (priced && fallback?.data.basis === 'maker'))
                match = fallback;
        }

        if (!match) {
            this.logger.warn({
                message: 'Model not found in pricing catalogs',
                context: TokenPricingUseCase.name,
                metadata: { model, provider },
            });
            return this.emptyPricing(model, provider);
        }

        return this.toPricingInfo(match.id, match.data, provider);
    }

    private async sellerPrice(
        model: string,
        seller: string,
    ): Promise<ModelPricingInfo | null> {
        // An outage is reported by the lookup that follows.
        const catalog = await this.getModelsDevCatalog().catch(() => null);
        const id = `${seller}/${model.trim().toLowerCase()}`;
        const entry = catalog?.[id];
        if (!entry?.input.default && !entry?.output.default) return null;
        // A seller that lists no price for the cache bills it as input: at 0,
        // most of a review's tokens would look free.
        const orInput = (rate: TokenPrice) =>
            rate.default > 0 ? rate : entry.input;
        return this.toPricingInfo(id, {
            ...entry,
            cacheRead: orInput(entry.cacheRead),
            cacheWrite: orInput(entry.cacheWrite),
        });
    }

    private async lookupIn(
        getCatalog: () => Promise<PricingCatalog>,
        source: string,
        model: string,
        provider?: string,
    ): Promise<{ id: string; data: CatalogEntry } | null> {
        let catalog: PricingCatalog;
        try {
            catalog = await getCatalog();
        } catch (error) {
            this.logger.warn({
                message: 'Pricing catalog fetch failed',
                error,
                context: TokenPricingUseCase.name,
                metadata: { source, model },
            });
            return null;
        }
        return this.lookupModel(catalog, model, provider);
    }

    /**
     * Catalog keys are either the bare model id (`kimi-k2.6`) or
     * provider-prefixed (`moonshotai/kimi-k2.6`, `vertex_ai/gemini-...`). We
     * try exact match, then the unprefixed variant, then the BARE last segment,
     * then provider-prefixed variants, then a best-effort prefix search (on the
     * full key AND its last segment) so versioned or provider-nested ids still
     * resolve.
     *
     * The bare-last-segment candidate is what prices DEEP-PATHED ids like
     * Fireworks' `accounts/fireworks/models/deepseek-v4-flash-0731`:
     * `withoutPrefix` only strips the FIRST segment (`accounts/`), leaving a
     * 3-segment path that matches no catalog key, so before this the model
     * resolved to $0.00 even though the catalog prices it under the bare id
     * `deepseek-v4-flash-0731`. This mirrors the write-side `canonicalNames`,
     * which already emits the bare form — the price path just wasn't. Kept LAST
     * so a provider-prefixed exact match still wins over the bare alias.
     */
    private lookupModel(
        catalog: PricingCatalog,
        model: string,
        provider?: string,
    ): { id: string; data: CatalogEntry } | null {
        if (!model) return null;

        const normalized = model.trim();
        const lowered = normalized.toLowerCase();
        // Provider separator may be ':' (Kodus internal BYOK format —
        // resolveModelName in observability.service.ts) or '/' (LiteLLM /
        // OpenRouter). Only normalize ':' when it precedes any '/', so
        // suffixes like OpenRouter's ':free' stay intact.
        const colonNormalized = /^[^:/]+:/.test(lowered)
            ? lowered.replace(':', '/')
            : lowered;
        const withoutPrefix = colonNormalized.includes('/')
            ? colonNormalized.split('/').slice(1).join('/')
            : colonNormalized;
        // The bare last segment (`accounts/fireworks/models/X` → `X`) — the form
        // a deep-pathed provider id shares with the catalog's bare alias.
        const bareLastSegment = colonNormalized.split('/').pop()!;

        // models.dev writes provider ids with dashes; gateways (LiteLLM) name
        // the same provider with underscores: `opencode_go/x`. Without this the
        // named provider is missed and the bare id takes another one's price.
        const dashedProvider = (id: string) => {
            const slash = id.indexOf('/');
            return slash < 0
                ? id
                : id.slice(0, slash).replaceAll('_', '-') + id.slice(slash);
        };

        const direct = [
            normalized,
            lowered,
            colonNormalized,
            dashedProvider(colonNormalized),
            withoutPrefix,
            dashedProvider(withoutPrefix),
            bareLastSegment,
        ];
        for (const key of direct) {
            if (Object.hasOwn(catalog, key))
                return { id: key, data: catalog[key] };
        }

        if (provider) {
            const providerLower = provider.toLowerCase();
            const providerVariants = [
                providerLower,
                // LiteLLM uses `vertex_ai`, models.dev `google-vertex`; our
                // BYOK enum uses `google-vertex`.
                providerLower.replace('google-vertex', 'vertex_ai'),
                providerLower.replace('google-gemini', 'gemini'),
                providerLower.replace('google-gemini', 'google'),
            ];
            for (const prov of providerVariants) {
                for (const key of direct) {
                    const candidate = `${prov}/${key}`;
                    if (Object.hasOwn(catalog, candidate)) {
                        return { id: candidate, data: catalog[candidate] };
                    }
                }
            }
        }

        // Prefix fallback — e.g. a passed model "gemini-3.1-pro-preview"
        // should resolve against "gemini-3.1-pro-preview-customtools" if
        // that's the only variant present. Matching the key's last segment
        // too lets a bare id land on a provider-prefixed key.
        //
        // GUARD: this is a LAST resort and only makes sense for a SPECIFIC model
        // id that's merely missing a variant suffix — never for a bare family
        // stem with no version signal (`gpt`, `claude`, `gemini`), which would
        // otherwise price as some arbitrary shortest variant (`gpt` → `gpt-4o`).
        // A wrong number is worse than "unpriced" (which the UI flags + lets the
        // org override). Require a digit (version) in the query first. Every real
        // versioned id carries one; a family stem does not.
        if (!/\d/.test(withoutPrefix)) {
            return null;
        }

        // Deterministic: pick the CLOSEST match (shortest matching segment,
        // ties broken lexicographically) instead of whatever Object.keys
        // yields first — otherwise the resolved price depends on catalog
        // insertion order and can flip between fetches.
        let best: { id: string; segLen: number } | null = null;
        for (const key of Object.keys(catalog)) {
            const keyLower = key.toLowerCase();
            const seg = keyLower.split('/').pop()!;
            if (
                !keyLower.startsWith(withoutPrefix) &&
                !seg.startsWith(withoutPrefix)
            ) {
                continue;
            }
            if (
                !best ||
                seg.length < best.segLen ||
                (seg.length === best.segLen && key < best.id)
            ) {
                best = { id: key, segLen: seg.length };
            }
        }
        // A variant of the model asked, so its price is a guess.
        if (best)
            return {
                id: best.id,
                data: { ...catalog[best.id], basis: 'estimated' },
            };

        return null;
    }

    private toPricingInfo(
        id: string,
        entry: CatalogEntry,
        provider?: string,
    ): ModelPricingInfo {
        return {
            id,
            provider: provider ?? entry.provider,
            basis: entry.basis ?? 'provider',
            pricing: {
                input: entry.input,
                output: entry.output,
                cacheRead: entry.cacheRead,
                cacheWrite: entry.cacheWrite,
                prompt: entry.input.default,
                completion: entry.output.default,
                internal_reasoning: entry.reasoning ?? entry.output.default,
            },
        };
    }

    private toTokenPrice(
        base?: number,
        tiers?: Array<{ threshold: number; rate: number }>,
    ): TokenPrice {
        const sorted = (tiers ?? [])
            .filter((t) => typeof t.rate === 'number')
            .sort((a, b) => a.threshold - b.threshold);
        return {
            default: typeof base === 'number' ? base : 0,
            ...(sorted.length ? { tiers: sorted } : {}),
        };
    }

    private emptyPricing(id: string, provider?: string): ModelPricingInfo {
        const zero: TokenPrice = { default: 0 };
        return {
            id,
            provider,
            basis: 'estimated',
            pricing: {
                input: zero,
                output: zero,
                cacheRead: zero,
                cacheWrite: zero,
                prompt: 0,
                completion: 0,
                internal_reasoning: 0,
            },
        };
    }
}
