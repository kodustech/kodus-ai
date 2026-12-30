import { kodusCall } from './providers/kodus/receipt';
import { BYOKQueueTimeout, wasAbortedBeforeSlot } from './byok-limiter';
import { type KodusAttempt, kodusAttempt, KodusRouteCooling, KodusRouteNotStarted, KodusWaitBudget } from './providers/kodus/route-error';
/**
 * The AGENT-LOOP half of `LLM.run` — a tool-driven, multi-step model call.
 *
 * `runReviewCall` (structured-review-call.ts) is the one-SHOT half: one prompt,
 * one response. This is the LOOP half: the AI SDK's `generateText` with `tools`
 * + `stopWhen` runs many steps (call tool → read result → decide → repeat) until
 * it answers or hits `maxSteps`. Both halves are reached through the SAME
 * `LLM.run`; the only difference is whether `loop` is present.
 *
 * The point of this file: the model concerns live HERE, once — never re-hand-rolled
 * by the agent runner. It owns exactly what the one-shot owns:
 *   - access   : slot → model (BYOK or managed) via `resolveModelConfig`
 *   - tuning   : temperature / maxOutputTokens from the slot's callOptions
 *   - reasoning: providerOptions from the slot
 *   - cache    : the prompt-cache breakpoints (system + latest user + last tool),
 *                a provider concern — applied here because we know the slot
 *   - repair   : `repairToolCall` re-issues against THIS model (never a system one)
 *   - tracing  : ONE observability span that records the run's usage (aggregate)
 *
 * The harness runner supplies only the LOOP seams (`tools`, `maxSteps`,
 * `stopWhen`/`prepareStep`/`onStepFinish` built from its policies) and the
 * messages — no model, no tuning, no span. It maps the returned result onto its
 * own RunState. This file never imports the harness (keeps the dependency arrow
 * agent-harness → @libs/llm; the seams are plain AI SDK shapes it forwards).
 */
import {
    generateText,
    RetryError,
    stepCountIs,
    wrapLanguageModel,
    type LanguageModel,
    type ModelMessage,
} from 'ai';

import type { LanguageModelV4CallOptions, LanguageModelV4Usage } from '@ai-sdk/provider';

import type { NormalizedModel } from '@libs/llm/byok-config';
import { resolveModelConfig } from '@libs/llm/model-invocation';
import { agentModelIdentity } from '@libs/llm/model-identity';
import { mergeVendorOptions } from '@libs/llm/one-shot-cache';
import { applyCacheBreakpoints } from '@libs/llm/prompt-cache';
import { conversationCacheControl } from '@libs/llm/system-cache';
import { repairInvalidToolInput } from '@libs/llm/repair-tool-call';
import { getLlmObservability } from '@libs/llm/llm-observability';
import {
    createStepUsageTally,
    type AiSdkUsageInput,
} from '@libs/llm/ai-sdk-usage';
import { meteredRequest, reportUsage } from '@libs/llm/usage-meter';
import { abortedInFlightAttrs } from '@libs/llm/aborted-in-flight';
import {
    hardTimeout,
    timeoutSignal,
    AGENT_TIMEOUT_MS,
} from '@libs/llm/llm-call';
import {
    classifyLLMError,
    isTerminalCategory,
    LlmErrorCategory,
    retriesWereExhausted,
} from '@libs/llm/error-classifier';
import { RATE_LIMIT_WINDOW_BUDGET_MS, sleep } from '@libs/llm/retry-policy';
import {
    newWindowBudget,
    rateLimitKey,
    reportRateLimitOnlyIfFinal,
    retryThroughNamedWindows,
    waitRateLimitWindow,
} from '@libs/llm/rate-limit-window';
import {
    buildLangfuseTelemetry,
    toAiSdkTelemetryArgs,
    type LangfuseTelemetryMetadata,
} from '@libs/core/log/langfuse';

/**
 * Per-step retries for the agentic loop, after the AI SDK's own: 2 s, 4 s and
 * 8 s apart (or the provider's retry header under a minute), on the errors
 * the SDK marks retryable. Some BYOK providers (Neuralwatt/GLM, Synthetic,
 * Z.AI) intermittently return empty response bodies (output: null,
 * usage.total: 0) — fast failures, so 3 retries (4 attempts) survives them
 * without extending the per-call timeout.
 *
 * A 429 that names a window is not one of these: it waits each window the
 * limit names, as a one-shot call does (`retryThroughNamedWindows`). With a
 * count of four, steps sharing one per-minute limit gave up on 429s the
 * limit admitted a window later (#2130 QA of #2803). A spent key or a bad
 * key is never retried: the fallback, if any, serves at once.
 */
const AGENT_STEP_MAX_RETRIES = 3;
const AGENT_STEP_FIRST_BACKOFF_MS = 2_000;

/** The AI SDK's own test for a retryable failure (an API call or gateway
 *  error it flagged), read without importing its provider packages. */
function sdkWouldRetry(err: unknown): boolean {
    return (
        err instanceof Error &&
        (err as { isRetryable?: unknown }).isRetryable === true
    );
}

function isAbortError(err: unknown): boolean {
    return (
        err instanceof Error &&
        (err.name === 'AbortError' ||
            err.name === 'ResponseAborted' ||
            err.name === 'TimeoutError')
    );
}

/** A retry header under a minute, as the AI SDK reads it
 *  (`getRetryDelayInMs`), else the backoff. */
function retryHeaderDelayMs(err: unknown, backoffMs: number): number {
    const headers = (err as { responseHeaders?: Record<string, string> })
        ?.responseHeaders;
    if (!headers) return backoffMs;
    let ms: number | undefined;
    const retryAfterMs = parseFloat(headers['retry-after-ms'] ?? '');
    if (!Number.isNaN(retryAfterMs)) ms = retryAfterMs;
    const retryAfter = headers['retry-after'];
    if (ms === undefined && retryAfter) {
        const seconds = parseFloat(retryAfter);
        ms = Number.isNaN(seconds)
            ? Date.parse(retryAfter) - Date.now()
            : seconds * 1000;
    }
    return ms !== undefined &&
        !Number.isNaN(ms) &&
        ms >= 0 &&
        (ms < 60_000 || ms < backoffMs)
        ? ms
        : backoffMs;
}

function errorText(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
}

/**
 * One step's model request with the loop's retries. Throws what the AI SDK's
 * retry threw: the error itself when it was the only attempt, else a
 * `RetryError` carrying every attempt — `maxRetriesExceeded` when the retries
 * (or the named windows) ran out, so the failover reads it as exhausted.
 */
function requestWithStepRetries<T>(
    request: () => PromiseLike<T>,
    signal: AbortSignal | undefined,
    provider: string | undefined,
    limit: StepLimit,
): Promise<T> {
    // A 429 the step recovered from is not an error to report to the org.
    return reportRateLimitOnlyIfFinal(() =>
        stepRetries(request, signal, provider, limit),
    );
}

/** The limit a loop's requests share, and how long a step may wait its turn
 *  in it: 180 s when the slot has a fallback to move to, so the failover is
 *  not held back by a busy queue. */
interface StepLimit {
    onInitialQueueTimeout?: () => void;
    completed?: boolean;
    key: string | undefined;
    totalMs: number | undefined;
}

async function stepRetries<T>(
    request: () => PromiseLike<T>,
    signal: AbortSignal | undefined,
    provider: string | undefined,
    limit: StepLimit,
): Promise<T> {
    const errors: unknown[] = [];
    const budget = newWindowBudget(limit.key, limit.totalMs);
    let attempts = 0;
    const cooldown = new KodusWaitBudget(RATE_LIMIT_WINDOW_BUDGET_MS);
    let backoffs = 0;
    let backoffMs = AGENT_STEP_FIRST_BACKOFF_MS;
    const attempt = async () => {
        attempts++;
        try {
            return await request();
        } catch (err) {
            errors.push(err);
            throw err;
        }
    };
    const exhausted = (err: unknown) =>
        new RetryError({
            message: `Failed after ${attempts} attempts. Last error: ${errorText(err)}`,
            reason: 'maxRetriesExceeded',
            errors,
        });
    for (;;) {
        try {
            const result = await retryThroughNamedWindows(attempt, {
                signal,
                provider,
                budget,
            });
            limit.completed = true;
            return result;
        } catch (err) {
            if (
                limit.onInitialQueueTimeout &&
                !limit.completed &&
                (err instanceof BYOKQueueTimeout ||
                    (signal?.reason?.name === 'TimeoutError' &&
                        wasAbortedBeforeSlot(signal)))
            ) {
                limit.onInitialQueueTimeout();
            }
            if (isAbortError(err) || signal?.aborted) throw err;
            if (retriesWereExhausted(err)) {
                throw attempts > 1 ? exhausted(err) : err;
            }
            const { category } = classifyLLMError(err, provider);
            // Only a proven pre-dispatch rejection is safe to replay. Once a
            // step succeeded the loop can no longer move to another slot.
            if (
                err instanceof KodusRouteCooling &&
                (limit.completed || limit.totalMs === undefined) &&
                cooldown.take(err)
            ) {
                await waitRateLimitWindow(err.retryAfterMs, signal, err);
                continue;
            }
            // Preserve the final slot decision even after a rate-limit wait.
            if (category === LlmErrorCategory.GATEWAY_UNAVAILABLE) throw err;
            if (isTerminalCategory(category) || !sdkWouldRetry(err)) {
                if (attempts === 1) throw err;
                throw new RetryError({
                    message: `Failed after ${attempts} attempts with non-retryable error: '${errorText(err)}'`,
                    reason: 'errorNotRetryable',
                    errors,
                });
            }
            if (backoffs >= AGENT_STEP_MAX_RETRIES) throw exhausted(err);
            backoffs++;
            const wait = retryHeaderDelayMs(err, backoffMs);
            backoffMs *= 2;
            if (category === LlmErrorCategory.RATE_LIMIT) {
                await waitRateLimitWindow(wait, signal, err);
            } else {
                await sleep(wait, signal);
            }
        }
    }
}

/** The model with the loop's step retries around each request it sends. */
function withStepRetries(
    model: unknown,
    provider: string | undefined,
    limit: StepLimit,
) {
    if (
        !model ||
        typeof model !== 'object' ||
        typeof (model as { doGenerate?: unknown }).doGenerate !== 'function'
    ) {
        return undefined;
    }
    return wrapLanguageModel({
        model: model as any,
        middleware: {
            specificationVersion: 'v3',
            wrapGenerate: ({ doGenerate, params }: any) =>
                requestWithStepRetries(
                    doGenerate,
                    params?.abortSignal,
                    provider,
                    limit,
                ),
        } as any,
    });
}

/** The loop seams the harness runner builds from its policies. Forwarded VERBATIM
 *  to `generateText` — this file does not interpret them (no harness knowledge). */
export interface ModelCallBudget {
    before(call: Pick<LanguageModelV4CallOptions, 'prompt' | 'tools' | 'providerOptions' | 'maxOutputTokens' | 'responseFormat'> & { modelId?: string }): Promise<{
        maxOutputTokens: number;
        finish(result: { outcome: 'completed' | 'failed' | 'not_started'; usage?: LanguageModelV4Usage }): void | Promise<void>;
    }>;
}

export interface AgentLoopSeams {
    /** AI SDK tool map (already converted by the runner). */
    tools: Record<string, unknown>;
    /** Trusted product-side lease before every raw attempt, including retry and repair. */
    modelCallBudget?: ModelCallBudget;
    /** Hard ceiling on steps — `stepCountIs(maxSteps)` is appended to stopWhen. */
    maxSteps: number;
    /** Extra stop conditions (policy `shouldStop`), OR-ed with the step ceiling. */
    stopWhen?: unknown[];
    /** Per-step directive hook (policy `prepareStep`) — returns the SDK shape
     *  ({ activeTools?, messages? }); the model is fixed for the whole run. */
    prepareStep?: (opts: any) => unknown;
    /** Per-step observation hook (policy `onStepFinish` + step collection). */
    onStepFinish?: (event: any) => unknown;
}

export interface AgentLoopParams {
    /** Failures outside the model wrapper's reporting boundary. */
    fallback?: {
        onInitialQueueTimeout: () => void;
        onSetupError: (error: unknown) => void;
    };
    /** The resolved BYOK slot (or undefined → managed default). */
    byokConfig?: NormalizedModel;
    /** System prompt (cache-marked here when the provider honors inline markers). */
    system?: string;
    /** The conversation array the runner assembled. */
    messages: ModelMessage[];
    /** The loop seams from the runner's policies. */
    loop: AgentLoopSeams;
    /** Names the reasoning log + (unless spanName set) the observability span. */
    runName: string;
    /** Observability span name; defaults to runName. */
    spanName?: string;
    /** Cost-span attributes (agentName / phase / source / prNumber ...). */
    attrs?: Record<string, unknown>;
    organizationId?: string;
    /** BYOK failure reporter (byok-error-counter hook). Shape matches
     *  `resolveModelConfig`'s reporter so it threads through unchanged. */
    reporter?: (input: {
        organizationId?: string;
        provider: string;
        errorMessage: string;
    }) => void;
    /** Concurrency-limiter queue timeout (finder threads its own). */
    queueTimeoutMs?: number;
    /** Provider override for the limiter (defaults to the slot's provider). */
    provider?: string;
    /** Pre-built providerOptions (reasoning/thinking) that OVERRIDE the slot-
     *  derived ones. The review finder computes these from the review config
     *  (`buildProviderOptions(input.*)`), which can differ from the slot's own
     *  reasoning — this keeps that behavior byte-for-byte. Unset → LLM.run
     *  derives providerOptions from the slot. */
    providerOptions?: Record<string, unknown>;
    /** Langfuse observation metadata. */
    telemetryMetadata?: LangfuseTelemetryMetadata;
    /** Cancellation / hard-timeout signal (the caller composes parent + timeout). */
    signal?: AbortSignal;
    /** Wall-clock ceiling for the whole loop. Defaults to AGENT_TIMEOUT_MS.
     *  Separate from `signal`: the signal is a request the provider may ignore,
     *  this is the deadline that holds when it does. */
    hardTimeoutMs?: number;
    /** Fallback max-output when the slot omits one (else provider default). */
    maxOutputTokens?: number;
    /** Override the slot's sampling temperature. */
    temperature?: number;
}

/**
 * Run the agent loop on the ONE resolved model. Returns the raw `generateText`
 * result (steps / usage / text) — the runner maps it onto RunState. Usage is
 * recorded ONCE here (the observability span), so no caller records it again.
 */
export async function runAgentLoopCall(
    params: AgentLoopParams,
): Promise<Awaited<ReturnType<typeof generateText>>> {
    const {
        byokConfig: slot,
        system,
        messages,
        loop,
        runName,
        spanName,
        attrs,
        organizationId,
        reporter,
        telemetryMetadata,
        signal: callerSignal,
    } = params;

    // ── access + tuning + reasoning: the SAME montagem the one-shot uses ──
    // `reasoningEffortDefault: 'none'` preserves the "honor the slot, no extra
    // default" policy (an unset slot adds no reasoning).
    let inv: ReturnType<typeof resolveModelConfig>;
    try {
        inv = resolveModelConfig(slot, {
            runName,
            organizationId,
            reporter,
            provider: params.provider,
            queueTimeoutMs: params.queueTimeoutMs,
            // Default reasoning effort matches what conversation / business / fetcher
            // used before this primitive (resolveModelConfig's own 'low' default).
            // The review finder never relies on it — it passes a providerOptions
            // override — so leaving the default here changes nothing for the finder.
            openrouterProviderOrder: (slot as any)?.openrouterProviderOrder,
            openrouterAllowFallbacks: (slot as any)?.openrouterAllowFallbacks,
        });
    } catch (error) {
        try {
            params.fallback?.onSetupError(error);
        } catch {
            // Reporting must never replace the model setup failure.
        }
        throw error;
    }
    // Optional: default callers retain the exact resolved model. The same
    // wrapper reaches retries and repair, so neither can spend outside a lease.
    const model = loop.modelCallBudget ? wrapLanguageModel({
        model: inv.model as any,
        middleware: {
            specificationVersion: 'v4',
            wrapGenerate: async ({ doGenerate, params, model }) => {
                const lease = await loop.modelCallBudget!.before({ prompt: params.prompt, tools: params.tools, providerOptions: params.providerOptions, responseFormat: params.responseFormat, maxOutputTokens: params.maxOutputTokens, modelId: model.modelId });
                if (!Number.isInteger(lease.maxOutputTokens) || lease.maxOutputTokens < 1) {
                    await lease.finish({ outcome: 'not_started' });
                    throw new Error('Invalid model-call budget lease');
                }
                params.maxOutputTokens = Math.min(params.maxOutputTokens ?? lease.maxOutputTokens, lease.maxOutputTokens);
                if (params.abortSignal?.aborted) {
                    await lease.finish({ outcome: 'not_started' });
                    throw params.abortSignal.reason;
                }
                let result;
                const attempt: KodusAttempt = { dispatched: false, localThrottle: false };
                try { result = await kodusAttempt.run(attempt, () => doGenerate()); }
                catch (e) {
                    // Cooling is rejected before dispatch. Ambiguous failures
                    // still retain the reservation for possible provider work.
                    await lease.finish({
                        outcome: !attempt.dispatched &&
                            (e instanceof KodusRouteNotStarted || attempt.localThrottle ||
                                attempt.stoppedBeforeDispatch)
                            ? 'not_started' : 'failed',
                    });
                    throw e;
                }
                await lease.finish({ outcome: 'completed', usage: result.usage });
                return result;
            },
            wrapStream: async () => { throw new Error('Budgeted model calls do not stream'); },
        },
    }) : inv.model;
    // The deadline, decided once and used twice: the signal asks the provider to
    // stop, the race below stops waiting for it.
    const hardTimeoutMs = params.hardTimeoutMs ?? AGENT_TIMEOUT_MS;
    // Self-arm when the caller supplies nothing. Threading a signal from the
    // caller was always allowed and no review caller does it, so the loop ran
    // with `abortSignal: undefined` — no cancellation at all. The race added
    // below frees the PIPELINE, but only an abort frees the REQUEST: without
    // one the socket stays open and the BYOK limiter never gets its slot back
    // (its release is a `finally` on a task that never settles), so a stalled
    // call would keep spending a concurrency slot for the life of the worker.
    //
    // The one-shot path has always self-armed (`timeoutSignal(...)` in
    // structured-review-call). This gives the loop the same floor, and the 5s
    // grace inside `hardTimeout` is what orders them: abort first, race only if
    // the abort was ignored.
    //
    // A caller's signal is wrapped in one of this call's own: heavy mode hands
    // every lens the same signal, and the BYOK limiter marks the signal it
    // dequeues on an abort (`wasAbortedBeforeSlot`). On a shared object one
    // queued lens would hide the in-flight abort of every other lens (#2389).
    const signal = callerSignal
        ? AbortSignal.any([callerSignal])
        : timeoutSignal(hardTimeoutMs);
    const temperature = params.temperature ?? inv.callOptions.temperature;
    // Precedence (highest to lowest):
    //   1. slot's own maxOutputTokens (user BYOK config) -- never overridden.
    //   2. caller's per-agent cap (e.g. 800 for task-finder, 600 for reader).
    //      Zero is treated as absent so an uninitialised caller option does not
    //      shadow the slot value or send an invalid cap to the provider.
    //   3. defaultMaxOutputTokens: the large fallback injected by
    //      resolveSlotCallOptions for Anthropic-wire providers whose model id is
    //      unknown to @ai-sdk/anthropic (the SDK silently floors those at 4096).
    //      Callers can override it with a smaller ceiling; it must rank last.
    const callerMax = (params.maxOutputTokens ?? 0) > 0 ? params.maxOutputTokens : undefined;
    const maxOutputTokens =
        inv.callOptions.maxOutputTokens ?? callerMax ?? inv.callOptions.defaultMaxOutputTokens;
    // Reasoning: a caller-supplied override wins (the finder's config-derived
    // providerOptions); otherwise the slot-derived ones.
    const baseOptions = params.providerOptions ?? inv.providerOptions;
    // Automatic caching, where the provider has it, reads every earlier step
    // from cache. The call's own options win, so a slot that sets its own
    // `cacheControl` keeps it.
    const automaticCache =
        loop.maxSteps > 1 ? conversationCacheControl(slot) : undefined;
    const providerOptions = automaticCache
        ? mergeVendorOptions(automaticCache, baseOptions)
        : baseOptions;
    // Those options can also clear the setting (`{"anthropic": null}`), and
    // then the loop still needs its per-block markers.
    const sendsAutomaticCache = Object.entries(automaticCache ?? {}).some(
        ([vendor, options]) =>
            Object.keys(options).every(
                (key) => providerOptions?.[vendor]?.[key],
            ),
    );

    // ── prompt-cache breakpoints (provider concern; only a real multi-step loop
    // pays back the write premium). The helper asks the model's provider whether
    // it honors inline markers and stamps the breakpoints when it does (only the
    // system prompt beside automatic caching); otherwise (implicit-cache/unknown
    // providers, or a single-step call) the inputs pass through untouched. Fall
    // back to the built model for the no-slot (managed / env default) path
    // so a self-hosted Anthropic env default still gets the hint (systemCacheControl
    // keys its no-provider branch off the name).
    const { systemArg, callMessages, callTools } = applyCacheBreakpoints({
        system,
        messages,
        tools: loop.tools,
        maxSteps: loop.maxSteps,
        provider: slot?.provider,
        model: slot?.model ?? inv.model,
        automaticCache: sendsAutomaticCache,
    });

    // ── ONE usage identity for the span — billing keys from the resolved slot ──
    const identity = agentModelIdentity(slot);
    const spanAttrs = {
        ...(attrs ?? {}),
        type: (attrs?.type as string | undefined) ?? (slot ? 'byok' : 'system'),
        ...(organizationId ? { organizationId } : {}),
    };

    const observability = getLlmObservability();
    const usageSpan = <T>(
        name: string,
        exec: () => Promise<T>,
        traced: boolean,
        span: string = name,
        usageOnError?: () => AiSdkUsageInput,
        attrsOnError?: (err: unknown) => Record<string, unknown> | undefined,
    ): Promise<T> =>
        observability
            ? observability.runAiSdkLLMInSpan<any>({
                  spanName: span,
                  runName: name,
                  model: inv.modelName,
                  byokModelId: identity.byokModelId,
                  credentialId: identity.credentialId,
                  // Routing task + fallback flag the slot carried down from
                  // resolveTaskSlot (route = the LlmTask, not the tier).
                  route: slot?.route,
                  usedFallback: slot?.usedFallback,
                  traced,
                  attrs: spanAttrs,
                  exec,
                  signal,
                  usageOnError,
                  attrsOnError,
              })
            // A standalone loop still needs one supplier per call once
            // the first step makes restarting on a fallback unsafe.
            : slot?.provider === 'kodus'
              ? kodusCall.run({ requests: 0, durationMs: 0 }, exec)
              : exec();

    // The steps the provider already answered, so a loop that throws after them
    // (an abort) still reports their usage to its own span (#2389). Kept off the
    // error: heavy mode aborts its lenses with the generalist's error object, and
    // usage stored on it would be read again by every lens's span.
    const finishedSteps = createStepUsageTally();
    // The prompt of the step whose request is out and not answered yet, so an
    // abort that lands on it is recorded as a known gap, never billed (#2389).
    // Kept by reference and tokenized only if that abort happens.
    let inFlightPrompt: { system: unknown; messages: unknown } | undefined;
    const prepareStep = async (opts: any) => {
        const directive: any = await loop.prepareStep?.(opts);
        inFlightPrompt = {
            system: directive?.system ?? systemArg,
            messages: directive?.messages ?? opts?.messages,
        };
        return directive;
    };
    const onStepFinish = (event: any) => {
        inFlightPrompt = undefined;
        finishedSteps.add(event?.usage);
        reportUsage(event?.usage, { modelName: inv.modelName, runName });
        return loop.onStepFinish?.(event);
    };

    // The step retries live around the model, so the SDK's own are off. A
    // model handle that is only an id (no request of its own to wrap) keeps
    // the SDK's retries, as before. They wrap the budgeted model, so every
    // retried request takes its own lease.
    const retrying = withStepRetries(
        model,
        params.provider ?? slot?.provider,
        {
            onInitialQueueTimeout: params.fallback?.onInitialQueueTimeout,
            key: rateLimitKey(slot, organizationId),
            totalMs: (slot as { fallback?: unknown } | undefined)?.fallback
                ? RATE_LIMIT_WINDOW_BUDGET_MS
                : undefined,
        },
    );
    const exec = () =>
        generateText({
            model: (retrying ?? model) as any,
            maxRetries: retrying ? 0 : AGENT_STEP_MAX_RETRIES,
            system: systemArg,
            messages: callMessages,
            tools: callTools as any,
            ...(temperature != null ? { temperature } : {}),
            ...(maxOutputTokens != null ? { maxOutputTokens } : {}),
            providerOptions: providerOptions as any,
            abortSignal: signal,
            // Tool-call self-heal against THIS model (owned by LLM.run, not the
            // harness — it re-issues against the resolved BYOK model).
            repairToolCall: ((opts: {
                toolCall: { toolName: string; input: unknown };
                inputSchema: (o: { toolName: string }) => PromiseLike<unknown>;
                error: unknown;
            }) =>
                repairInvalidToolInput({
                    model,
                    abortSignal: signal,
                    toolCall: opts.toolCall,
                    inputSchema: opts.inputSchema,
                    error: opts.error,
                    inSpan: (repair) =>
                        usageSpan(
                            `${runName}-tool-repair`,
                            () =>
                                meteredRequest(
                                    repair,
                                    inv.modelName,
                                    `${runName}-tool-repair`,
                                    signal,
                                ),
                            false,
                        ),
                    logContext: {
                        organizationId,
                        teamId: attrs?.teamId as string | undefined,
                        prNumber: attrs?.prNumber as number | undefined,
                    },
                })) as any,
            // Loop seams from the runner's policies — forwarded verbatim, plus the
            // hard step ceiling the harness always wants.
            stopWhen: [
                ...((loop.stopWhen as any[]) ?? []),
                stepCountIs(loop.maxSteps),
            ],
            prepareStep,
            onStepFinish,
            ...(telemetryMetadata
                ? toAiSdkTelemetryArgs(
                      buildLangfuseTelemetry(runName, telemetryMetadata),
                  )
                : {}),
        } as any);

    // ── ONE observability span — records the run's aggregate usage. Absent port
    // (a bare unit test) runs directly, still gets the model/loop, just no span.
    // Traced under the same condition that turns the SDK telemetry on above. ──
    const run = () =>
        usageSpan(
            runName,
            exec,
            !!telemetryMetadata,
            spanName ?? runName,
            finishedSteps.total,
            () => abortedInFlightAttrs(signal, () => inFlightPrompt),
        );

    // Belt over the AbortSignal suspenders. `signal` above is a REQUEST: several
    // OpenAI-compatible proxies accept the connection, ignore the abort and
    // never answer, and an `await` on that settles never — so nothing throws,
    // no `catch` runs, and the caller waits forever with its span open and its
    // sandbox lease held. The one-shot path has had this net since it was
    // written (`llm-call.ts`); the loop, where reviews actually run, did not.
    //
    // Not a new ceiling: AGENT_TIMEOUT_MS was always the intended maximum. This
    // is what makes it true when the provider declines to cooperate.
    return hardTimeout(run(), hardTimeoutMs, runName);
}

// Re-export so callers can build a fixed model handle if needed (parity with
// the one-shot path's exported types). The runner never resolves a model.
export type { LanguageModel };
