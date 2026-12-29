import { randomUUID } from 'crypto';
import { setTimeout as sleep } from 'timers/promises';

import { generateText, stepCountIs } from 'ai';
import type {
    LanguageModelV4,
    LanguageModelV4CallOptions,
} from '@ai-sdk/provider';
import type { AgentLoopInvoker } from '@libs/agent-harness/infrastructure/ai-sdk/agent-loop-invoker';
import { AiSdkAgentRunner } from '@libs/agent-harness/infrastructure/ai-sdk/ai-sdk-agent-runner';
import {
    entriesOf,
    type LivePlanner,
    planTests,
    planWithoutModel,
    repoPath,
    RepoPathError,
    type RepoReader,
} from '@libs/runtime/planner';
import {
    PLANNER_SOURCE_PATH,
    PLANNER_SOURCE_LIMITS,
    parsePlannerSourceResponse,
} from '@libs/runtime/contracts/planner-source';
import {
    containsCanary,
    type CanaryVault,
    CanaryLeakError,
} from '../canary/canary';
import { routeWordsOf } from '@libs/runtime/planner/known-access';
import { redactPatterns } from '@libs/runtime/redaction';
import { stableStepId } from '../run/step-id';
import type { SecretOpener } from '../secrets/sealed-tokens';
import { PLAN_RETRY_RESERVE_MS, type RunPlanCall, type RunPlanClient } from './http-run-plan';
import { LlmBudgetExceededError, LlmProviderQuotaError, LlmUnavailableError } from './llm-gateway';
import { machineSource } from './machine-source';
import { toModelTurnRequest, toSdkModelTurnResult } from './model-turn-frames';
import { settled } from '../../shared/observability/degrade';
import { answerFailure } from './product-call';
import {
    HttpModelTurnClient,
    ModelTurnUnavailableError,
    pastRequestLimit,
    readRuntimeRpc,
    rpcData,
    type RuntimeRpcFetch,
    type WorkerModelTurnClient,
} from './http-model-turn';

/** What a planning may take: a live one works on the machine, a round only reads. */
const ROUND_TIMEOUT_MS = 4 * 60_000;
const LIVE_TIMEOUT_MS = 13 * 60_000;
/**
 * Before a live planning's timeout, only the submission is left, so what it found stands. It holds a turn cut at its output
 * limit (95 s of thinking, measured) and the second ask, which may be twice as long. Never more than half of a short planning.
 */
const LIVE_SUBMIT_RESERVE_MS = 5 * 60_000;
const TIMED_OUT = 'the planning ran out of time';
/** Waits before asking a turn again when the model did not answer: a provider's short outage must not cost a Run that booted. */
const MODEL_RETRY_WAITS_MS = [10_000, 30_000, 60_000];
/** Output tokens of a turn asked again because the first was cut or called no tool: a model that thinks counts its thinking here. */
const SECOND_ASK_OUTPUT_TOKENS = 32_000;
export const SECOND_ASK = 'Your last turn ended before you called a tool, so nothing of it was done. Think less and call one of the tools now: the plan counts only when it is submitted.';
/** Times a lost turn is asked again before the planning ends with what it has. */
const SECOND_ASKS = 2;
/** Characters of a lost turn's own thinking the next one starts from: its end, where the conclusions are. */
const THOUGHT_KEPT = 12_000;
export const THOUGHT_SO_FAR = 'The end of what you thought in that turn (go on from here, do not start over):';

/** Output tokens of a turn that has no tools (the plan's second reader): a longer thought is cut and handed back to be answered. */
const TEXT_TURN_OUTPUT_TOKENS = 10_000;
export const TEXT_SECOND_ASK = 'Your last turn ended before you wrote your answer. Stop thinking and write it now, in the format you were asked for, and nothing else.';

type Generation = Awaited<ReturnType<LanguageModelV4['doGenerate']>>;
/** A turn the planning can go on from: whole, with a tool call. A text alone ends the loop with no plan. */
const acts = (g: Generation) => g.finishReason.unified !== 'length' && g.content.some((part) => part.type === 'tool-call');
/**
 * What asks a lost turn again. A model that thought up to its output limit thinks as long the second time when it starts
 * over (a real plan of 18 steps was lost so, both turns cut), so it is handed what it had.
 */
const askedAgain = (lost: Generation, ask = SECOND_ASK) => {
    const thought = lost.content.flatMap((part) => (part.type === 'reasoning' || part.type === 'text' ? [part.text] : [])).join('\n').trim();
    // The cut may fall inside a character of two units: half of one is no text a provider takes.
    return thought ? `${ask}\n\n${THOUGHT_SO_FAR}\n${thought.slice(-THOUGHT_KEPT).replace(/^[\uDC00-\uDFFF]/, '')}` : ask;
};
/** Both turns were paid for: what the planning spent is their sum, and unknown stays unknown. */
const bothUsages = (a: Generation['usage'], b: Generation['usage']): Generation['usage'] => {
    const sum = (x?: number, y?: number) => (x === undefined || y === undefined ? undefined : x + y);
    return {
        inputTokens: { total: sum(a.inputTokens.total, b.inputTokens.total), noCache: sum(a.inputTokens.noCache, b.inputTokens.noCache), cacheRead: sum(a.inputTokens.cacheRead, b.inputTokens.cacheRead), cacheWrite: sum(a.inputTokens.cacheWrite, b.inputTokens.cacheWrite) },
        outputTokens: { total: sum(a.outputTokens.total, b.outputTokens.total), text: sum(a.outputTokens.text, b.outputTokens.text), reasoning: sum(a.outputTokens.reasoning, b.outputTokens.reasoning) },
    };
};

function frame(options: LanguageModelV4CallOptions) {
    // Reject tuning/media/provider extensions not in the agreed wire contract.
    if (
        options.stopSequences?.length ||
        options.topK !== undefined ||
        options.topP !== undefined ||
        options.frequencyPenalty !== undefined ||
        options.presencePenalty !== undefined ||
        options.seed !== undefined ||
        (options.providerOptions &&
            Object.keys(options.providerOptions).length) ||
        (options.headers &&
            Object.entries(options.headers).some(
                ([key, value]) =>
                    value !== undefined &&
                    (key.toLowerCase() !== 'user-agent' ||
                        !/^ai\/[A-Za-z0-9.+-]+$/.test(value)),
            )) ||
        (options.reasoning && options.reasoning !== 'provider-default') ||
        options.includeRawChunks ||
        (options.responseFormat && options.responseFormat.type !== 'text')
    )
        throw new LlmUnavailableError('Unsupported model turn options');
    return {
        prompt: options.prompt,
        tools: options.tools ?? [],
        ...(options.toolChoice ? { toolChoice: options.toolChoice } : {}),
        ...(options.maxOutputTokens === undefined
            ? {}
            : { maxOutputTokens: options.maxOutputTokens }),
        ...(options.temperature === undefined
            ? {}
            : { temperature: options.temperature }),
    };
}
/** Existing SDK loop, with only the single model turn delegated to the product. */
export function workerPlannerInvoker(
    call: RunPlanCall,
    client: WorkerModelTurnClient,
    retry: { waitsMs?: readonly number[]; onRetry?: (waitMs: number) => void; onSecondAsk?: (cut: boolean) => void } = {},
): AgentLoopInvoker {
    return async (invocation) => {
        if (
            invocation.byokConfig ||
            invocation.provider ||
            invocation.providerOptions
        )
            throw new LlmUnavailableError('Worker model routing is forbidden');
        let turn = 0;
        // The gateway keeps a receipt per turn id and refuses the id again with another body: a live planning's tools
        // answer differently each time, so a resumed one asks under ids of its own.
        const planning = call.live ? `:${randomUUID()}` : '';
        const ask = async (options: LanguageModelV4CallOptions) => {
            const request = toModelTurnRequest(
                {
                    runId: call.runId,
                    attempt: call.attempt!,
                    turnId: stableStepId(
                        call.runId,
                        call.attempt!,
                        `planner:${call.body.round}${planning}:model:${turn++}`,
                    ),
                },
                frame(options),
            );
            return toSdkModelTurnResult(
                request,
                await client.complete({
                    runId: call.runId,
                    runToken: call.runToken,
                    request,
                    signal: options.abortSignal,
                }),
            ).generation;
        };
        const answered = async (options: LanguageModelV4CallOptions) => {
            // Each try is a turn of its own: the gateway never runs a turn id twice, and it keeps what a lost one may have cost.
            for (const waitMs of retry.waitsMs ?? MODEL_RETRY_WAITS_MS) {
                try {
                    return await ask(options);
                } catch (error) {
                    if (!(error instanceof ModelTurnUnavailableError) || options.abortSignal?.aborted) throw error;
                    retry.onRetry?.(waitMs);
                    await sleep(waitMs, undefined, { signal: options.abortSignal });
                }
            }
            return ask(options);
        };
        /** The last ask makes a tool call the only answer. Some models refuse that while they think: those are asked as before. */
        const mustAct = async (options: LanguageModelV4CallOptions) => {
            try {
                return await ask({ ...options, toolChoice: { type: 'required' } });
            } catch (error) {
                if (!(error instanceof ModelTurnUnavailableError) || options.abortSignal?.aborted) throw error;
                return answered(options);
            }
        };
        const model: LanguageModelV4 = {
            specificationVersion: 'v4',
            provider: 'kodus-runtime-gateway',
            modelId: 'runtime.plan',
            supportedUrls: {},
            doGenerate: async (options) => {
                // Seen live: 4 of the 6 readings of a plan thought up to the output limit and answered nothing.
                if (!options.tools?.length) {
                    const read = await answered({ ...options, maxOutputTokens: options.maxOutputTokens || TEXT_TURN_OUTPUT_TOKENS });
                    if (read.finishReason.unified !== 'length' && read.content.some((part) => part.type === 'text' && part.text.trim())) return read;
                    retry.onSecondAsk?.(read.finishReason.unified === 'length');
                    const next = await answered({
                        ...options,
                        prompt: [...options.prompt, { role: 'user', content: [{ type: 'text', text: askedAgain(read, TEXT_SECOND_ASK) }] }],
                        maxOutputTokens: SECOND_ASK_OUTPUT_TOKENS,
                    });
                    return { ...next, usage: bothUsages(read.usage, next.usage) };
                }
                let turn = await answered(options);
                for (let asks = 0; asks < SECOND_ASKS && !acts(turn); asks++) {
                    retry.onSecondAsk?.(turn.finishReason.unified === 'length');
                    const again: LanguageModelV4CallOptions = {
                        ...options,
                        prompt: [...options.prompt, { role: 'user', content: [{ type: 'text', text: askedAgain(turn) }] }],
                        maxOutputTokens: SECOND_ASK_OUTPUT_TOKENS,
                    };
                    const next = asks === SECOND_ASKS - 1 ? await mustAct(again) : await answered(again);
                    turn = { ...next, usage: bothUsages(turn.usage, next.usage) };
                }
                return turn;
            },
            doStream: async () => {
                throw new LlmUnavailableError(
                    'Streaming model turns are unsupported',
                );
            },
        };
        return generateText({
            model,
            system: invocation.system,
            messages: invocation.messages,
            tools: invocation.loop.tools as any,
            maxRetries: 0,
            stopWhen: [
                ...((invocation.loop.stopWhen as any[]) ?? []),
                stepCountIs(invocation.loop.maxSteps),
            ],
            prepareStep: invocation.loop.prepareStep as any,
            onStepFinish: invocation.loop.onStepFinish as any,
            abortSignal: invocation.signal,
            ...(invocation.temperature === undefined
                ? {}
                : { temperature: invocation.temperature }),
            ...(invocation.maxOutputTokens === undefined
                ? {}
                : { maxOutputTokens: invocation.maxOutputTokens }),
        });
    };
}
/** Worker-hosted planner. The product exposes scoped data reads, never Git credentials. */
export class WorkerRunPlanClient implements RunPlanClient {
    readonly live = true;
    private readonly model: WorkerModelTurnClient;
    constructor(
        private readonly baseUrl: string,
        private readonly opts: {
            secrets: SecretOpener;
            canaries: CanaryVault;
            fetch?: RuntimeRpcFetch;
            model?: WorkerModelTurnClient;
            /** Waits between tries when the API's request limit refuses a read or a turn. */
            rateLimitWaitsMs?: readonly number[];
            /** Waits between tries when the model did not answer a turn. */
            modelRetryWaitsMs?: readonly number[];
            log?: { info: (fields: Record<string, unknown>) => void };
            /** What a Run may spend (RUNTIME_MAX_TOKENS_PER_RUN); the API's own limit must be the same. */
            maxTokensPerRun?: number;
        },
    ) {
        this.model = opts.model ?? new HttpModelTurnClient(baseUrl, opts);
    }
    async plan(call: RunPlanCall) {
        if (!call.attempt || call.runId !== call.body.runId)
            throw new LlmUnavailableError('Planner scope mismatch');
        if (
            containsCanary(
                JSON.stringify(call.body),
                this.opts.canaries.forRun(call),
            )
        )
            throw new CanaryLeakError('llm_prompt');
        const noModel = planWithoutModel(call.body);
        if (noModel || !call.body.entryPoints.length)
            return {
                status: 'planned' as const,
                plan: noModel ?? {
                    probes: [],
                    tests: [],
                    claims: [],
                    cannotProve: [],
                },
                rejected: [],
                usage: { inputTokens: 0, outputTokens: 0 },
                steps: 0,
            };
        let token: string;
        try {
            token = this.opts.secrets.open(call.runToken, call.runId);
        } catch {
            throw new LlmUnavailableError('Invalid Run context');
        }
        const startedAt = Date.now();
        // Never past what the Run keeps for its tests, and never less than a round had.
        const timeoutMs = call.live
            ? Math.max(ROUND_TIMEOUT_MS, Math.min(LIVE_TIMEOUT_MS, (call.deadline ?? Infinity) - PLAN_RETRY_RESERVE_MS - startedAt))
            : ROUND_TIMEOUT_MS;
        const timeout = AbortSignal.timeout(timeoutMs);
        // A security stop or a lost machine inside a tool ends the planning: the harness would hand it to the model as an answer.
        const stop = new AbortController();
        let stopped: { error: unknown } | undefined;
        const signal = AbortSignal.any([timeout, stop.signal, ...(call.signal ? [call.signal] : [])]);
        const orStop = async <T>(work: Promise<T>): Promise<T> => {
            try {
                return await work;
            } catch (error) {
                stopped ??= { error };
                stop.abort(error);
                throw error;
            }
        };
        const base = call.live;
        const live: LivePlanner | undefined = base && {
            // Whatever the machine says of itself reaches the planner as it is; only what runs there is wrapped.
            ...base,
            exec: (commands) => orStop(base.exec(commands)),
            rehearse: (probes) => orStop(base.rehearse(probes, routeWords)),
            ...(base.browse ? { browse: (request) => orStop(base.browse!(request)) } : {}),
            ...(this.opts.maxTokensPerRun ? { maxTokensPerRun: this.opts.maxTokensPerRun } : {}),
        };
        const source = async (op: Record<string, unknown>) => {
            let response: Response;
            try {
                response = await pastRequestLimit(() => (this.opts.fetch ?? fetch)(
                    `${this.baseUrl.replace(/\/+$/, '')}/${PLANNER_SOURCE_PATH}`,
                    {
                        method: 'POST',
                        redirect: 'error',
                        headers: {
                            'content-type': 'application/json',
                            'authorization': `Bearer ${token}`,
                        },
                        body: JSON.stringify({
                            v: 1,
                            scope: { runId: call.runId, attempt: call.attempt },
                            ...op,
                        }),
                        signal,
                    },
                ), signal, this.opts.rateLimitWaitsMs);
            } catch {
                if (call.signal?.aborted) throw call.signal.reason;
                throw new LlmUnavailableError('Planner source unavailable');
            }
            if (!response.ok) {
                // Read only to tell the product's refusal from one in front of it; a body that is not JSON is the latter.
                const body = await settled(readRuntimeRpc(response, 64 * 1024), 'planner_source_refusal_body', { runId: call.runId });
                throw new LlmUnavailableError(
                    answerFailure('the planner source', response.status, body),
                );
            }
            return parsePlannerSourceResponse(
                rpcData(
                    await readRuntimeRpc(
                        response,
                        PLANNER_SOURCE_LIMITS.bytes + 4096,
                    ),
                ),
            );
        };
        const context = await source({ op: 'context' });
        if (!('repositoryName' in context))
            throw new LlmUnavailableError('Planner source context invalid');
        if (
            call.body.changedPaths.some(
                (path) => !context.changedPaths.includes(path),
            )
        )
            throw new LlmUnavailableError(
                'Planner changed-file scope mismatch',
            );
        // The platform's base tree, once per planning: listing, search and the import walk all start from it.
        let tree: Promise<string[] | null> | undefined;
        const baseTree = () => {
            tree ??= (async () => {
                const all: string[] = [];
                for (let offset: number | undefined = 0; offset !== undefined; ) {
                    const out = await source({ op: 'tree', offset });
                    if (!('paths' in out)) throw new LlmUnavailableError('Planner tree invalid');
                    if (out.paths === null) return null;
                    all.push(...out.paths);
                    if (out.next !== undefined && out.next <= offset) throw new LlmUnavailableError('Planner tree invalid');
                    offset = out.next;
                }
                return all;
            })();
            // A failed listing is not kept: the next call asks again.
            tree.catch(() => (tree = undefined));
            return tree;
        };
        let singleReads = 0;
        const platform: Required<Pick<RepoReader, 'paths' | 'readMany' | 'singleReads' | 'read'>> = {
            read: async (path, maxBytes) => readOne('base', path, maxBytes),
            singleReads: () => singleReads,
            paths: async () => {
                const all = await baseTree();
                if (!all) throw new RepoPathError('this Git platform cannot list the repository; read files by their path');
                return [...all];
            },
            readMany: async (paths, maxBytes) => {
                const got = new Map<string, string | null>();
                // An answer carries what fits; the rest is asked for again, and each answer settles at least one path.
                for (let left = [...new Set(paths)]; left.length; ) {
                    const out = await source({ op: 'files', paths: left, maxBytes: Math.min(maxBytes, PLANNER_SOURCE_LIMITS.readBytes) });
                    if (!('files' in out) || !out.files.some((f) => left.includes(f.path))) throw new LlmUnavailableError('Planner read invalid');
                    singleReads += out.singleReads ?? 0;
                    for (const f of out.files) got.set(f.path, f.text);
                    left = left.filter((p) => !got.has(p));
                }
                return got;
            },
        };
        const readOne = async (side: 'base' | 'head', path: string, maxBytes: number) => {
            const out = await source({ op: 'read', side, path, maxBytes: Math.min(maxBytes, PLANNER_SOURCE_LIMITS.readBytes) });
            if (!('text' in out)) throw new LlmUnavailableError('Planner read invalid');
            return out.text;
        };
        // The machine first, when it can read its checkout; the head, a file's history and what the machine does not answer are the platform's.
        const machine = call.baseSource && machineSource((request) => untilAborted(() => orStop(call.baseSource!(request)), signal), platform, call.runId);
        const basePaths = async (): Promise<string[] | null> => (machine ? machine.paths().catch((e: unknown) => {
            if (e instanceof RepoPathError) return null;
            throw e;
        }) : baseTree());
        // A tree that cannot be listed leaves the common words: what it would have confirmed is not kept.
        const routeWords = async () => routeWordsOf((await settled(basePaths(), 'planner_route_words', { runId: call.runId })) ?? []);
        let baseFiles: Promise<Set<string> | null> | undefined;
        const reader = (side: 'base' | 'head'): RepoReader => ({
            list: async (path) => {
                if (side === 'base' && machine) {
                    const all = await basePaths();
                    if (all) return entriesOf(all, repoPath(path, { dir: true }));
                }
                const out = await source({ op: 'list', side, path });
                if (!('entries' in out))
                    throw new LlmUnavailableError('Planner listing invalid');
                return out.entries;
            },
            read: (path, maxBytes) => (side === 'base' && machine ? machine.read(path, maxBytes) : readOne(side, path, maxBytes)),
            exists: async (path) => {
                if (side === 'base') {
                    baseFiles ??= basePaths().then((all) => all && new Set(all));
                    baseFiles.catch(() => (baseFiles = undefined));
                    const files = await baseFiles;
                    if (files) return files.has(repoPath(path));
                }
                const out = await source({ op: 'exists', side, path });
                if (!('exists' in out))
                    throw new LlmUnavailableError(
                        'Planner existence check invalid',
                    );
                return out.exists;
            },
            ...(side === 'base'
                ? {
                      paths: platform.paths,
                      readMany: platform.readMany,
                      singleReads: platform.singleReads,
                      ...(machine ? { paths: machine.paths, readMany: machine.readMany, grep: machine.grep } : {}),
                      history: async (path: string, limit: number) => {
                          const out = await source({ op: 'history', path, limit });
                          return 'commits' in out ? out.commits : null;
                      },
                  }
                : {}),
        });
        // The shared harness deliberately returns an error RunState. Preserve
        // control/security failures at this host boundary without changing that
        // contract for the product's other agents.
        let fatal: unknown;
        let incompleteUsage = false;
        const observedModel: WorkerModelTurnClient = {
            complete: async (turn) => {
                try {
                    const reply = await this.model.complete(turn);
                    if (
                        reply.budget.usageBasis === 'reservation' ||
                        reply.budget.additionalUsageUnknown ||
                        !reply.generation.usage.reported ||
                        reply.generation.usage.inputTokens.total ===
                            undefined ||
                        reply.generation.usage.outputTokens.total === undefined
                    )
                        incompleteUsage = true;
                    return reply;
                } catch (error) {
                    // A leak is never read as something else that happened at the same time.
                    if (fatal instanceof CanaryLeakError) throw error;
                    if (error instanceof CanaryLeakError) fatal = error;
                    else if (call.signal?.aborted || stopped) fatal = signal.reason;
                    // The planning's own time is read once it ends: what it submitted may still stand.
                    else if (!timeout.aborted && (error instanceof LlmBudgetExceededError || error instanceof LlmProviderQuotaError)) fatal = error;
                    throw error;
                }
            },
        };
        const runner = new AiSdkAgentRunner(
            undefined,
            { organizationId: call.organizationId },
            workerPlannerInvoker(call, observedModel, {
                waitsMs: this.opts.modelRetryWaitsMs,
                onRetry: (waitMs) => {
                    // What the lost turn cost is not known.
                    incompleteUsage = true;
                    this.opts.log?.info({ msg: 'run.plan.model_retry', runId: call.runId, round: call.body.round, waitMs });
                },
                onSecondAsk: (cut) => this.opts.log?.info({ msg: 'run.plan.asked_again', runId: call.runId, round: call.body.round, cut }),
            }),
        );
        const planned = await planTests(
            { runner, base: reader('base'), head: reader('head'), ...(live ? { live } : {}) },
            {
                runId: call.runId,
                // The Run's own record (RuntimeAgent input), never the plan body: it scopes the import graph's commit cache.
                organizationId: call.organizationId,
                repositoryName: context.repositoryName,
                baseSha: context.baseSha,
                request: call.body,
                signal,
                ...(live ? { finalizeAt: startedAt + timeoutMs - Math.min(LIVE_SUBMIT_RESERVE_MS, timeoutMs / 2) } : {}),
                onTool: (e) => this.opts.log?.info({ msg: 'run.plan.step', runId: call.runId, round: call.body.round, ...e }),
            },
        ).catch((e: unknown) => {
            if (stopped) throw stopped.error;
            if (call.signal?.aborted) throw call.signal.reason;
            throw timeout.aborted && !(e instanceof CanaryLeakError) ? new LlmUnavailableError(TIMED_OUT) : e;
        });
        const { runStatus, finder, providerFailure, ...answer } = planned;
        // Why the model loop ended, for the log only: a turn refused before it leaves the worker is seen nowhere else.
        const failedWith = runStatus === 'error' ? redactPatterns(providerFailure?.message ?? 'unknown').text.slice(0, 300) : undefined;
        this.opts.log?.info({ msg: 'run.plan.finished', runId: call.runId, round: call.body.round, status: answer.status, steps: answer.steps, live: !!live, ms: Date.now() - startedAt, finderMs: finder.ms, finderReads: finder.graph?.reads ?? 0, finderStopped: finder.graph?.stopped ?? null, ...(failedWith ? { failedWith } : {}), ...answer.usage });
        if (stopped) throw stopped.error;
        if (call.signal?.aborted) throw call.signal.reason;
        // A budget, or the provider's quota, that ends while the agent corrects a submission leaves that submission standing, as a refused last one
        // does: its valid probes are still worth playing. With none, the budget is what ended the Run.
        // The same for the planning's own time.
        const outOfTime = !fatal && timeout.aborted;
        const planStands = (outOfTime || fatal instanceof LlmBudgetExceededError || fatal instanceof LlmProviderQuotaError) && answer.status === 'planned' && answer.plan.probes.length > 0;
        if (fatal && !planStands) throw fatal;
        if (outOfTime && !planStands) throw new LlmUnavailableError(TIMED_OUT);
        if (planStands) this.opts.log?.info({ msg: outOfTime ? 'run.plan.kept_past_time' : fatal instanceof LlmProviderQuotaError ? 'run.plan.kept_past_quota' : 'run.plan.kept_past_budget', runId: call.runId, round: call.body.round, probes: answer.status === 'planned' ? answer.plan.probes.length : 0 });
        if (incompleteUsage)
            answer.usage = {
                ...answer.usage,
                measurement:
                    answer.usage.inputTokens + answer.usage.outputTokens > 0
                        ? 'partial'
                        : 'unknown',
            };
        if (answer.status === 'no_plan' && runStatus === 'error')
            throw new LlmUnavailableError('Runtime worker planning failed');
        return answer;
    }
}

/** The work, or the signal's reason as soon as it aborts: a read of the base machine may take 40 s, and the planning's time does not wait for it. */
function untilAborted<T>(work: () => Promise<T>, signal: AbortSignal): Promise<T> {
    if (signal.aborted) return Promise.reject(signal.reason);
    return new Promise<T>((resolve, reject) => {
        const stop = () => reject(signal.reason);
        signal.addEventListener('abort', stop, { once: true });
        void work().then(resolve, reject).finally(() => signal.removeEventListener('abort', stop));
    });
}
