/**
 * Provider registry — the `ProviderModule` contract (Phase 1, plan 01-01).
 *
 * One provider = one self-describing module. Adding a provider becomes a single
 * new file + one `registerProvider(...)` call — no edit to a central enum or
 * switch (that switch, in byok-to-vercel.ts / reasoning-options.ts, is removed
 * in 01-03 once every id is a module).
 *
 * Scope note: `normalize` / `normalizeUsage` are DECLARED here so the interface
 * shape is stable, but they are minimal stubs until Phase 3 (output-correctness)
 * implements them. `reasoning()` is folded from reasoning-options.ts in 01-04.
 */
import type { LanguageModel } from 'ai';
import type { z } from 'zod';
// Type-only imports (erased at runtime).
import type {
    ModelCapabilities as BaseModelCapabilities,
    ReasoningConfig,
    TemperaturePolicy,
} from '@libs/llm/providers/kernel/model-types';
import type { NormalizedModel } from '@libs/llm/byok-config';
import type {
    ModelReasoningTraits,
    StructuredOutputMode,
} from './reasoning-traits';

/**
 * Provider capability descriptor. Extends the reasoning-only base
 * `ModelCapabilities` (providers/model-types) with execution fields. All new
 * fields are optional so existing base callers are unaffected.
 */
export interface ModelCapabilities extends BaseModelCapabilities {
    /** NOTE: the context window is NOT here. It is a fact about the MODEL, and
     *  a provider module describes TRANSPORT — it does not get to define what a
     *  model is. Two modules were restating windows the model layer already
     *  knew (one of them staler than the mirror), while the BYOK path read the
     *  mirror instead, so the same model had two windows depending on the path.
     *  `lookupModelContextWindow` (libs/llm/model-context-window) is the one
     *  source, for managed and BYOK alike. */
    /**
     * How structured output is issued for this model.
     *
     * Only `'none'` is load-bearing, and only `'none'` is trustworthy. It means
     * "through forced tool-use" (the Anthropic protocol), which the model id
     * does determine, and it is what `planStructuredCall` and both capability
     * gates read.
     *
     * The `json_schema` vs `json_object` half is INDICATIVE, not authoritative:
     * for `openai_compatible` the real answer depends on the baseURL, and this
     * method's signature cannot see it — nor can it tell `openai` from
     * `openai_compatible`, since one module serves both ids.
     * `structuredOutputPolicy(cfg)` below is the authoritative answer, and it is
     * what any caller branching on the distinction MUST read; this field stays
     * for the UI capability gate, which only asks `=== 'none'`.
     */
    structuredOutput?: 'json_schema' | 'json_object' | 'none';
    /** Native tool/function calling support. */
    toolCalling?: 'native' | 'none';
    /** Whether usage reports reasoning tokens separately from output. */
    usageGranularity?: 'reasoning_split' | 'output_only';
    /** Whether the provider supports streaming responses. */
    streaming?: boolean;
    /** Whether the provider supports prompt caching. */
    promptCaching?: boolean;
}

/**
 * The build config for one model = a BYOK `main`/`fallback` entry. `apiKey` is
 * already DECRYPTED by the caller (byok-to-vercel decrypts before dispatch), so
 * modules never import crypto. `main` is a superset of `fallback`.
 */
export type ProviderBuildConfig = NormalizedModel;

/** Mirrors byok-to-vercel's `ByokModelOptions` — per-call structured-output opt-in. */
export interface ProviderBuildOptions {
    structuredOutputs?: boolean;
    /**
     * Replacement transport for the built client. The connection probe uses it
     * to refuse HTTP redirects: the SSRF gate resolves the endpoint the user
     * typed and rejects private targets, but a hostile endpoint answering 30x
     * could still bounce the request to link-local space (the cloud metadata
     * service) after the check passed. Only providers whose baseURL comes from
     * the user need to honor it; fixed-endpoint providers may ignore it.
     */
    fetch?: typeof fetch;
}

/**
 * Canonical reasoning vocabulary at the module boundary. Provider-native
 * budget/level/adaptive stays INTERNAL to each `module.reasoning()` (01-04);
 * 'none' always means reasoning disabled regardless of the native type.
 */
export const REASONING_EFFORTS = ['none', 'low', 'medium', 'high'] as const;
export type ReasoningEffort = (typeof REASONING_EFFORTS)[number];

/** Per-provider reasoning → AI-SDK providerOptions. Shape is provider-specific,
 *  so it stays loose here; 01-04 owns each mapping. */
export type ProviderReasoningOptions = Record<string, unknown>;

/** A provider's marker for a shared one-shot prefix (`prefixCacheHint`). */
export interface PrefixCacheHint {
    /** providerOptions for the last content block of the shared prefix. */
    part: Record<string, unknown>;
    /** providerOptions merged into the request, per vendor namespace. */
    request?: Record<string, Record<string, unknown>>;
}

/** Normalized usage — Phase 3 fills the real extraction; declared now for shape
 *  stability so callers can type against it before Phase 3 lands. */
export interface NormalizedUsage {
    input: number;
    output: number;
    reasoning: number;
}

/** Normalized model result — Phase 3 owns the real shape; minimal here. */
export interface ModelResult {
    usage: NormalizedUsage;
    raw: unknown;
}

/** List price per ONE MILLION tokens, in USD. Declared only by a catalog that
 *  is also a price list (the `kodus` provider bills the org for exactly these
 *  rates); every other provider's cost is resolved from the analytics catalog. */
export interface CatalogModelPricing {
    inputPerMillion: number;
    outputPerMillion: number;
    cacheReadPerMillion?: number;
    cacheWritePerMillion?: number;
}

/** One entry in a provider's model catalog (populates the model picker). */
export interface CatalogModel {
    id: string;
    name: string;
    supportsReasoning?: boolean;
    reasoningConfig?: ReasoningConfig;
    /** Curated pick for code review — the picker shows a badge. */
    recommended?: boolean;
    /** One-line positioning shown under the name in the picker. */
    description?: string;
    /** USD per 1M tokens (see CatalogModelPricing). Absent = not a price list. */
    pricing?: CatalogModelPricing;
}

/** Credentials resolved by the caller (org saved slot → env fallback) before a
 *  listing HTTP call. `baseURL` is only relevant to baseURL-driven providers. */
export interface ResolvedListingCreds {
    apiKey?: string;
    baseURL?: string;
    /** Amazon Bedrock auth — the bearer token authenticates the control-plane
     *  list call (`Authorization: Bearer …`) and the region scopes its host. Both
     *  are decrypted by the org-layer fetcher; the descriptor stays pure. */
    awsBearerToken?: string;
    awsRegion?: string;
    /** Optional resolved custom HTTP headers (only forwarded to custom endpoints). */
    customHeaders?: Record<string, string>;
}

/**
 * How to enumerate a provider's models. Kept PURE (no HTTP, no NestJS): the
 * org-layer fetcher reads this descriptor and performs the request + SSRF gate.
 * This is what collapses `get-models-by-provider`'s per-provider switch.
 *  - `manual`  → provider can't be listed here; the UI asks for a model id.
 *  - `static`  → curated catalog (Bedrock/Vertex — can't list without heavy creds).
 *  - `http`    → hit the provider's `/models` endpoint (url/headers/parse are pure).
 */
export type ModelListing =
    | { kind: 'manual' }
    | { kind: 'static'; models: CatalogModel[] }
    | {
          kind: 'http';
          /** Env var to fall back to for the API key when no saved slot matches. */
          apiKeyEnv?: string;
          /** Env var to fall back to for the baseURL (baseURL-driven providers). */
          baseURLEnv?: string;
          /** Last-resort baseURL when neither a saved slot nor the env var is set. */
          defaultBaseURL?: string;
          /** baseURL-driven (self-hosted/proxy): the fetcher SSRF-gates it and
           *  disables redirects. */
          requiresBaseURL?: boolean;
          /** Optional request timeout in ms. */
          timeoutMs?: number;
          /** Curated models to return when the live call CAN'T run — no usable
           *  creds, or the fetch failed on a non-candidate (saved/keyless) path.
           *  Lets a provider that can only live-list WITH creds (e.g. Bedrock via a
           *  bearer token) still offer a sane picker before/without them, without a
           *  full curated `catalog`. Absent ⇒ the fetcher's curated-catalog fallback. */
          fallbackModels?: CatalogModel[];
          /** Build the `/models` URL (pure). */
          url(creds: ResolvedListingCreds): string;
          /** Build request headers (pure). */
          headers(creds: ResolvedListingCreds): Record<string, string>;
          /** Parse the raw response body → catalog (pure). */
          parse(body: unknown): CatalogModel[];
      };

/** UI field descriptor for the BYOK settings screen (Phase 4 consumes it). */
export interface FieldDescriptor {
    key: string;
    label: string;
    type: 'text' | 'password' | 'url' | 'select' | 'number' | 'boolean';
    required?: boolean;
    placeholder?: string;
    options?: Array<{ value: string; label: string }>;
    /** Whether the field lives at the top level of the config or under the
     *  provider-specific `settings` object. */
    scope?: 'top' | 'settings';
    /** An optional field the connect form shows. Only set on an optional
     *  `baseURL` whose provider honors it end to end: the model build, the
     *  model listing and the connection probe all use the custom endpoint. */
    offeredInForm?: boolean;
}

/**
 * A self-describing provider. Registered once via `registerProvider`; the core
 * resolves `REGISTRY.get(providerId)` instead of switching on the provider enum.
 */
export interface ProviderModule {
    /** Primary provider id — matches a `BYOKProvider` value (as a string). */
    id: string;
    /** Additional ids this same module also serves (e.g. openai_compatible on
     *  the openai module). Registered alongside `id`. */
    aliases?: string[];
    /** Human-readable label for the UI. */
    label: string;
    /** Provider documentation URL — hardcoded here per provider (the module OWNS
     *  the link, one place, per the descriptor pattern). The UI falls back to this
     *  when a curated model carries no Kodus-specific docsUrl. */
    doc?: string;
    /** Zod schema validating this provider's `settings` (baseURL, region, ...). */
    settingsSchema: z.ZodType;
    /** Static capability descriptor for a given model id. Extended in 01-04. */
    capabilities(model: string): ModelCapabilities;
    /** Build the AI SDK LanguageModel. `cfg.apiKey` is already DECRYPTED. */
    build(cfg: ProviderBuildConfig, opts?: ProviderBuildOptions): LanguageModel;
    /** Normalize a raw provider result → ModelResult. STUB in Phase 1
     *  (declared for shape stability); Phase 3 implements. */
    normalize(raw: unknown): ModelResult;
    /** Normalize raw usage → NormalizedUsage. STUB in Phase 1; Phase 3 implements. */
    normalizeUsage(raw: unknown): NormalizedUsage;
    /** Optional reasoning mapping: canonical effort → provider-native options.
     *  Folded from reasoning-options.ts in 01-04. Emits the disable-vs-omit shape
     *  from THIS model's `reasoningTraits` (canDisableThinking) in the provider's
     *  own namespace. */
    reasoning?(
        cfg: ProviderBuildConfig,
        effort: ReasoningEffort,
    ): ProviderReasoningOptions;
    /** Per-MODEL reasoning facts (thinks-by-default / can-disable / forced-
     *  tool_choice support + thinking rejection). The SINGLE source a model's
     *  reasoning behavior is declared; generic code turns it into a structured
     *  plan via `planStructuredCall` and derives `supportsReasoning` from it.
     *  REQUIRED. `NON_REASONING_TRAITS` is still the right ANSWER for a provider
     *  that hosts no thinking model — but it has to be given as an answer. As a
     *  fallback it asserted, unverifiably and invisibly, that a model does not
     *  think and that a forced tool_choice is safe on it. Sibling to
     *  `reasoning()` — the module owns both. */
    reasoningTraits(cfg: ProviderBuildConfig): ModelReasoningTraits;
    /** Optional system-prompt cache hint: the `providerOptions` to attach to the
     *  system message so a multi-step loop reads the (static) system prompt from
     *  cache instead of re-billing it. Provider-specific SHAPE lives here (only the
     *  module knows its protocol), sibling to `reasoning()` — e.g. Anthropic emits
     *  `{ anthropic: { cacheControl: { type: 'ephemeral' } } }`. Undefined/absent =
     *  no inline hint (providers that cache implicitly, like OpenAI, don't need one).
     *  Gated upstream by `capabilities().promptCaching`. */
    systemCacheControl?(
        cfg: ProviderBuildConfig,
    ): Record<string, unknown> | undefined;
    /** Optional request options that make the provider cache a growing
     *  conversation by itself, so each step of an agent loop reads every earlier
     *  step from cache. Absent or undefined → the loop marks its fixed prefix
     *  with `systemCacheControl` instead. */
    conversationCacheControl?(
        cfg: ProviderBuildConfig,
    ): Record<string, Record<string, unknown>> | undefined;
    /** Optional marker for a prefix that several ONE-SHOT calls share (the
     *  rules head of every Kody Rules shard of a review). `part` goes on the
     *  last content block of the shared prefix; `request` merges into the
     *  call's providerOptions (OpenAI needs explicit mode, or its automatic
     *  breakpoint also writes each call's unique tail). Absent → the
     *  module's `systemCacheControl` hint is used as `part`. */
    prefixCacheHint?(cfg: ProviderBuildConfig): PrefixCacheHint | undefined;
    /** How this model treats `temperature` — the ONE per-model answer, sibling to
     *  `reasoning()`. Only the module knows, per its own id + model id, whether a
     *  request carrying temperature 400s (real Anthropic 4.7+), must be pinned to a
     *  single value (always-thinking Anthropic-protocol upstreams — Kimi k2.7-code/
     *  k3, GLM-5.3 — where the protocol fixes it to 1 while thinking), or is free
     *  (`anthropic_compatible` Kimi k2.6 / DeepSeek, and every non-Anthropic
     *  provider). Both the runtime (`resolveByokTemperature`) and the connect form
     *  read this ONE shape, through `kernel/temperature.ts`.
     *
     *  REQUIRED. It was optional, backed by a static `supportsTemperature`
     *  capability — two statements of one rule, and they disagreed in production.
     *  The capability is gone; a module now answers, or it does not ship. */
    temperaturePolicy(cfg: ProviderBuildConfig): TemperaturePolicy;
    /** How a STRUCTURED call for this config actually leaves the machine — the
     *  wire channel, not a marketing capability. Sibling to `temperaturePolicy`,
     *  and REQUIRED for the same reason: it takes the whole config, so it can see
     *  what `capabilities(model)` cannot (the baseURL, and which of the ids this
     *  module serves is being asked about).
     *
     *    'json_schema' — response_format carries the schema; the model is told
     *                    the exact shape by the provider.
     *    'none'        — no response_format at all: the schema travels on the
     *                    protocol's own channel (the Anthropic wire's
     *                    output_config / a forced tool definition).
     *    'json_object' — the request says only "answer JSON". NOTHING about the
     *                    shape reaches the model, and several providers reject
     *                    the request outright unless the word "json" appears in
     *                    the messages. A caller on this route MUST put the
     *                    contract in the prompt itself (issue #1916).
     *
     *  `build()` MUST derive its `supportsStructuredOutputs` from this same
     *  answer — one expression, so the declaration and the wire cannot drift
     *  (they measurably did: see structured-output.contract.spec.ts).
     *
     *  It takes the SAME `opts` as `build()` because the caller's
     *  `structuredOutputs: false` is not a universal downgrade: the
     *  openai-compatible builds AND it into their flag, while the native SDK
     *  builds (openai, azure, gemini, vertex) ignore it and keep sending the
     *  schema. A module that ignores the option must say so by ignoring it
     *  here too — otherwise the executor believes the wire went bare when it
     *  did not, and writes a contract into a prompt that already has one. */
    structuredOutputPolicy(
        cfg: ProviderBuildConfig,
        opts?: ProviderBuildOptions,
    ): StructuredOutputMode;
    /** The Vercel AI SDK `providerOptions` namespace key this provider's adapter
     *  listens on, per requested id (a module may serve several ids with
     *  DIFFERENT namespaces — the openai module serves `openai` → 'openai' and
     *  `openai_compatible` → 'openaiCompatible'). Used to auto-wrap a user-pasted
     *  reasoning override under the right key and to enumerate the known
     *  namespaces. Absent/undefined ⇒ no known namespace (the override passes
     *  through unwrapped).
     *
     *  `model` is optional and only matters where ONE provider id builds more
     *  than one SDK model: Vertex serves Gemini (`google`) and Claude
     *  (`anthropic`) from the same id, and answering for the wrong one wraps the
     *  user's override under a key nothing reads. Same (providerId, model) input
     *  as `reasoningOverrideExample` below, on purpose. */
    providerOptionsNamespace?(
        providerId: string,
        model?: string,
    ): string | undefined;
    /** Other keys this provider's adapter ALSO parses, beyond the canonical one
     *  above. Only for the case where an SDK kept a legacy alias and the vendor's
     *  own docs still show it — Bedrock reads `amazonBedrock` but accepts
     *  `bedrock`, which is the key its docs use. These are never used to WRAP an
     *  override (the canonical namespace is), only to recognise one that is
     *  already namespaced, so the auto-wrapper does not wrap a correct paste a
     *  second time and wrap it out of existence. */
    providerOptionsNamespaceAliases?(providerId: string): string[];
    /** A user-pasted reasoning override, under this provider's namespace, with
     *  the vendor's WIRE spelling of a field renamed to the option the adapter
     *  reads. Users paste what the vendor's API docs show (`reasoning_effort`,
     *  `output_config.effort`); the adapter's schema strips those silently and
     *  renders the same field itself from its own option name, so without this
     *  the value never reaches the request. Only for a field the adapter
     *  renders to that exact wire spelling, and never over a value the user
     *  also gave under the adapter's name. */
    normalizeReasoningOverride?(
        namespace: string,
        options: Record<string, unknown>,
    ): Record<string, unknown>;
    /** Example JSON for the connect form's "Custom" reasoning-override textarea —
     *  the exact shape THIS provider accepts under its reasoning namespace, per
     *  requested id (a module serving several ids may differ, e.g. openai's native
     *  `reasoningEffort` vs openai_compatible's `thinking`). UI help OWNED by the
     *  module (it already owns `reasoning()` + the namespace), so a contributor
     *  adds it in ONE place and the web picker shows it. Absent/undefined ⇒ the UI
     *  falls back to a generic enabled-thinking example. */
    reasoningOverrideExample?(
        providerId: string,
        model?: string,
    ): string | undefined;
    /** The brand's canonical endpoint, when it has a fixed one (a Kimi/GLM brand
     *  served over the Anthropic protocol). Fills baseURL on a key-only connect —
     *  both the model build and the connection probe fall back to it so the user
     *  never has to type the endpoint for a known brand. Absent for providers with
     *  no fixed endpoint (native SDKs, custom/self-hosted). */
    defaultBaseURL?: string;
    /** UI fields for the BYOK settings screen. */
    uiFields: FieldDescriptor[];
    /** How to enumerate this provider's models, per requested id (a module may
     *  serve several ids, e.g. openai + openai_compatible, whose listing differs).
     *  Returns null when the id is unknown to this module. */
    modelListing?(providerId: string): ModelListing | null;
    /** The self-hosted env vars for this provider when `API_LLM_PROVIDER` names
     *  it, per requested id. Returns null when the id cannot be declared there. */
    selfHostedEnv?(providerId: string): SelfHostedEnvVars | null;
}

/** Where a provider's settings come from on the self-hosted env path. The generic
 *  `API_LLM_API_KEY` / `API_LLM_BASE_URL` win; these are read when they are empty. */
export interface SelfHostedEnvVars {
    /** Provider-named key vars, read in order. */
    apiKeyVars: readonly string[];
    /** Whether `API_LLM_BASE_URL` moves the endpoint. Absent: it cannot. */
    baseURL?: {
        /** Provider-named var read when `API_LLM_BASE_URL` is empty. */
        legacyVar?: string;
        /** The endpoint when nothing sets one, for a transport that needs it spelled out. */
        default?: string;
        /** No endpoint of its own: the config cannot run without one. */
        required?: boolean;
        /** The provider's own host. A legacy var pointing elsewhere is warned
         *  about: the native API is called on it. */
        nativeHost?: string;
    };
}
