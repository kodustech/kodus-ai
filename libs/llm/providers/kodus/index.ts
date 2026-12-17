/**
 * Keyless Kodus BYOK provider. Legacy slots keep native upstream semantics.
 * Approved logical model IDs use the same OpenAI-compatible adapter with a
 * platform-owned transport for price verification and same-revision failover.
 * The organization layer enforces cloud-only availability.
 */
import { enabledOffering, endpoints, offerings } from './routes';
import { KodusRouteUnavailable } from './route-error';
import { gatewayFetch } from './gateway';
import type { LanguageModel } from 'ai';
import { z } from 'zod';
import { REGISTRY, registerProvider } from '../kernel/registry';
import {
    NON_REASONING_TRAITS,
    type ModelReasoningTraits,
    type StructuredOutputMode,
} from '../kernel/reasoning-traits';
import type { TemperaturePolicy } from '../kernel/model-types';
import type {
    ModelCapabilities,
    ProviderBuildConfig,
    ProviderBuildOptions,
    ProviderModule,
    ProviderReasoningOptions,
    ReasoningEffort,
} from '../kernel/types';
import { normalizeSdkResult, normalizeSdkUsage } from '../kernel/usage';
import { isKodusCatalogModel, kodusModelListing } from './catalog';
import {
    KODUS_UPSTREAMS,
    splitKodusModelId,
    type KodusModelRef,
    type KodusUpstream,
} from './model-id';

export { KODUS_UPSTREAMS, splitKodusModelId, type KodusModelRef };
// Side-effect imports so the upstream modules are registered before the first
// dispatch — the barrel (../index.ts) imports them too, but a direct consumer of
// this module (a spec) must not depend on import order.
import '../anthropic';
import '../openai';
import '../google-gemini';

export const KODUS_PROVIDER_ID = 'kodus';

/** Env var carrying Kodus's platform key for each upstream account. Dedicated
 *  names on purpose — never the generic `API_ANTHROPIC_API_KEY` & co., so a
 *  self-hosted install's own keys can never be routed as "Kodus credits". */
export const KODUS_UPSTREAM_KEY_ENV: Record<KodusUpstream, string> = {
    silk: 'API_KODUS_PROVIDER_SILK_API_KEY',
    wafer: 'API_KODUS_PROVIDER_WAFER_API_KEY',
    refuseless: 'API_KODUS_PROVIDER_REFUSELESS_API_KEY',
    fireworks: 'API_KODUS_PROVIDER_FIREWORKS_API_KEY',
    anthropic: 'API_KODUS_PROVIDER_ANTHROPIC_API_KEY',
    openai: 'API_KODUS_PROVIDER_OPENAI_API_KEY',
    google: 'API_KODUS_PROVIDER_GOOGLE_API_KEY',
};

/** Fireworks is spoken over `openai_compatible`, which has no default endpoint:
 *  the module pins it (same base the managed trial path uses). Never the org's
 *  own `baseURL` — the org has no say in where a Kodus-billed call goes. */
export const KODUS_FIREWORKS_BASE_URL_ENV = 'API_FIREWORKS_BASE_URL';
const FIREWORKS_DEFAULT_BASE_URL = 'https://api.fireworks.ai/inference/v1';

/** Endpoint an upstream is reached at, when the upstream module needs one. */
export function kodusUpstreamBaseURL(
    upstream: KodusUpstream,
): string | undefined {
    if (
        upstream === 'silk' ||
        upstream === 'wafer' ||
        upstream === 'refuseless'
    )
        return endpoints[upstream];
    if (upstream !== 'fireworks') return undefined;
    return (
        (process.env[KODUS_FIREWORKS_BASE_URL_ENV] ?? '').trim() ||
        FIREWORKS_DEFAULT_BASE_URL
    );
}

/** The platform key for an upstream, or '' when the env var is unset. */
export function kodusUpstreamKey(upstream: KodusUpstream): string {
    return (process.env[KODUS_UPSTREAM_KEY_ENV[upstream]] ?? '').trim();
}

/** Which upstream accounts have a platform key configured in this process. */
export function configuredKodusUpstreams(): KodusUpstream[] {
    return (Object.keys(KODUS_UPSTREAMS) as KodusUpstream[]).filter(
        (u) => kodusUpstreamKey(u).length > 0,
    );
}

/**
 * Present a Kodus slot to its upstream module: the upstream's provider id, the
 * bare model id, and the PLATFORM key. Everything the org could not have set
 * on a keyless credential (baseURL, aws*, vertex*, openrouter*) is dropped so
 * the upstream builds against its canonical endpoint — or, for an upstream
 * without one (Fireworks over openai_compatible), the endpoint Kodus pins.
 */
function asUpstream(
    cfg: ProviderBuildConfig,
    ref: KodusModelRef,
): ProviderBuildConfig {
    const {
        baseURL: _baseURL,
        vertexLocation: _vertexLocation,
        awsBearerToken: _awsBearerToken,
        awsAccessKeyId: _awsAccessKeyId,
        awsSecretAccessKey: _awsSecretAccessKey,
        awsRegion: _awsRegion,
        awsSessionToken: _awsSessionToken,
        openrouterProviderOrder: _openrouterProviderOrder,
        openrouterAllowFallbacks: _openrouterAllowFallbacks,
        ...rest
    } = cfg;
    const baseURL = kodusUpstreamBaseURL(ref.upstream);
    return {
        ...rest,
        provider: ref.providerId as ProviderBuildConfig['provider'],
        model: ref.model,
        apiKey: kodusUpstreamKey(ref.upstream),
        ...(baseURL ? { baseURL } : {}),
    };
}

/** Resolve the upstream module for a Kodus model id, or null when the id is
 *  not routable (unknown prefix, or not in the closed catalog). */
function upstreamFor(
    modelId: string | undefined,
): { ref: KodusModelRef; module: ProviderModule } | null {
    const primary = enabledOffering(modelId ?? '')?.routes[0];
    const ref: KodusModelRef | null = primary
        ? {
              upstream: primary.upstream,
              model: primary.model,
              providerId: 'openai_compatible',
          }
        : splitKodusModelId(modelId);
    if (!ref || !isKodusCatalogModel(modelId!)) return null;
    if (!REGISTRY.has(ref.providerId)) return null;
    return { ref, module: REGISTRY.get(ref.providerId) };
}

/** What `capabilities()` answers for an id Kodus will not route: neither
 *  structured output nor native tool calling, so every task gate rejects it and
 *  the routing resolver degrades instead of dispatching an unbillable call. */
const NOT_ROUTABLE: ModelCapabilities = {
    supportsReasoning: false,
    structuredOutput: 'none',
    toolCalling: 'none',
    usageGranularity: 'output_only',
    streaming: false,
    promptCaching: false,
};

export const kodusModule: ProviderModule = {
    id: KODUS_PROVIDER_ID,
    label: 'Kodus',
    doc: 'https://docs.kodus.io/how_to_use/en/byok#kodus-credits',

    // Nothing to configure: no key, no endpoint. The schema still has to accept
    // `{}` (the registry conformance round-trips an empty settings object).
    settingsSchema: z.object({}).passthrough(),

    capabilities(model: string): ModelCapabilities {
        const up = upstreamFor(model);
        if (!up) return NOT_ROUTABLE;
        return up.module.capabilities(up.ref.model);
    },

    build(
        cfg: ProviderBuildConfig,
        opts?: ProviderBuildOptions,
    ): LanguageModel {
        const up = upstreamFor(cfg.model);
        if (!up) {
            // Retired preview selections may still be saved. Allow the
            // organization's fallback without substituting another revision.
            if (
                cfg.model === 'deepseek-v4.1-flash-1017' ||
                cfg.model === 'deepseek-v4.1-flash-1017-abliterated' ||
                offerings.some(({ id }) => id === cfg.model)
            )
                throw new KodusRouteUnavailable(
                    'Kodus offering unavailable: ' + cfg.model,
                );
            throw new Error(
                `Kodus provider: "${cfg.model}" is not in the Kodus catalog — pick a listed model.`,
            );
        }
        const offering = enabledOffering(cfg.model);
        if (offering) {
            if (
                !offering.routes.some((route) =>
                    kodusUpstreamKey(route.upstream),
                )
            )
                throw new KodusRouteUnavailable(
                    'No configured Kodus upstream for ' + cfg.model,
                );
            return up.module.build(
                { ...asUpstream(cfg, up.ref), apiKey: 'internal-routing' },
                {
                    structuredOutputs: opts?.structuredOutputs,
                    fetch: gatewayFetch(
                        offering,
                        kodusUpstreamKey,
                        !!cfg.fallback,
                    ),
                },
            );
        }
        const apiKey = kodusUpstreamKey(up.ref.upstream);
        if (!apiKey) {
            throw new KodusRouteUnavailable(
                `Kodus provider: no platform key for upstream "${up.ref.upstream}" ` +
                    `(set ${KODUS_UPSTREAM_KEY_ENV[up.ref.upstream]}).`,
            );
        }
        // The upstream's canonical (or Kodus-pinned) endpoint only — never a
        // user-supplied fetch override either; the probe's redirect-refusing
        // fetch exists for user-typed endpoints, and this module has none.
        return up.module.build(asUpstream(cfg, up.ref), {
            structuredOutputs: opts?.structuredOutputs,
        });
    },

    reasoning(
        cfg: ProviderBuildConfig,
        effort: ReasoningEffort,
    ): ProviderReasoningOptions {
        const up = upstreamFor(cfg.model);
        if (!up || !up.module.reasoning) return {};
        const options = up.module.reasoning(asUpstream(cfg, up.ref), effort);
        // The managed Flash endpoints accept the thinking toggle and effort,
        // but reject a separate token budget on some replicas (HTTP 400).
        if (cfg.model === 'deepseek-v4.1-flash-1214') {
            const compatible = options.openaiCompatible as
                { thinking?: { type?: string } } | undefined;
            if (compatible?.thinking?.type === 'enabled') {
                return {
                    ...options,
                    openaiCompatible: {
                        ...compatible,
                        thinking: { type: 'enabled' },
                    },
                };
            }
        }
        return options;
    },

    reasoningTraits(cfg: ProviderBuildConfig): ModelReasoningTraits {
        const up = upstreamFor(cfg.model);
        if (!up) return NON_REASONING_TRAITS;
        const traits = up.module.reasoningTraits(asUpstream(cfg, up.ref));
        return cfg.model === 'deepseek-v4.1-flash-1214'
            ? { ...traits, thinkingCarriesBudget: false }
            : traits;
    },

    // Native transport per upstream, so Anthropic gets its explicit ephemeral
    // breakpoint and OpenAI/Gemini keep their implicit caching — the exact
    // difference a gateway shim erases.
    systemCacheControl(
        cfg: ProviderBuildConfig,
    ): Record<string, unknown> | undefined {
        const up = upstreamFor(cfg.model);
        if (!up || !up.module.systemCacheControl) return undefined;
        return up.module.systemCacheControl(asUpstream(cfg, up.ref));
    },

    prefixCacheHint(cfg: ProviderBuildConfig) {
        const up = upstreamFor(cfg.model);
        if (!up) return undefined;
        const upstream = asUpstream(cfg, up.ref);
        if (up.module.prefixCacheHint)
            return up.module.prefixCacheHint(upstream);
        const part = up.module.systemCacheControl?.(upstream);
        return part ? { part } : undefined;
    },

    // The WIRE answer comes from the UPSTREAM the catalog entry points at —
    // Kodus is a billing wrapper, not a transport, so it must not invent one.
    // An unroutable id answers 'none': `capabilities()` already says the same
    // (NOT_ROUTABLE), and build() refuses it before anything reaches a wire.
    structuredOutputPolicy(
        cfg: ProviderBuildConfig,
        opts?: ProviderBuildOptions,
    ): StructuredOutputMode {
        const up = upstreamFor(cfg.model);
        if (!up) return 'none';
        return up.module.structuredOutputPolicy(asUpstream(cfg, up.ref), opts);
    },

    temperaturePolicy(cfg: ProviderBuildConfig): TemperaturePolicy {
        const up = upstreamFor(cfg.model);
        if (!up) return { kind: 'adjustable' };
        return up.module.temperaturePolicy(asUpstream(cfg, up.ref));
    },

    normalizeUsage: normalizeSdkUsage,
    normalize: normalizeSdkResult,

    // No fields: the connect form collects nothing. `requiresApiKey` derives to
    // false from this (provider-ui-descriptor), which is what hides the key step.
    uiFields: [],

    providerOptionsNamespace: (_id, model) => {
        const up = upstreamFor(model);
        if (!up || !up.module.providerOptionsNamespace) return undefined;
        return up.module.providerOptionsNamespace(
            up.ref.providerId,
            up.ref.model,
        );
    },
    providerOptionsNamespaceAliases: (_id) => [],
    reasoningOverrideExample: (_id, model) => {
        const up = upstreamFor(model);
        if (!up || !up.module.reasoningOverrideExample) return undefined;
        return up.module.reasoningOverrideExample(
            up.ref.providerId,
            up.ref.model,
        );
    },
    modelListing: (id) =>
        kodusModelListing(id, (vendor) => !!kodusUpstreamKey(vendor)),
};

registerProvider(kodusModule);
