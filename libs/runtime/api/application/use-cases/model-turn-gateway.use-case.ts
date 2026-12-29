import { createHash, timingSafeEqual } from 'crypto';
import {
    BadGatewayException,
    BadRequestException,
    ConflictException,
    ForbiddenException,
    HttpException,
    Inject,
    Injectable,
    Optional,
    UnauthorizedException,
} from '@nestjs/common';
import {
    parseModelTurnRequest,
    parseModelTurnResponse,
    type ModelTurnRequest,
} from '@libs/runtime/contracts/model-turn';
import {
    canaryKeyFrom,
    containsCanary,
    HmacCanaryVault,
} from '@libs/runtime/canary';
import { openSecret, sealingKeyFrom } from '@libs/runtime/run';
import { parsedJson } from '@libs/runtime/contracts/json-text';
import { redactPatterns } from '@libs/runtime/redaction';
import {
    decideBudget,
    estimateInputTokens,
    planLlmCall,
    type CallPlan,
    type RuntimeLlmBudgetLimits,
} from '../../domain/budget';
import {
    RUNTIME_MODEL_TURN_PROVIDER,
    RUNTIME_MODEL_TURN_RECEIPTS,
    type RuntimeModelTurnProvider,
    type RuntimeModelTurnReceipts,
} from '../../domain/model-turn';
import {
    RUNTIME_API_CONFIG,
    RUNTIME_CLOCK,
    RUNTIME_LLM_USAGE_STORE,
    RUNTIME_RUN_PROJECTION_STORE,
    RUNTIME_SETTINGS_STORE,
    type RuntimeApiConfig,
    type Clock,
    type RuntimeLlmUsageStore,
    type RunProjectionReader,
    type RuntimeRunProjection,
    type RuntimeSettingsStore,
    LlmBudgetBusyError,
} from '../../domain/ports';
import { providerQuotaExhaustion } from '../../domain/provider-quota';
import type { RunTokenClaims } from '../../domain/run-token';
import type { ModelCallBudget } from '@libs/llm/agent-loop-call';
import {
    type BudgetRefusal,
    type LlmCallScope,
    type LlmReservation,
    llmBudgetExceeded,
    llmQuotaExhausted,
    orgLlmBudget,
    reservationFor,
    withReservation,
} from '../llm-run-budget';
import { errorNameOf, withFailureContext } from '../failure-context';
import { modelInputBytes } from '../model-input-bytes';
import {
    runtimeWorkerScope,
    verifyRuntimeWorkerToken,
} from '../runtime-worker-scope';

/** One model turn the gateway runs: the parsed request, the Run it is scoped to, its budget and receipt. */
interface ModelTurn {
    input: { signal?: AbortSignal };
    request: ModelTurnRequest;
    claims: RunTokenClaims;
    run: RuntimeRunProjection;
    scope: LlmCallScope;
    limits: RuntimeLlmBudgetLimits;
    canaries: ReturnType<HmacCanaryVault['forRun']>;
    receiptKey: string;
    fingerprint: string;
}

/** What a plan that refused names; a refusal that left no plan (a reserve that failed first) counts as the Run's own, with nothing counted. */
const refusalOf = (plan: CallPlan | undefined): BudgetRefusal =>
    plan && plan.allowed === false
        ? { exhausted: plan.exhausted, spent: plan.spent, limit: plan.limit }
        : { exhausted: 'run', spent: 0, limit: 0 };

/** Answers that say the provider refused the request and ran no model: too many requests, or no service. */
const REFUSED_STATUS = new Set([429, 503]);

/**
 * Whether every one of `attempts` failed calls was refused by the provider. Read from the statuses of the error's own calls
 * (a retry error lists them); one with another status, or fewer than the attempts, is not known, and is not refused.
 */
function allRefused(error: unknown, attempts: number): boolean {
    const statuses: number[] = [];
    const walk = (e: any, depth: number): void => {
        if (!e || typeof e !== 'object' || depth > 5) return;
        if (typeof e.statusCode === 'number') statuses.push(e.statusCode);
        else if (Array.isArray(e.errors)) e.errors.forEach((inner: unknown) => walk(inner, depth + 1));
        else walk(e.cause, depth + 1);
    };
    walk(error, 0);
    return attempts > 0 && statuses.length === attempts && statuses.every((s) => REFUSED_STATUS.has(s));
}

/** Every string of a JSON value with its tokens masked. */
function masked(value: unknown): unknown {
    if (typeof value === 'string') return redactPatterns(value).text;
    if (Array.isArray(value)) return value.map(masked);
    if (value && typeof value === 'object')
        return Object.fromEntries(
            Object.entries(value).map(([k, v]) => [k, masked(v)]),
        );
    return value;
}

/** Whether a token stands in any string of the answer, read decoded: field names and the JSON a tool call carries as text too. */
function carriesToken(value: unknown): boolean {
    if (typeof value === 'string') return redactPatterns(value).count > 0;
    if (Array.isArray(value)) return value.some(carriesToken);
    if (!value || typeof value !== 'object') return false;
    const { type, input } = value as { type?: unknown; input?: unknown };
    if (type === 'tool-call' && typeof input === 'string') {
        let read: unknown;
        try {
            read = JSON.parse(input);
        } catch {
            // Not JSON (cut short): read without its escapes.
            read = input.replaceAll('\\', '');
        }
        if (carriesToken(read)) return true;
    }
    return Object.entries(value).some(([k, v]) => carriesToken(k) || carriesToken(v));
}

/** The answer holds a token where it may not be masked: the turn is refused, and the log says it was this and not the provider. */
class RestrictedAnswerError extends Error {
    constructor() {
        super('restricted model response');
        this.name = 'RestrictedAnswerError';
    }
}

/** A call whose arguments are not a JSON object: in a turn cut at its output limit, the one it was writing. */
function isUnfinishedCall(part: unknown): boolean {
    const p = part as { type?: string; input?: unknown };
    if (p?.type !== 'tool-call' || typeof p.input !== 'string') return false;
    const input = parsedJson(p.input);
    return !input.ok || !input.value || typeof input.value !== 'object' || Array.isArray(input.value);
}

/**
 * A cut turn without the call it was still writing. Refused, it read as a provider that is down and was asked again as it
 * was; this way the caller sees a turn cut at its limit and asks for a shorter one.
 */
function withoutUnfinishedCall<T>(generation: T): T {
    const { content, finishReason } = (generation ?? {}) as { content?: unknown[]; finishReason?: { unified?: string } };
    if (finishReason?.unified !== 'length' || !Array.isArray(content)) return generation;
    return { ...generation, content: content.filter((part) => !isUnfinishedCall(part)) };
}

/** What a provider signed, or keeps under an id of its own, is sent back as it came or refused by it. */
const isSigned = (metadata: unknown): boolean =>
    Object.values((metadata ?? {}) as Record<string, Record<string, unknown> | undefined>).some((of) =>
        ['signature', 'redactedData', 'thoughtSignature', 'itemId', 'reasoningEncryptedContent'].some((k) => !!of?.[k]),
    );

/**
 * The answer with the tokens it wrote masked, so one written out in a command, or thought about, costs those words and not
 * the turn: the token still never leaves here. A model that thinks quotes the header it read, and refusing its whole turn
 * had it think the same again until the planning's time was over. A signed text or reasoning is not rewritten: a token
 * there refuses the turn, and so does a canary anywhere.
 */
function withoutTokens<T>(generation: T): T {
    const content = (generation as { content?: unknown[] })?.content;
    if (!Array.isArray(content)) return generation;
    return {
        ...generation,
        content: content.map((part) => {
            const p = part as { type?: string; text?: unknown; input?: unknown; providerMetadata?: unknown };
            if ((p?.type === 'text' || p?.type === 'reasoning') && typeof p.text === 'string' && !isSigned(p.providerMetadata)) return { ...p, text: masked(p.text) };
            if (p?.type !== 'tool-call') return part;
            // A string is JSON, read and masked value by value: over the encoded text a rule can eat an escape, or miss a
            // token that an escaped quote follows. One that is not JSON throws when a token shows in it, and the turn is refused.
            const encoded = typeof p.input === 'string';
            let input = p.input;
            if (encoded) {
                try {
                    input = JSON.parse(p.input as string);
                } catch {
                    if (redactPatterns(p.input as string).count) throw new RestrictedAnswerError();
                    return part;
                }
            }
            const clean = masked(input);
            // Nothing masked: the call goes back as the model wrote it.
            if (JSON.stringify(clean) === JSON.stringify(input)) return part;
            return { ...p, input: encoded ? JSON.stringify(clean) : clean };
        }),
    };
}

/** Fixed planner model turns only. No tool callback or model credential crosses this boundary. */
@Injectable()
export class RuntimeModelTurnGatewayUseCase {
    constructor(
        @Inject(RUNTIME_API_CONFIG) private readonly config: RuntimeApiConfig,
        @Inject(RUNTIME_CLOCK) private readonly now: Clock,
        @Inject(RUNTIME_RUN_PROJECTION_STORE)
        private readonly runs: RunProjectionReader,
        @Inject(RUNTIME_LLM_USAGE_STORE)
        private readonly usage: RuntimeLlmUsageStore,
        @Inject(RUNTIME_MODEL_TURN_PROVIDER)
        private readonly provider: RuntimeModelTurnProvider,
        @Inject(RUNTIME_MODEL_TURN_RECEIPTS)
        private readonly receipts: RuntimeModelTurnReceipts,
        @Optional()
        @Inject(RUNTIME_SETTINGS_STORE)
        private readonly settings?: Pick<
            RuntimeSettingsStore,
            'getOrganization'
        >,
    ) {}

    async execute(input: {
        authorization?: string;
        sealedToken?: string;
        body: unknown;
        signal?: AbortSignal;
    }) {
        verifyRuntimeWorkerToken(this.config, this.now, input.authorization);
        let request: ModelTurnRequest;
        try {
            request = parseModelTurnRequest(input.body);
        } catch {
            throw new BadRequestException('Invalid model turn');
        }
        const { claims, run, token } = await runtimeWorkerScope(
            { config: this.config, now: this.now, runs: this.runs },
            input.authorization,
            request.scope,
        );
        const sealedToken = input.sealedToken;
        if (
            !sealedToken ||
            sealedToken.length > 8192 ||
            !this.config.secretSealKey
        )
            throw new UnauthorizedException('Run context required');
        let key: Buffer, opened: string;
        try {
            key = sealingKeyFrom(this.config.secretSealKey);
            opened = openSecret(sealedToken, key, run.runId);
        } catch {
            throw new UnauthorizedException('Invalid Run context');
        }
        const plain = Buffer.from(token),
            context = Buffer.from(opened);
        if (plain.length !== context.length || !timingSafeEqual(plain, context))
            throw new UnauthorizedException('Invalid Run context');
        const serialized = JSON.stringify(request.call);
        const vault = new HmacCanaryVault(canaryKeyFrom(key));
        const canaries = vault.forRun({
            runId: run.runId,
            runToken: sealedToken,
        });
        if (containsCanary(serialized, canaries))
            throw new ForbiddenException({
                code: 'canary_leak',
                where: 'llm_prompt',
                message: 'Runtime security event',
            });
        // Refuse rather than rewrite signed reasoning/tool frames or opaque metadata.
        if (redactPatterns(serialized).count)
            throw new BadRequestException(
                'Model turn contains restricted data',
            );
        input.signal?.throwIfAborted();
        const fingerprint = createHash('sha256')
            .update(JSON.stringify(request))
            .digest('hex');
        const receiptKey = createHash('sha256')
            .update(
                `${claims.organizationId}\0${run.runId}\0${run.attempt}\0${request.scope.turnId}`,
            )
            .digest('hex');
        const receipt = await this.receipts.claim(
            receiptKey,
            fingerprint,
            new Date(this.now().getTime() + 30 * 86400_000),
        );
        if (receipt.fresh === false) {
            if (receipt.fingerprint !== fingerprint || !receipt.response)
                throw new ConflictException({
                    code: 'model_turn_duplicate',
                    message: 'This model turn cannot be executed again',
                });
            return parseModelTurnResponse(receipt.response, request);
        }
        const limits = await orgLlmBudget(
            this.config,
            this.settings,
            claims.organizationId,
        );
        const scope: LlmCallScope = {
            runId: run.runId,
            organizationId: claims.organizationId,
            repositoryId: run.repositoryId,
            prNumber: run.prNumber,
            task: 'runtime.plan',
            ...(claims.fork ? { fork: true } : {}),
        };
        let plan: CallPlan | undefined;
        let allowed: Extract<CallPlan, { allowed: true }> | undefined;
        const turn = await withReservation(
            this.usage,
            reservationFor(scope, this.now(), (spend) => {
                plan = planLlmCall(spend, limits, {
                    runCeiling: claims.maxTokens,
                    inputTokens: estimateInputTokens(serialized.length),
                    requestedOutputTokens: request.call.maxOutputTokens,
                });
                allowed = plan.allowed ? plan : undefined;
                return plan.allowed ? plan.reserve : null;
            }),
            // The turn owns the reservation: its first model attempt releases
            // it and reserves what that attempt asks.
            (reservation) =>
                this.runTurn(
                    { input, request, claims, run, scope, limits, canaries, receiptKey, fingerprint },
                    reservation,
                    allowed!,
                ),
            { onFailure: 'leave' },
        );
        if (!turn.reserved)
            throw llmBudgetExceeded(refusalOf(plan), {
                runId: run.runId,
                organizationId: run.organizationId,
            });
        return turn.value;
    }

    private async runTurn(
        t: ModelTurn,
        reservation: LlmReservation,
        allowed: Extract<CallPlan, { allowed: true }>,
    ) {
        const { input, request, claims, run, scope, limits, canaries, receiptKey, fingerprint } = t;
        let preflightReleased: Promise<void> | undefined;
        let attempts = 0,
            additionalUsageUnknown = false,
            canaryFound = false,
            budgetRefused: BudgetRefusal | undefined,
            remainingTokens = allowed.remaining;
        const measuredInput: Record<string, number> = {},
            measuredOutput: Record<string, number> = {};
        const add = (
            target: Record<string, number>,
            source: unknown,
            fields: string[],
        ) => {
            if (!source || typeof source !== 'object') return;
            for (const field of fields) {
                const n = (source as Record<string, unknown>)[field];
                if (typeof n === 'number' && Number.isSafeInteger(n) && n >= 0)
                    target[field] = (target[field] ?? 0) + n;
            }
        };
        const modelCallBudget: ModelCallBudget = {
            before: async (raw) => {
                input.signal?.throwIfAborted();
                const rawInput = {
                    prompt: raw.prompt,
                    ...(raw.tools ? { tools: raw.tools } : {}),
                    ...(raw.providerOptions
                        ? { providerOptions: raw.providerOptions }
                        : {}),
                    ...(raw.responseFormat
                        ? { responseFormat: raw.responseFormat }
                        : {}),
                };
                // UTF-8 bytes plus framing is a conservative token upper bound,
                // including tool JSON and metadata. No chars/3 discount for Unicode.
                const inputTokens = modelInputBytes(rawInput);
                const rawText = JSON.stringify(rawInput);
                if (containsCanary(rawText, canaries)) {
                    canaryFound = true;
                    throw new Error('restricted model attempt');
                }
                if (redactPatterns(rawText).count)
                    throw new Error('restricted model attempt');
                // Concurrent tool repairs wait for the same preflight release;
                // no raw attempt has been permitted when this promise starts.
                preflightReleased ??= this.usage.cancel(
                    reservation.reservationId,
                );
                await preflightReleased;
                let attemptPlan: CallPlan | undefined;
                const held = await this.usage.reserve(
                    reservationFor(scope, this.now(), (spend) => {
                        attemptPlan = planLlmCall(spend, limits, {
                            runCeiling: claims.maxTokens,
                            inputTokens,
                            requestedOutputTokens: Math.min(
                                raw.maxOutputTokens ?? allowed.maxOutputTokens,
                                allowed.maxOutputTokens,
                            ),
                        });
                        return attemptPlan.allowed ? attemptPlan.reserve : null;
                    }),
                );
                if (!held || !attemptPlan || !attemptPlan.allowed) {
                    budgetRefused = refusalOf(attemptPlan);
                    throw llmBudgetExceeded(budgetRefused, {
                        runId: run.runId,
                        organizationId: run.organizationId,
                    });
                }
                const granted = attemptPlan;
                attempts++;
                let finished = false;
                return {
                    maxOutputTokens: granted.maxOutputTokens,
                    finish: async (result) => {
                        if (finished)
                            throw Error('model attempt already finished');
                        finished = true;
                        if (result.outcome === 'not_started') {
                            await this.usage.cancel(held.reservationId);
                            return;
                        }
                        if (result.outcome === 'failed') failedHolds.push(held.reservationId);
                        const u = result.usage;
                        if (result.outcome === 'completed' && u) {
                            add(measuredInput, u.inputTokens, [
                                'total',
                                'noCache',
                                'cacheRead',
                                'cacheWrite',
                            ]);
                            add(measuredOutput, u.outputTokens, [
                                'total',
                                'text',
                                'reasoning',
                            ]);
                        }
                        const complete =
                            result.outcome === 'completed' &&
                            u &&
                            Number.isSafeInteger(u.inputTokens?.total) &&
                            u.inputTokens.total! >= 0 &&
                            Number.isSafeInteger(u.outputTokens?.total) &&
                            u.outputTokens.total! >= 0;
                        if (!complete) additionalUsageUnknown = true;
                        const countedInput = complete
                            ? u.inputTokens.total!
                            : held.tokens;
                        const countedOutput = complete
                            ? u.outputTokens.total!
                            : 0;
                        // Unknown consumption keeps the reservation pending. It depletes
                        // admission budgets but never appears as measured model usage.
                        if (complete)
                            await this.usage.settle(held.reservationId, {
                                inputTokens: countedInput,
                                outputTokens: countedOutput,
                                ...(u.inputTokens.cacheRead !== undefined
                                    ? {
                                          cacheReadTokens:
                                              u.inputTokens.cacheRead,
                                      }
                                    : {}),
                                ...(u.inputTokens.cacheWrite !== undefined
                                    ? {
                                          cacheWriteTokens:
                                              u.inputTokens.cacheWrite,
                                      }
                                    : {}),
                                ...(raw.modelId ? { model: raw.modelId } : {}),
                            });
                        remainingTokens = Math.max(
                            0,
                            granted.remaining - countedInput - countedOutput,
                        );
                    },
                };
            },
        };
        // Attempts that failed, still held: released only when the provider refused them all.
        const failedHolds: string[] = [];
        // The provider answered without asking for an attempt: a raw call may
        // have run unmetered, so the turn's reservation is kept.
        let bypassed = false;
        try {
            input.signal?.throwIfAborted();
            const result = await this.provider.complete({
                organizationId: claims.organizationId,
                teamId: claims.teamId,
                repositoryId: run.repositoryId,
                runId: run.runId,
                prNumber: run.prNumber,
                request,
                maxOutputTokens: allowed.maxOutputTokens,
                signal: input.signal,
                modelCallBudget,
            });
            if (budgetRefused)
                throw llmBudgetExceeded(budgetRefused, {
                    runId: run.runId,
                    organizationId: run.organizationId,
                });
            if (!attempts) {
                bypassed = true;
                throw Error('provider bypassed model attempt budget');
            }
            const reported =
                Object.keys(measuredInput).length +
                    Object.keys(measuredOutput).length >
                0;
            const generation = {
                ...result.generation,
                usage: reported
                    ? {
                          reported: true as const,
                          inputTokens: measuredInput,
                          outputTokens: measuredOutput,
                      }
                    : { reported: false as const },
            };
            const complete =
                !additionalUsageUnknown &&
                reported &&
                measuredInput.total !== undefined &&
                measuredOutput.total !== undefined;
            // Read the store's current scoped counters after all raw leases
            // settle. A null decision allocates no reservation. A per-attempt
            // `remaining` can be stale after parallel repair settles out of order.
            await this.usage.reserve(
                reservationFor(scope, this.now(), (spend) => {
                    const current = decideBudget(
                        spend,
                        limits,
                        claims.maxTokens,
                    );
                    remainingTokens =
                        current.allowed === true ? current.remaining : 0;
                    return null;
                }),
            );
            const response = parseModelTurnResponse(
                {
                    v: 1,
                    scope: request.scope,
                    generation: withoutTokens(withoutUnfinishedCall(generation)),
                    budget: {
                        remainingTokens,
                        usageBasis: complete
                            ? 'provider_reported'
                            : 'reservation',
                        ...(additionalUsageUnknown
                            ? { additionalUsageUnknown: true }
                            : {}),
                    },
                },
                request,
            );
            const encoded = JSON.stringify(response.generation);
            // The raw answer too: masking a token must never hide a canary written inside it.
            if (
                containsCanary(encoded, canaries) ||
                containsCanary(JSON.stringify(generation), canaries)
            ) {
                canaryFound = true;
                throw new RestrictedAnswerError();
            }
            if (redactPatterns(encoded).count || carriesToken(response.generation))
                throw new RestrictedAnswerError();
            await this.receipts.complete(receiptKey, fingerprint, response);
            return response;
        } catch (e) {
            // No raw attempt started and none could have: every attempt asks
            // `before`, which releases this reservation first. So whatever the
            // failure before it (an abort, a refused plan, a database error
            // reading the slot), the turn's first reservation goes, unless the
            // provider answered without asking at all.
            if (!preflightReleased && !bypassed)
                // A release that fails keeps the reservation: the safe side.
                await this.usage
                    .cancel(reservation.reservationId)
                    .catch(() => undefined);
            if (allRefused(e, failedHolds.length))
                // A release that fails keeps the reservation: the safe side.
                await Promise.allSettled(failedHolds.map((id) => this.usage.cancel(id)));
            // Every other started raw attempt is already measured or conservatively
            // retained. Pending receipts never authorize another provider call.
            if (canaryFound)
                throw new ForbiddenException({
                    code: 'canary_leak',
                    where: 'llm_prompt',
                    message: 'Runtime security event',
                });
            if (budgetRefused)
                throw llmBudgetExceeded(budgetRefused, {
                    runId: run.runId,
                    organizationId: run.organizationId,
                });
            if (e instanceof HttpException && e.getStatus() === 429) throw e;
            // A spent provider quota is its own, non-retryable answer.
            const quota = providerQuotaExhaustion(e);
            if (quota)
                throw withFailureContext(
                    llmQuotaExhausted(quota, { runId: run.runId, organizationId: run.organizationId }),
                    { runId: run.runId, organizationId: run.organizationId },
                    e,
                );
            const failed = new BadGatewayException({
                code: 'llm_unavailable',
                message: "Kody's model call failed",
            });
            // The filter's line is the only one: a busy budget lock is named on it.
            if (e instanceof LlmBudgetBusyError)
                throw withFailureContext(failed, { failure: 'llm_budget_busy' }, e);
            // The name alone: a provider's message may carry request details.
            throw withFailureContext(failed, { failure: errorNameOf(e) });
        }
    }
}
