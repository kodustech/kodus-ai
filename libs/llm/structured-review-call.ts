/**
 * Structured single-shot LLM call for the review pipeline, on the LOCAL
 * (Vercel AI SDK) stack — no legacy PromptRunnerService.
 *
 * Model policy (1 model per task — no runtime error-recovery fallback):
 *   - the run resolves ONE model: the org's BYOK model, or our managed default
 *     when no BYOK (`accounts/fireworks/models/deepseek-v4-flash` on Fireworks —
 *     resolved by buildModelFromSlot).
 *
 * There is NO 2nd-model cascade: no managed Groq for trial orgs, no
 * `byok-fallback` for BYOK orgs. A model failure/timeout fails the call. The
 * only retry is the D-00c latency guard below — ONE re-issue of the SAME model
 * on a transient (5xx/network) blip; it never touches a 2nd model.
 * (Reliability caveat accepted 2026-07-29; resilience is re-addressed in Phase 5.)
 */
import { enabledOffering } from './providers/kodus/routes';
import {
    KodusRouteCooling,
    KodusWaitBudget,
} from './providers/kodus/route-error';
import { reportUsage, reportUsageFromError } from '@libs/llm/usage-meter';
import {
    Output,
    NoObjectGeneratedError,
    TypeValidationError,
    JSONParseError,
    asSchema,
    type LanguageModel,
    type Schema,
} from 'ai';
import type { NormalizedModel } from '@libs/llm/byok-config';
import {
    ensureValidatingSchema,
    extractJsonFromText,
    normalizeEnvelope,
    readOutput,
    endedOnItsOwn,
    repairAndValidate,
    salvageStructuredError,
} from '@libs/llm/structured-output-repair';
import { LLM_ENVELOPE_TAG } from '@libs/llm/log-tags';
import { REGISTRY } from '@libs/llm/providers';
import type {
    ProviderBuildOptions,
    ProviderModule,
} from '@libs/llm/providers/kernel/types';
import {
    planStructuredCall,
    NON_REASONING_TRAITS,
    type StructuredCallPlan,
    type StructuredOutputMode,
} from '@libs/llm/providers/kernel/reasoning-traits';
import { resolveStructuredOutputPolicy } from '@libs/llm/providers/kernel/structured-output';
import { z } from 'zod';
import {
    getLimiterForSlot,
    mayUseJsonSchema,
    markJsonSchemaUnsupported,
    isJsonSchemaUnsupportedError,
    type ByokModelOptions,
} from '@libs/llm/byok-to-vercel';
import {
    declaredAnswerTokens,
    resolveModelConfig,
} from '@libs/llm/model-invocation';
import { declaredEnvModel, resolveEnvProvider } from '@libs/llm/managed-slot';
import { agentModelIdentity } from '@libs/llm/model-identity';
import {
    tracedGenerateText,
    timeoutSignal,
    LLM_CALL_TIMEOUT_MS,
} from '@libs/llm/llm-call';
import {
    buildLangfuseTelemetry,
    toAiSdkTelemetryArgs,
    type LangfuseTelemetryMetadata,
} from '@libs/core/log/langfuse';
import { createLogger } from '@libs/core/log/logger';
import { zodToStrictWireSchema } from '@libs/llm/strict-wire-schema';
import {
    classifyLLMError,
    isAbortOrHardTimeout,
    LlmErrorCategory,
    markRetriesExhausted,
    retriesWereExhausted,
} from '@libs/llm/error-classifier';
import {
    RATE_LIMIT_RETRY_DELAY_MS,
    RATE_LIMIT_WINDOW_BUDGET_MS,
    RETRYABLE_CATEGORY,
    jitteredBackoffMs,
    sleep,
} from '@libs/llm/retry-policy';
import {
    RateLimitPausedClock,
    newWindowBudget,
    rateLimitKey,
    reportRateLimitOnlyIfFinal,
    retryThroughNamedWindows,
    waitRateLimitWindow,
} from '@libs/llm/rate-limit-window';
import { kodusCall } from './providers/kodus/receipt';
import { getLlmObservability } from '@libs/llm/llm-observability';
import { abortedInFlightAttrs } from '@libs/llm/aborted-in-flight';
import {
    applyOneShotCache,
    resolvePrefixCacheHint,
    type OneShotPromptCache,
} from '@libs/llm/one-shot-cache';

const logger = createLogger('StructuredReviewCall');

const AUTO_CACHE_LOG_INTERVAL_MS = 60 * 60 * 1000;
const autoCacheLoggedAt = new Map<string, number>();
/** Caller attrs that identify where a call came from; nothing free-form. */
const AUTO_CACHE_LOG_ATTRS = [
    'teamId',
    'repositoryId',
    'prNumber',
    'agentName',
] as const;

/** A slot whose custom provider options turn on Anthropic's automatic cache
 *  makes every call write its whole prompt; a call carrying its own marker
 *  drops it. Logged once an hour per org and run, not once per call. */
function logAutomaticCacheDropped(
    runName: string,
    organizationId: string | undefined,
    callerContext: Record<string, unknown>,
) {
    const key = `${organizationId ?? '-'}:${runName}`;
    const now = Date.now();
    const last = autoCacheLoggedAt.get(key);
    if (last !== undefined && now - last < AUTO_CACHE_LOG_INTERVAL_MS) return;
    autoCacheLoggedAt.set(key, now);
    logger.log({
        message: `[prompt-cache] dropped an automatic cacheControl from the provider options of ${runName}; the call carries its own breakpoint`,
        context: 'runReviewCall',
        metadata: {
            ...Object.fromEntries(
                AUTO_CACHE_LOG_ATTRS.filter(
                    (k) => callerContext[k] !== undefined,
                ).map((k) => [k, callerContext[k]]),
            ),
            runName,
            organizationId,
        },
    });
}

/** Fields shared by every review call (structured or plain-text). `byokConfig`
 *  is the bare resolved slot; `buildModelFromSlot`/`getModelName` take it directly. */
export interface BaseReviewCallParams {
    byokConfig?: NormalizedModel;
    /** System prompt. OPTIONAL — some one-shots (severity classification) put
     *  everything in `user` and send no system message; the SDK omits it. */
    system?: string;
    user: string;
    /** Used for the runName and (unless `spanName` is set) the span name. */
    runName: string;
    organizationId?: string;
    attrs?: Record<string, unknown>;
    /** Active model budget in ms. Explicit deadlines on managed gateway
     *  selections allow up to one additional provider wait budget. */
    timeoutMs?: number;
    /** Force a default model on the env/managed path (no BYOK slot) — the trial
     *  default (e.g. the PR summary's KODUS_TRIAL_MODEL). Ignored when a real slot
     *  resolves. Threaded to both `buildModelFromSlot` and the span's model name. */
    defaultModelOverride?: string;
    /** Langfuse span metadata (org / team / PR ...). Defaults to
     *  `{ organizationId }` when omitted — the structured callers' existing shape. */
    telemetryMetadata?: LangfuseTelemetryMetadata;
    /** Observability span name; defaults to `runName`. */
    spanName?: string;
    /** Override the slot's sampling temperature — a fixed value the caller wants
     *  regardless of the slot (public/demo paths). Unset → the slot's callOptions. */
    temperature?: number;
    /** Override the slot's max-output cap. Unset → the slot's callOptions. */
    maxOutputTokens?: number;
    /** Override the slot-derived provider options (reasoning/thinking config) —
     *  e.g. a demo path forcing Gemini thinking off. Unset → the slot's own. */
    providerOptions?: Record<string, unknown>;
    /** Force reasoning OFF for this call, whatever the slot configures.
     *
     *  The structured path already sets this internally when its plan says a
     *  model would 400 on forced tool_choice + thinking. This is the same
     *  switch, opened to callers whose WORK does not benefit from reasoning —
     *  the suggestion formatter rewrites prose, and production measured its
     *  model spending 69-100% of output tokens on reasoning to do it, routinely
     *  landing within a second of the hard timeout and sometimes past it (25 of
     *  86 formatter failures in twelve hours).
     *
     *  Provider-agnostic on purpose: it resolves to effort 'none' and drops the
     *  slot's reasoning override, and `buildProviderOptions` owns the
     *  per-provider translation. A caller never writes a vendor's thinking flag
     *  by hand. */
    suppressReasoning?: boolean;
    /** Opt in to deterministic ENVELOPE-SHAPE recovery (structured mode): when the
     *  model returns valid JSON of the wrong shape — a bare array (`[]`/`[{…}]`)
     *  or a known wrapper — instead of the schema's envelope, re-shape it against
     *  the wire key and re-validate BEFORE the model re-ask. OFF by default: a
     *  caller keeps the plain "wrong shape → re-ask (signal, not silent)" contract
     *  unless it opts in. The kody-rules shard sets this because its model answers
     *  a bare `[]` for "no violations" at scale (#1786 / prod audit 2026-09) —
     *  turning a shard error (and a false "rules not applied") into a clean pass. */
    recoverEnvelopeShape?: boolean;
    /** What this call shares with sibling calls issued around the same time
     *  (one-shot-cache.ts). Marked with the provider's cache marker when it
     *  takes one; absent → the request is sent exactly as before. */
    promptCache?: OneShotPromptCache;
    /** Cancels the call: each request, and the rate-limit windows it waits
     *  between them. Without one the call waits at most 180 s of windows,
     *  since nothing can stop it once its review is abandoned. */
    signal?: AbortSignal;
}

export interface StructuredReviewCallParams<
    S extends z.ZodType | Schema,
> extends BaseReviewCallParams {
    /** A zod schema, or an AI-SDK `jsonSchema()` Schema when the caller
     *  needs the wire JSON schema to differ from the parse validation
     *  (e.g. OpenAI-strict `required` semantics vs lenient providers). */
    schema: S;
}

/** A plain-text review call — same model policy + reasoning + limiter + span +
 *  D-00c retry as the structured path, but no schema: returns the raw string. */
export type TextReviewCallParams = BaseReviewCallParams;

/** Per-output-mode knobs the shared core is parameterized on. */
interface ReviewCallMode<T> {
    /** Model-build options — structured opts the OpenAI-compatible branch into
     *  json_schema response_format; text passes none. */
    modelOptions: ByokModelOptions;
    /** Extra generateText args for the mode (the `output` object, or nothing). */
    outputArgs: Record<string, unknown>;
    /** Pull the caller-facing result from the SDK response. */
    extract: (r: any) => T;
    /** The output JSON schema, stringified. Set for structured mode so the
     *  json_object fallback (a provider that rejects strict `json_schema`, or a
     *  non-strict upstream) can put the contract INTO the prompt — without it the
     *  schema never reaches the model and the model invents its own shape
     *  (the dedup keep-all class, issue #1786). Undefined for text mode. */
    schemaForPrompt?: string;
    /** The validating wire schema (structured mode). Handed to the shared
     *  `salvageStructuredError` so a JSON PARSE failure is repaired+revalidated
     *  against the exact contract before escalating to a model re-ask. Undefined
     *  for text mode. */
    validatingSchema?: unknown;
    /** The wire schema's top-level envelope key (structured mode) — derived from
     *  `required[0]` / the first property. Lets the executor deterministically
     *  re-shape a bare array / wrapper the model returned instead of the envelope
     *  (`[]`/`[{…}]` → `{[key]:…}`) on a TypeValidationError, before the model
     *  re-ask. Undefined when the schema has no single top-level key. */
    envelopeKey?: string;
    /** Whether the caller opted into envelope-shape recovery (see
     *  `recoverEnvelopeShape` on the params). Gates the re-shape below so the
     *  default "wrong shape → re-ask" contract is untouched for every other caller. */
    recoverShape?: boolean;
}

/**
 * The ONE review-call executor: resolves the SINGLE review model (BYOK or the
 * managed default), honors the slot's tuning + reasoning + limiter, runs it in an
 * observability span, and owns the single cooldown-aware D-00c latency re-issue.
 * `mode` is the only thing that differs between structured and text output — so
 * both public entry points share this exact model policy and retry contract.
 */
/**
 * Ask the slot's provider module something, with ONE safe default.
 *
 * Both structured lookups below resolve the module identically — a slot whose
 * provider is not registered IS the managed/env default, and a lookup that
 * throws must never break the call. Written once because the two answers steer
 * the same request: if they ever disagreed about which slots count as "known",
 * a call could take a plan for one model and a wire contract for another.
 */
function askProviderModule<T>(
    slot: NormalizedModel | undefined,
    fallback: T,
    ask: (mod: ProviderModule, slot: NormalizedModel) => T,
    what = 'provider lookup',
    organizationId?: string,
): T {
    const provider = slot?.provider as string | undefined;
    if (!provider || !slot?.model || !REGISTRY.has(provider)) {
        return fallback;
    }
    try {
        return ask(REGISTRY.get(provider), slot);
    } catch (err) {
        // The fallback keeps the call alive, but it is NOT free: falling back to
        // 'json_schema' means no contract is written into the prompt, so a route
        // that only accepts json_object would go out bare — #1916 again, with
        // nothing in the logs to explain it. Say so.
        logger.warn({
            message: `[structured-output] ${what} failed for ${provider}; using the default`,
            context: 'askProviderModule',
            error: err,
            // The slot carries no org (it is a resolved MODEL, not a tenant),
            // so the call's own organizationId is threaded in for traceability.
            metadata: { provider, model: slot?.model, organizationId },
        });
        return fallback;
    }
}

/**
 * The answer a structured call on this slot declares, for the window to hold:
 * the slot's own `maxOutputTokens` (else what the provider is sent with none),
 * with reasoning resolved as this executor does it (`none` by default, off
 * under a `suppress-thinking` plan). `LLM.run` re-sends the call to the
 * fallback, so the larger of the two. Undefined when neither declares one.
 */
export async function structuredCallAnswerTokens(
    slot: NormalizedModel | undefined,
): Promise<number | undefined> {
    const declaredBy = (model: NormalizedModel | undefined) =>
        declaredAnswerTokens(
            model,
            model?.maxOutputTokens && model.maxOutputTokens > 0
                ? model.maxOutputTokens
                : undefined,
            {
                reasoningEffortDefault: 'none',
                suppressReasoning:
                    resolveStructuredPlan(model) === 'suppress-thinking',
            },
        );
    const answers = (
        await Promise.all([
            declaredBy(slot),
            ...(slot?.fallback
                ? [declaredBy(slot.fallback as NormalizedModel)]
                : []),
        ])
    ).filter((tokens): tokens is number => tokens !== undefined);
    return answers.length ? Math.max(...answers) : undefined;
}

/**
 * Resolve the structured-call plan for a slot — a pure lookup over the provider's
 * `capabilities().structuredOutput` + `reasoningTraits()`. No slot (managed/env
 * default) → 'as-is' (the Fireworks default is a response_format model), unless
 * the env model's provider is declared. All the
 * per-model knowledge lives in the provider module; this is the single read.
 */
function resolveStructuredPlan(
    slot: NormalizedModel | undefined,
    organizationId?: string,
): StructuredCallPlan {
    // A declared env model is planned like the BYOK slot of the same provider:
    // an always-thinking Kimi refuses the forced tool_choice an 'as-is' plan sends.
    return askProviderModule(
        slot ?? (declaredEnvModel() as NormalizedModel | undefined),
        'as-is',
        (mod, s) =>
            planStructuredCall(
                mod.capabilities(s.model).structuredOutput,
                mod.reasoningTraits?.(s as any) ?? NON_REASONING_TRAITS,
            ),
        'structured-call plan',
        organizationId,
    );
}

/**
 * What a structured call for this slot actually puts ON THE WIRE — the module's
 * own `structuredOutputPolicy(cfg, opts)`, the one answer that can see the
 * provider id, the model, the baseURL AND what the caller asked for (see
 * providers/kernel/structured-output.ts).
 *
 * NO SLOT is the managed/env default, and it is NOT automatically 'json_schema'.
 * It does not go through the registry at all, so the question has to be answered
 * here: of the managed branches, only the self-hosted OpenAI-compatible one
 * (`resolveManagedSlot`'s inline exception) ANDs the caller's opt-out into its
 * own `supportsStructuredOutputs`. Once that route is marked json_schema-
 * unsupported for the process, it really does emit bare `json_object` — and
 * then it needs the contract exactly like any BYOK route, or a self-hosted
 * deployment reproduces #1916 with no way out (the 400 surfaces as an
 * APICallError, which no recovery branch below catches).
 *
 * Every other managed branch — Fireworks (flag hardcoded on), Gemini, Vertex,
 * Anthropic — ignores the opt-out and keeps sending the schema, so they stay
 * 'json_schema' and no prompt is added.
 */
function resolveWireStructuredMode(
    slot: NormalizedModel | undefined,
    opts: ProviderBuildOptions,
    organizationId?: string,
): StructuredOutputMode {
    if (!slot) {
        return opts.structuredOutputs === false &&
            resolveEnvProvider()?.kind === 'openai_compat'
            ? 'json_object'
            : 'json_schema';
    }
    return askProviderModule(
        slot,
        'json_schema',
        (mod, resolved) => resolveStructuredOutputPolicy(mod, resolved, opts),
        'wire-mode lookup',
        organizationId,
    );
}

/**
 * Write the JSON contract INTO the prompt. Used by every path where the wire
 * carries no schema of its own:
 *
 *   - `reroute-json` (always-thinking / no forced tool_choice),
 *   - the bare `json_object` first attempt (issue #1916),
 *   - the downgraded re-issue after a rejected/mismatched json_schema.
 *
 * Two things must be true of the result, and both are load-bearing:
 *   1. it states the SHAPE, or the model invents one and the parse mismatches;
 *   2. it contains the literal word "json" — OpenAI and every OpenAI-compatible
 *      proxy REJECT a `response_format: json_object` request outright otherwise
 *      ("'messages' must contain the word 'json' in some form"), with no
 *      recovery anywhere downstream. Verified live against the real OpenAI API
 *      (finder.agent.ts, 2026-09-17): same request, 400 without the sentence,
 *      200 with it.
 */
export function withJsonContract(
    system: string | undefined,
    schemaForPrompt?: string,
): string {
    const contract = schemaForPrompt
        ? `Return ONLY a JSON object that conforms EXACTLY to this JSON Schema (same property names, no extra keys):\n${schemaForPrompt}`
        : // No stringifiable schema (rare): the shape is lost, but the keyword —
          // the half that decides between a 400 and an answer — must not be.
          'Return ONLY a valid JSON object as your entire response.';
    return `${system ? `${system}\n\n` : ''}${contract}`;
}

/**
 * The same keyword, in the user turn. `withJsonContract` alone is enough for a
 * provider that reads the system prompt as a message, but an OpenAI-compatible
 * gateway that re-issues the call on the Responses API moves the system prompt
 * to `instructions`, and OpenAI's json_object check reads only the input
 * messages: "Response input messages must contain the word 'json' in some form
 * to use 'text.format' of type 'json_object'".
 */
export function withJsonUserHint(user: string): string {
    return `${user}\n\nRespond with the JSON object only.`;
}

/** A 429 the call recovered from is not an error to report to the org; the
 *  last one is, when the call gives up on it. */
function runReviewCall<T>(
    params: BaseReviewCallParams,
    mode: ReviewCallMode<T>,
): Promise<T> {
    const { timeoutMs, byokConfig } = params;
    if (
        timeoutMs == null ||
        byokConfig?.provider !== 'kodus' ||
        !enabledOffering(byokConfig.model)
    ) {
        return reportRateLimitOnlyIfFinal(() =>
            runReviewCallOnce(params, mode),
        );
    }

    // Only named waits pause the active budget. Bound combined cooldowns
    // and rate-limit windows even if the caller supplies no wall deadline.
    const clock = new RateLimitPausedClock();
    const deadline = AbortSignal.any([
        clock.timeoutSignal(timeoutMs),
        timeoutSignal(timeoutMs + RATE_LIMIT_WINDOW_BUDGET_MS),
    ]);
    return clock.run(async () => {
        try {
            return await reportRateLimitOnlyIfFinal(() =>
                runReviewCallOnce(params, mode, deadline),
            );
        } catch (error) {
            // Let reporting see a wait's original 429 cause before restoring
            // the timeout reason lost by an abortable sleep.
            if (deadline.aborted && !params.signal?.aborted)
                throw deadline.reason;
            throw error;
        }
    });
}

async function runReviewCallOnce<T>(
    params: BaseReviewCallParams,
    mode: ReviewCallMode<T>,
    deadline?: AbortSignal,
): Promise<T> {
    const {
        byokConfig,
        system,
        user,
        runName,
        organizationId,
        attrs,
        timeoutMs,
        defaultModelOverride,
        telemetryMetadata,
        spanName,
        temperature: temperatureOverride,
        maxOutputTokens: maxOutputTokensOverride,
        providerOptions: providerOptionsOverride,
        suppressReasoning: callerSuppressReasoning,
        promptCache,
    } = params;

    const callSignal =
        deadline && params.signal
            ? AbortSignal.any([deadline, params.signal])
            : (deadline ?? params.signal);

    const mainSlot = byokConfig;

    // ONE montagem — the SAME `resolveModelConfig` every other consumer uses,
    // not a 2nd hand-rolled copy. It builds the model (BYOK slot or managed
    // default), wraps it in the BYOK limiter + failure reporter, and derives
    // callOptions + providerOptions + modelName from the shared primitives. The
    // executor now only *executes* the assembled invocation.
    //
    // `reasoningEffortDefault: 'none'` preserves the review policy: an UNSET slot
    // adds NO reasoning (resolveModelConfig otherwise defaults to 'low'). The
    // slot's own effort/override still win. OpenRouter pins ride the slot through.
    // Telemetry metadata is intentionally NOT forwarded here (providerOptions is
    // grouping-agnostic; the span's telemetry is built in `call` below). Computed
    // once — the same model + reasoning is reused by the D-00c re-issue below.
    // Structured mode may send `response_format: json_schema`. Some providers
    // advertise support but reject it at runtime (Gemini / some proxies) — build
    // a helper so the same invocation can be re-issued with json_schema OFF, and
    // skip json_schema up front for a slot already proven to reject it.
    const structuredMode = mode.modelOptions.structuredOutputs === true;

    // The per-model structured plan (providers own the traits; this is a pure
    // lookup). 'suppress-thinking' → force reasoning off for the forced-tool_choice
    // call; 'reroute-json' → skip Output.object entirely and read a prompt-schema'd
    // JSON text so thinking may stay on (always-thinking Kimi k2.7-code/k3, GLM,
    // Claude Fable/Mythos); 'as-is' → normal. Text calls never plan.
    const structuredPlan: StructuredCallPlan = structuredMode
        ? resolveStructuredPlan(mainSlot, organizationId)
        : 'as-is';
    // Either the per-model plan demands it (a disable-able model that would 400
    // on forced tool_choice + thinking), or the caller asked because the work
    // itself does not benefit from reasoning.
    const suppressReasoning =
        structuredPlan === 'suppress-thinking' ||
        callerSuppressReasoning === true;

    const buildInvocation = (structuredOutputs: boolean) =>
        resolveModelConfig(mainSlot, {
            runName,
            // Only the structured path toggles the flag; text keeps its own
            // modelOptions untouched (asserted: text sends no structured arg).
            modelOptions: structuredMode
                ? { ...mode.modelOptions, structuredOutputs }
                : mode.modelOptions,
            // Force reasoning off only when the plan says so (a disable-able model
            // that would 400 on forced tool_choice + thinking). 'reroute-json' and
            // 'as-is' keep the slot's reasoning — the reroute has no tool_choice.
            suppressReasoning,
            defaultModelOverride,
            organizationId,
            reasoningEffortDefault: 'none',
            openrouterProviderOrder: (mainSlot as any)?.openrouterProviderOrder,
            openrouterAllowFallbacks: (mainSlot as any)
                ?.openrouterAllowFallbacks,
        });

    const sentJsonSchema = structuredMode && mayUseJsonSchema(mainSlot);

    // What the request will ACTUALLY carry. 'json_schema' → response_format
    // holds the schema; 'none' → it rides the protocol's own channel (the
    // Anthropic wire's output_config / a forced tool); both are a contract the
    // model can read. 'json_object' is NOT: the body says "answer
    // JSON" and nothing else, so unless the caller writes the shape and the
    // keyword into the prompt the model invents a shape (silent mismatch) or the
    // provider rejects the request outright ("must contain the word 'json'"),
    // and dedup fails open and publishes every duplicate (issue #1916).
    //
    // `sentJsonSchema` goes to the MODULE rather than being applied out here: it
    // is what the caller ASKED for, and only the builds that consume the option
    // actually drop the schema when it is false. A native-SDK build (openai,
    // azure, gemini, vertex) ignores it and keeps sending the schema, so
    // downgrading here would tell the executor the wire went bare when it did
    // not — the declaration-vs-wire drift this whole change exists to remove.
    const wireStructuredMode: StructuredOutputMode = structuredMode
        ? resolveWireStructuredMode(
              mainSlot,
              { structuredOutputs: sentJsonSchema },
              organizationId,
          )
        : 'json_schema';
    // The first attempt must carry the contract itself on that route — the
    // recovery ladder below only ever ran AFTER a failure, and for the 400 class
    // there is no failure it can catch.
    const schemaOnlyInPrompt =
        structuredMode && wireStructuredMode === 'json_object';
    const mainSystem = schemaOnlyInPrompt
        ? withJsonContract(system, mode.schemaForPrompt)
        : system;
    const {
        model: mainModel,
        modelName: mainModelName,
        callOptions,
        providerOptions,
    } = buildInvocation(sentJsonSchema);

    // No 2nd-model cascade: every attempt is the same resolved model. Tag
    // BYOK-vs-system so deriveTu attributes the spend correctly (resolved main
    // slot = the org's own key; no slot = managed/env default) — derived from
    // slot presence, never key material. `fallback` defaults false but a caller
    // may set attrs.fallback to mark its OWN retry (kody-rules raw-JSON re-issue).
    // ONE usage identity for the span — derived from the resolved slot, so every
    // caller's cost span carries the billing keys (byokModelId / credentialId)
    // that only the dedup pass used to record by hand. Caller context
    // (organizationId + attrs.prNumber/…) rides the attrs, applied at span start.
    const identity = agentModelIdentity(mainSlot);
    const spanAttrs = {
        ...(attrs ?? {}),
        fallback: (attrs?.fallback as boolean | undefined) ?? false,
        type:
            (attrs?.type as string | undefined) ??
            (mainSlot ? 'byok' : 'system'),
        ...(organizationId ? { organizationId } : {}),
    };

    // Resolved once: every attempt below runs the same model.
    const cacheHint = promptCache
        ? resolvePrefixCacheHint({
              provider: mainSlot?.provider as string | undefined,
              model: mainSlot?.model ?? mainModelName,
              baseURL: mainSlot?.baseURL,
          })
        : undefined;

    const request = (
        model: LanguageModel,
        modelName: string,
        systemOverride?: string,
        extraAttrs?: Record<string, unknown>,
        // The reroute-json path overrides the output channel: plain generateText
        // (NO Output.object → NO forced tool_choice) + a text→object extractor, so
        // an always-thinking model produces structured output without a 400.
        override?: {
            outputArgs?: Record<string, unknown>;
            extract?: (r: any) => T | Promise<T>;
            /** The user turn when the wire carries no schema (json_object). */
            prompt?: string;
        },
    ): Promise<T> => {
        // Cap hung provider calls at `timeoutMs` (default 10min) instead of the
        // 30min agent-level fallback; also feeds the BYOK limiter cancellation.
        // Kept here so a span can tell an abort from any other failure (#2389).
        const ownTimeout = deadline
            ? undefined
            : timeoutSignal(timeoutMs ?? LLM_CALL_TIMEOUT_MS);
        const signal =
            deadline && callSignal
                ? AbortSignal.any([callSignal])
                : callSignal && ownTimeout
                  ? AbortSignal.any([ownTimeout, callSignal])
                  : (callSignal ?? ownTimeout);
        const cached = applyOneShotCache({
            system: systemOverride ?? system,
            prompt: override?.prompt ?? user,
            cache: promptCache,
            hint: cacheHint,
            providerOptions: providerOptionsOverride ?? providerOptions,
        });
        if (cached.droppedAutoCache) {
            logAutomaticCacheDropped(runName, organizationId, attrs ?? {});
        }
        const cacheAttrs = {
            ...(cached.marked.length
                ? { promptCacheMarked: cached.marked.join(',') }
                : {}),
            ...(cached.userBreakpoints
                ? { promptCacheUserBreakpoints: cached.userBreakpoints }
                : {}),
            ...(cached.skipped ? { promptCacheSkipped: cached.skipped } : {}),
            ...(cached.droppedAutoCache
                ? { promptCacheAutoDropped: true }
                : {}),
        };
        const exec = () =>
            tracedGenerateText({
                model: model as any,
                ...cached.args,
                // Output mode: structured spreads `output: Output.object`, text
                // spreads nothing (plain generateText → r.text).
                ...(override?.outputArgs ?? mode.outputArgs),
                // Per-model tuning (temperature / max-output) from the ONE
                // montagem above — the review path can't silently drop it again.
                // Resolve maxOutputTokens explicitly: a plain spread of callOptions
                // would leave maxOutputTokens unset on Anthropic-wire non-Claude
                // slots (where resolveSlotCallOptions sets defaultMaxOutputTokens
                // instead), causing the SDK to silently floor output at 4096.
                ...callOptions,
                maxOutputTokens:
                    callOptions.maxOutputTokens ?? callOptions.defaultMaxOutputTokens,
                // Caller overrides win over the slot's callOptions (fixed-tuning
                // demo paths); unset → the slot's own values above stand.
                ...(temperatureOverride != null
                    ? { temperature: temperatureOverride }
                    : {}),
                ...(maxOutputTokensOverride != null
                    ? { maxOutputTokens: maxOutputTokensOverride }
                    : {}),
                // Provider-specific reasoning/thinking + OpenRouter routing (the
                // other SDK channel; empty when the slot sets none). A caller
                // override (e.g. Gemini thinking off) replaces the slot-derived one.
                // A cache marker may add its request-level options here.
                providerOptions: cached.providerOptions,
                // Pin the AI SDK's OWN retry to 0 (ai@7 defaults to 2) so it can't
                // stack under the app-level D-00c re-issue and the wrapper catch.
                maxRetries: 0,
                // A secondary pass may pass a shorter budget (see `signal`).
                abortSignal: signal,
                ...toAiSdkTelemetryArgs(
                    buildLangfuseTelemetry(
                        runName,
                        telemetryMetadata ?? { organizationId },
                    ),
                ),
            } as any);

        // Wrap the call in the app's observability span (reads usage from
        // result.usage). Resolved from the LLM observability PORT — the app
        // registers it once at bootstrap; a bare caller that never registered
        // one runs directly (still gets the limiter, reasoning, timeout and
        // retry — only the span is skipped).
        const observability = getLlmObservability();
        const run = observability
            ? observability.runAiSdkLLMInSpan<any>({
                  spanName: spanName ?? runName,
                  runName,
                  model: modelName,
                  // Billing keys from the ONE identity — parity with the old
                  // recordAgentRunUsage(agentModelIdentity(slot)) the dedup used.
                  byokModelId: identity.byokModelId,
                  credentialId: identity.credentialId,
                  // Routing task + fallback flag the slot carried down from
                  // resolveTaskSlot (route = the LlmTask, not the tier).
                  route: mainSlot?.route,
                  usedFallback: mainSlot?.usedFallback,
                  // Every review call builds its SDK telemetry (falling back
                  // to the org id), so every one is traced.
                  traced: true,
                  attrs: { ...spanAttrs, ...(extraAttrs ?? {}), ...cacheAttrs },
                  exec,
                  signal,
                  // The one request was out when the deadline aborted it: its
                  // input is the known gap, never billed (#2389).
                  attrsOnError: () =>
                      abortedInFlightAttrs(
                          signal,
                          () =>
                              `${systemOverride ?? system}\n${override?.prompt ?? user}`,
                      ),
              })
            // A tool can invoke another model inside a pinned agent loop.
            // Without a span, isolate its receipt here just as the port does.
            : mainSlot?.provider === 'kodus'
              ? kodusCall.run({ requests: 0, durationMs: 0 }, exec)
              : exec();

        return run.then(
            (r: any) => {
                reportUsage(r?.usage, { modelName, runName });
                return (override?.extract ?? mode.extract)(r);
            },
            (error: unknown) => {
                // A failed parse was still answered and billed.
                reportUsageFromError(error, { modelName, runName }, signal);
                throw error;
            },
        );
    };

    // Every request this call sends (the first, a re-ask, a reroute, a
    // re-issue) waits each window a per-minute 429 names, up to 180 s of
    // windows for the whole call (#2130). Calls sharing one limit are
    // admitted a window or two later; a request that met the 429 and gave up
    // dropped a review's Kody Rules (QA of #2700) or a re-ask (QA of #2803,
    // S8b). The wait happens between requests, outside each request's own
    // timeout. A slot in its cooldown hands the 429 to the fallback at once
    // when there is one (the fallback is its own slot); with none, the call
    // waits: the limiter holds it until the cooldown ends.
    // Waiting its turn in a busy queue (up to 15 minutes of windows) needs a
    // way to stop: a call with no signal, or with a fallback to move to,
    // keeps the 180 s budget.
    const hasFallback = !!(mainSlot as { fallback?: unknown } | undefined)
        ?.fallback;
    const windowBudget = newWindowBudget(
        rateLimitKey(mainSlot, organizationId),
        params.signal && !hasFallback ? undefined : RATE_LIMIT_WINDOW_BUDGET_MS,
    );
    const slotInCooldown = () =>
        !!getLimiterForSlot({
            slot: mainSlot,
            organizationId,
        })?.isInCooldown();
    const handToFallback = () => hasFallback && slotInCooldown();
    const cooldown = new KodusWaitBudget(RATE_LIMIT_WINDOW_BUDGET_MS);
    const call = (...args: Parameters<typeof request>): Promise<T> =>
        retryThroughNamedWindows(
            async () => {
                for (;;) {
                    try {
                        return await request(...args);
                    } catch (err) {
                        if (
                            hasFallback ||
                            !(err instanceof KodusRouteCooling) ||
                            !cooldown.take(err)
                        )
                            throw err;

                        await waitRateLimitWindow(
                            err.retryAfterMs,
                            callSignal,
                            err,
                        );
                    }
                }
            },
            {
                provider: mainSlot?.provider,
                budget: windowBudget,
                mayWait: () => !handToFallback(),
                signal: callSignal,
            },
        );

    // A 429 that reaches here either spent the call's window budget (it is
    // marked exhausted and goes to the fallback) or named no window. The
    // latter gets one re-issue after a 2-4 s wait, never an instant re-fire,
    // unless the call already waited a window: a second 429 means the limit
    // is not a passing burst (a spent plan window answers 429 for hours), so
    // it is marked exhausted and the model failover moves the call to the
    // org's fallback. A re-issue that meets a named window waits it like any
    // request (`call`).
    const reissueAfterRateLimit = async (
        err: unknown,
        reissue: () => Promise<T>,
    ): Promise<T> => {
        if (
            retriesWereExhausted(err) ||
            windowBudget.reissues > 0 ||
            handToFallback()
        ) {
            throw markRetriesExhausted(err);
        }
        await waitRateLimitWindow(
            jitteredBackoffMs(1, RATE_LIMIT_RETRY_DELAY_MS),
            callSignal,
            err,
        );
        try {
            return await reissue();
        } catch (retryErr) {
            if (
                classifyLLMError(retryErr).category ===
                LlmErrorCategory.RATE_LIMIT
            ) {
                throw markRetriesExhausted(retryErr);
            }
            throw retryErr;
        }
    };

    // ONE re-issue in json_object mode with the schema written INTO the prompt —
    // the shared recovery for both "provider rejected json_schema" and "model
    // returned an unparseable/mismatched object". json_object does NOT send the
    // schema to the provider, so without the prompt contract the model invents
    // its own shape and the parse silently mismatches (the dedup keep-all class,
    // issue #1786). `reason` is stamped on the re-issue span so a recovery is
    // observable instead of silent. Skipped by the caller when schemaForPrompt is
    // unset (a byte-identical retry would add nothing).
    //
    // Since #1916 a route that was ALREADY json_object carries this same contract
    // on its first attempt, so for those the re-issue is no longer a different
    // request — it is a second sample of the same one. That is still worth one
    // call after a parse failure (the same prompt formats differently on a
    // non-zero temperature), but it is a retry, not a recovery: the SCHEMA-
    // rejection branch below no longer routes here for them.
    const reissueDowngraded = async (reason: string): Promise<T> => {
        const downgraded = buildInvocation(false);
        const downgradedSystem = withJsonContract(system, mode.schemaForPrompt);
        try {
            return await call(
                downgraded.model,
                downgraded.modelName,
                downgradedSystem,
                { structuredRecovery: reason },
                { prompt: withJsonUserHint(user) },
            );
        } catch (err) {
            // The re-ask gets the same free repair as the first attempt: a
            // conforming object inside a markdown fence is an answer, not a
            // failure. A shape mismatch still propagates (bounded: no 3rd call).
            const repaired = await salvageStructuredError<T>(
                err,
                mode.validatingSchema,
                // Already the re-ask: nothing follows it.
                { lastChance: true },
            );
            if (repaired !== undefined) {
                logger.warn({
                    message: `[structured-output] recovered ${runName} re-ask via deterministic JSON repair`,
                    context: 'runReviewCall',
                    metadata: { runName, organizationId, reason },
                });
                return repaired;
            }
            // Already the second request: a 429 here goes to the fallback.
            if (
                classifyLLMError(err).category === LlmErrorCategory.RATE_LIMIT
            ) {
                throw markRetriesExhausted(err);
            }
            throw err;
        }
    };

    // reroute-json: the model is always-thinking + forced-tool_choice (Kimi
    // k2.7-code/k3, Claude Fable/Mythos) OR its endpoint has no forced tool_choice
    // at all (GLM = auto-only). Either way Output.object can't be used — so issue a
    // PLAIN generateText with the schema written into the prompt (no tool_choice)
    // and parse+validate the text. Thinking stays ON (compatible without tool
    // forcing). This is the universal floor that closes the whole always-thinking
    // class, not a per-model special case.
    if (structuredPlan === 'reroute-json') {
        const inv = buildInvocation(false);
        const reroutedSystem = withJsonContract(system, mode.schemaForPrompt);
        const noValidObject = new WeakSet<Error>();
        const reroute = (recovery?: string) =>
            call(
                inv.model,
                inv.modelName,
                reroutedSystem,
                {
                    structuredReroute: 'thinking-forced-tool_choice',
                    ...(recovery ? { structuredRecovery: recovery } : {}),
                },
                {
                    outputArgs: {}, // plain generateText — no Output.object, no tool_choice
                    ...(recovery ? { prompt: withJsonUserHint(user) } : {}),
                    extract: async (r: any) => {
                        const ended = endedOnItsOwn(r?.finishReason);
                        const value = await repairAndValidate<T>(
                            mode.validatingSchema,
                            (r?.text ?? '') as string,
                            // The re-ask is the last request this path makes.
                            { lastChance: !!recovery && ended },
                        );
                        if (value === undefined) {
                            const e = new Error(
                                `[structured-output] reroute-json produced no valid object for ${runName}`,
                            );
                            // A reply cut off by the token limit, a filter or
                            // an unnamed upstream stop re-asks into the same
                            // wall: thrown as is, like the text path.
                            if (ended) {
                                noValidObject.add(e);
                            }
                            throw e;
                        }
                        return value;
                    },
                },
            );
        try {
            return await reroute();
        } catch (err) {
            // No valid object is repairAndValidate's "re-ask" (a reply cut off
            // after a quoted code block, or valid objects on both sides of one):
            // the same one re-ask the text path gives a schema mismatch, through
            // the reroute itself, since Output.object is what this model rejects.
            if (err instanceof Error && noValidObject.has(err)) {
                try {
                    return await reroute('reroute-no-valid-object');
                } catch (again) {
                    // Already the second request: a 429 here goes to the fallback.
                    if (
                        classifyLLMError(again).category ===
                        LlmErrorCategory.RATE_LIMIT
                    ) {
                        throw markRetriesExhausted(again);
                    }
                    throw again;
                }
            }
            // Otherwise only a 429 earns the re-issue.
            if (
                classifyLLMError(err).category !== LlmErrorCategory.RATE_LIMIT
            ) {
                throw err;
            }
            return await reissueAfterRateLimit(err, reroute);
        }
    }

    try {
        return await call(
            mainModel,
            mainModelName,
            mainSystem,
            undefined,
            schemaOnlyInPrompt ? { prompt: withJsonUserHint(user) } : undefined,
        );
    } catch (err) {
        // json_schema → json_object fallback. A structured provider that
        // advertised support but rejected the json_schema body at runtime
        // (Gemini / some proxies): cache the slot so future structured calls skip
        // json_schema, then re-issue ONCE with response_format=json_object. Fires
        // only when we actually sent json_schema — the error is definitionally
        // proof we did — so a json_object attempt never triggers a byte-identical
        // retry. Folds `withStructuredOutputFallback` into the ONE executor, so
        // every structured LLM.run caller gets this resilience, not just dedup.
        if (
            sentJsonSchema &&
            // On the json_object route the schema was never on the wire (the
            // flag only asks the SDK for it), so this error is not about schema
            // support — and the re-issue would be byte-identical to the attempt
            // that just failed, since the contract is already in the prompt.
            wireStructuredMode !== 'json_object' &&
            isJsonSchemaUnsupportedError(err)
        ) {
            // The provider advertised json_schema but rejected the body at
            // runtime — a slot-level fact: cache it so future structured calls
            // skip json_schema, then re-issue once in json_object mode.
            markJsonSchemaUnsupported(mainSlot);
            return await reissueDowngraded('json-schema-unsupported');
        }

        // Structured parse/validation failure: `Output.object` threw
        // NoObjectGeneratedError (`.text` = raw output, `.cause` = JSONParseError
        // when it wasn't JSON, or TypeValidationError when it was valid JSON of
        // the wrong shape — the latter only fires now that the wire schema is
        // guaranteed to validate; see ensureValidatingSchema / #1786). Recover in
        // two tiers: (a) free deterministic repair for a pure PARSE error (fence /
        // prose / trailing comma), then (b) ONE model re-ask in json_object mode
        // with the schema in the prompt. NOT a slot-level fault — never mark the
        // slot unsupported. Bounded: the re-ask's own failure propagates.
        if (structuredMode && NoObjectGeneratedError.isInstance(err)) {
            // (a) free deterministic repair for a pure PARSE error — the shared
            // salvage returns undefined for a shape mismatch (needs the model).
            const repaired = await salvageStructuredError<T>(
                err,
                mode.validatingSchema,
            );
            if (repaired !== undefined) {
                logger.warn({
                    message: `[structured-output] recovered ${runName} via deterministic JSON repair (no model re-ask)`,
                    context: 'runReviewCall',
                    metadata: { runName, organizationId },
                });
                return repaired;
            }
            // (a2) free deterministic SHAPE recovery: the model returned valid
            // JSON of the wrong shape — a bare array (`[]`/`[{…}]`) or a known
            // wrapper — instead of the envelope. `salvageStructuredError` bails
            // on this (it only repairs+revalidates, and a shape that fails the
            // wire schema stays failed), and the re-ask below spends a model call
            // the same model tends to flub identically. Re-shape it against the
            // wire key and re-validate against the exact contract FIRST. This is
            // the kody-rules shard's dominant failure: `[]` ("no violations") →
            // `{violations:[]}` = a clean review, not a shard error (#1786 / prod
            // audit 2026-09); a bare array WITH violations is recovered rather
            // than silently dropped when a sibling shard posts.
            //
            // The bad value comes from EITHER cause: a TypeValidationError
            // carries the parsed `.value` (the model emitted valid JSON of the
            // wrong shape); a JSONParseError means the raw text didn't parse
            // as-is (e.g. `[]` followed by prose) — extract+parse it from `.text`
            // so the same re-shape covers the "array vazio como texto" class.
            const cause = (err as { cause?: unknown }).cause;
            let badValue: unknown;
            let haveBadValue = false;
            // Opt-in per caller (mode.recoverShape) — every other caller keeps the
            // plain "wrong shape → re-ask (signal, not silent)" contract untouched.
            if (mode.recoverShape) {
                if (TypeValidationError.isInstance(cause)) {
                    badValue = (cause as { value?: unknown }).value;
                    haveBadValue = true;
                } else if (JSONParseError.isInstance(cause)) {
                    const text = (err as { text?: unknown }).text;
                    const extracted =
                        typeof text === 'string'
                            ? extractJsonFromText(text)
                            : null;
                    if (extracted != null) {
                        try {
                            badValue = JSON.parse(extracted);
                            haveBadValue = true;
                        } catch {
                            haveBadValue = false;
                        }
                    }
                }
            }
            if (
                mode.envelopeKey &&
                mode.validatingSchema != null &&
                haveBadValue
            ) {
                const shaped = normalizeEnvelope(
                    badValue,
                    mode.envelopeKey,
                    [],
                    {
                        liftEmptyArray: true,
                    },
                );
                if (shaped !== badValue) {
                    const wireSchema = asSchema(mode.validatingSchema as any);
                    const check =
                        typeof wireSchema.validate === 'function'
                            ? await wireSchema.validate(shaped)
                            : { success: true as const, value: shaped };
                    if (check.success) {
                        logger.warn({
                            message: `${LLM_ENVELOPE_TAG} recovered ${runName} via deterministic envelope re-shape (bare array/wrapper → {${mode.envelopeKey}}) — no model re-ask`,
                            context: 'runReviewCall',
                            metadata: { runName, organizationId },
                        });
                        return check.value as T;
                    }
                }
            }
            if (mode.schemaForPrompt) {
                return await reissueDowngraded('schema-mismatch');
            }
            throw err;
        }

        // D-00c latency guard — the SINGLE app-level retry owner (the AI SDK's
        // own retry is pinned to 0 above; the wrapper catch only classifies +
        // arms cooldown, it never retries). Exactly ONE same-model re-issue,
        // bounded and cooldown-aware. This is NOT the removed model fallback: it
        // re-runs the SAME resolved model, once; a re-issue failure propagates
        // (no 2nd model — attrs.fallback stays false).
        const category = classifyLLMError(err).category;

        // Preserved verbatim (Phase 0 Pitfall 3): a genuinely aborted /
        // hard-timed-out call is NEVER re-issued — classifyLLMError lumps
        // AbortError / [HARD-TIMEOUT] into TRANSIENT, yet re-running a slow /
        // already-timed-out call just burns the whole 10-min budget again. The
        // re-issue reuses the same call() closure and its existing
        // timeoutSignal(LLM_CALL_TIMEOUT_MS)/hardTimeout chain — no fresh budget.
        if (isAbortOrHardTimeout(err)) {
            throw err;
        }

        // Cooldown-aware: after a classified RATE_LIMIT the wrapper armed the
        // slot's limiter with cooldownMs. Never re-issue into a cooling slot
        // (arm-then-honor) — an immediate re-fire would just hammer the
        // rate-limited provider.
        if (category === LlmErrorCategory.RATE_LIMIT) {
            return await reissueAfterRateLimit(err, () =>
                call(
                    mainModel,
                    mainModelName,
                    mainSystem,
                    undefined,
                    schemaOnlyInPrompt
                        ? { prompt: withJsonUserHint(user) }
                        : undefined,
                ),
            );
        }
        if (slotInCooldown()) {
            throw err;
        }

        // The ONE bounded same-model re-issue: a transient (5xx / network) blip.
        // Full-jitter backoff first (shared policy) so N parallel shards hitting
        // the same blip don't re-fire in lockstep — the thundering-herd the
        // immediate re-issue caused. One re-issue only; a re-issue failure
        // still propagates, and a 429 on it goes to the fallback like the
        // other re-issues' do.
        if (category === RETRYABLE_CATEGORY) {
            await sleep(jitteredBackoffMs(1), callSignal);
            try {
                return await call(mainModel, mainModelName, mainSystem);
            } catch (retryErr) {
                if (
                    classifyLLMError(retryErr).category ===
                    LlmErrorCategory.RATE_LIMIT
                ) {
                    throw markRetriesExhausted(retryErr);
                }
                throw retryErr;
            }
        }
        throw err;
    }
}

/**
 * Run a STRUCTURED-output call on the ONE resolved review model (BYOK or the
 * managed default). No 2nd-model fallback: a failure/timeout throws (bar the
 * single same-model latency-guard re-issue). Returns the parsed object validated
 * against `schema`.
 */
export async function runStructuredReviewCall<S extends z.ZodType | Schema>(
    params: StructuredReviewCallParams<S>,
): Promise<
    S extends z.ZodType ? z.infer<S> : S extends Schema<infer T> ? T : never
> {
    const { schema, runName, organizationId } = params;

    // A raw zod schema would go through the AI SDK's zodSchema(), whose
    // INPUT-side conversion drops `.optional()` fields from `required` —
    // OpenAI strict structured outputs 400 on that, which silently killed
    // kody-rules shards and guidance-file extraction for BYOK-OpenAI orgs.
    // Convert centrally so every caller (present and future) sends a
    // strict-compatible wire schema; AI-SDK Schema objects pass through
    // untouched (the caller already controls its wire format).
    let wireSchema: unknown = schema;
    if (schema instanceof z.ZodType) {
        try {
            wireSchema = zodToStrictWireSchema(schema);
        } catch (err) {
            // Unconvertible zod shape — fall back to the SDK's own
            // conversion rather than failing the call outright. That
            // fallback still 400s on OpenAI strict when the schema has
            // optional fields, so make the degradation loud: this is the
            // exact silence that hid the shard/extraction failures.
            logger.warn({
                message: `[strict-wire-schema] conversion failed for ${runName}; falling back to raw zod schema (OpenAI-strict callers may reject it): ${err instanceof Error ? err.message : String(err)}`,
                context: 'runStructuredReviewCall',
                metadata: { runName, organizationId, err },
            });
            wireSchema = schema;
        }
    }

    // The wire's plain JSON body — reused for the prompt contract AND the
    // envelope-key derivation below.
    const jsonForm =
        wireSchema && typeof wireSchema === 'object'
            ? ((wireSchema as { jsonSchema?: unknown }).jsonSchema ??
              wireSchema)
            : undefined;

    // Stringify the wire JSON schema so the json_object fallback can put the
    // contract into the prompt (the model gets no schema in json_object mode).
    // Fail-soft: an unstringifiable schema just skips the prompt augmentation.
    let schemaForPrompt: string | undefined;
    try {
        if (jsonForm) schemaForPrompt = JSON.stringify(jsonForm);
    } catch {
        schemaForPrompt = undefined;
    }

    // Derive the single top-level envelope key (`required[0]`, else the first
    // property) so the executor can deterministically re-shape a bare array /
    // wrapper into `{[key]:…}` on a TypeValidationError before the model re-ask.
    // Undefined when the schema has no single obvious key (→ no re-shape, the
    // re-ask still runs).
    let envelopeKey: string | undefined;
    const jf = jsonForm as
        { required?: unknown; properties?: unknown } | undefined;
    if (jf && typeof jf === 'object') {
        const required = Array.isArray(jf.required) ? jf.required : [];
        if (typeof required[0] === 'string') {
            envelopeKey = required[0];
        } else if (jf.properties && typeof jf.properties === 'object') {
            envelopeKey = Object.keys(jf.properties)[0];
        }
    }

    // Guarantee the schema actually VALIDATES: a raw jsonSchema() caller (dedup)
    // has no validate fn, so Output.object would parse but never check the shape
    // and a renamed-key object slips through (issue #1786). Zod strict-wire
    // schemas already validate and pass through untouched.
    const validatingSchema = ensureValidatingSchema(wireSchema);

    return runReviewCall(params, {
        modelOptions: { structuredOutputs: true },
        outputArgs: {
            output: Output.object({ schema: validatingSchema as any }),
        },
        extract: (r) => readOutput(r),
        schemaForPrompt,
        // The executor's shared salvage repairs a parse failure against this exact
        // schema before escalating to the model re-ask (never returns bad data).
        validatingSchema,
        envelopeKey,
        recoverShape: params.recoverEnvelopeShape === true,
    });
}

/**
 * Run a PLAIN-TEXT call on the ONE resolved review model — same model policy,
 * reasoning, limiter, span and D-00c retry as the structured path, but no schema:
 * returns the raw generated string (e.g. the PR summary). This is the text half
 * of the single review executor, so a prose call can't drift back into a
 * hand-rolled `buildModelFromSlot` + telemetry copy.
 */
export async function runTextReviewCall(
    params: TextReviewCallParams,
): Promise<string> {
    return runReviewCall(params, {
        modelOptions: {},
        outputArgs: {},
        extract: (r) => (r.text ?? '') as string,
    });
}
