import { createLogger } from '@libs/core/log/logger';
import {
    attachClassification,
    classifyLLMError,
    getClassification,
    isTerminalCategory,
} from '@libs/llm/error-classifier';
import { Injectable, Optional } from '@nestjs/common';
import { DocumentationSearchExaService } from '@libs/code-review/infrastructure/adapters/services/documentation-search-exa.service';
import { ByokErrorCounter } from '@libs/notifications/application/byok-error-counter.service';

import { ObservabilityService } from '@libs/core/log/observability.service';
import { PermissionValidationService } from '@libs/ee/shared/services/permissionValidation.service';
import {
    assignFileTiers,
    computeFileScores,
} from '@libs/code-review/infrastructure/agents/engine/file-priority-scorer';
import {
    PROMPT_BUDGET_RATIO,
    assertContextWindowFitsOverhead,
    computeChunkDiffBudget,
    estimatePromptTokens,
    applyLargePrAggressiveFilter,
    chunkFilesByTokenBudget,
    planLargePrLowSignalDrop,
} from '@libs/code-review/infrastructure/agents/collaborators/context-fit-planner';
import {
    buildSystemPrompt as buildSystemPromptFor,
    buildUserPrompt as buildUserPromptFor,
    listsRepoInstructions,
    type PromptAgentMeta,
} from '@libs/code-review/infrastructure/agents/prompts/prompt-builder';
import { resolveContextWindowWithSource } from '@libs/llm/model-context-window';
import { cappedByFallback, slotInputRoom } from '@libs/llm/slot-window';
import { declaredAnswerTokens } from '@libs/llm/model-invocation';
import {
    buildPathMismatchWarning,
    buildVerifyUnavailableWarning,
    type ReviewWarning,
} from '@libs/code-review/infrastructure/agents/engine/review-warnings';
import { resolveAdaptiveProfile } from '@libs/code-review/infrastructure/agents/engine/adaptive-fit';
import { runAgentLoopViaCore } from '@libs/code-review/infrastructure/agents/core/core-agent-loop.adapter';
import { buildFinderToolRegistry } from '@libs/code-review/infrastructure/agents/adapters/finder-tools.adapter';
import { submitResultTool } from '@libs/code-review/infrastructure/agents/core/finder.agent';
import { estimateOverheadTokens } from '@libs/agent-harness/infrastructure/compression/token-estimator';
import { estimateTextTokens } from '@libs/llm/token-estimate';
import {
    type AgentLoopSecrets,
    type ReviewAgentIdentity,
    type ReviewAgentInput,
    type ReviewAgentOutput,
    type AgentProgressEvent,
    type ReviewFindingLabel,
} from '@libs/code-review/infrastructure/agents/review-agent.contract';
import { CoverageTier } from '@libs/code-review/infrastructure/agents/engine/coverage-ledger';
import {
    mapAgentFindings,
    type MappableAgentResult,
    type MappedFindings,
} from '@libs/code-review/infrastructure/agents/collaborators/finding-mapper';
import {
    resolveReviewAgentModel,
    type AgentModelParams,
    type ResolvedAgentModel,
} from '@libs/code-review/infrastructure/agents/collaborators/model-factory';
import { LLM_TASK, type NormalizedModel } from '@libs/llm/byok-config';
import { providerErrorFromResult } from '@libs/code-review/infrastructure/agents/collaborators/provider-error';
import {
    SPECIALISTS_CATEGORY,
    finishedSpecialists,
    keptByLensTotal,
    runningSpecialists,
} from '@libs/code-review/infrastructure/agents/collaborators/specialist-agents';
import { runAgentWithTrace } from '@libs/code-review/infrastructure/agents/collaborators/review-observability';
import { runChunkedReview } from '@libs/code-review/infrastructure/agents/collaborators/batch-runner';
import { AgentProgressReporter } from '@libs/code-review/infrastructure/agents/collaborators/agent-progress-reporter';
import type { AgentTool } from '@libs/agent-harness/domain/contracts/tool.contract';
import { sandboxBaseBranchReader } from '@libs/code-review/infrastructure/agents/knowledge/base-branch-reader';
import { renderKnowledgeSection } from '@libs/code-review/infrastructure/agents/knowledge/knowledge-prompt';
import { matchingSpecPattern } from '@libs/code-review/infrastructure/agents/knowledge/spec-pattern';
import { buildKnowledgeTools } from '@libs/code-review/infrastructure/agents/knowledge/knowledge-tools';
import type { BaseBranchReader } from '@libs/code-review/infrastructure/agents/knowledge/base-branch-reader';
import type { ResolvedKnowledge } from '@libs/code-review/infrastructure/agents/knowledge/knowledge-resolver';
import { parseKnowledgeSourcePath } from '@libs/core/infrastructure/config/types/general/codeReview.type';
import { RunToolCache } from '@libs/code-review/infrastructure/agents/adapters/run-tool-cache';

/** Tools an agent adds to its run, and how to release them afterwards. */
export interface AgentRunToolset {
    tools: AgentTool[];
    /** Which of `tools` read the team's own systems (MCP). */
    teamSystemTools?: string[];
    /** Tools the agent runs without, reported with the review's warnings. */
    warnings?: ReviewWarning[];
    close(): Promise<void>;
}

const NO_TOOLS: AgentRunToolset = { tools: [], close: async () => {} };

/**
 * Hard cap on execute() → executeChunked() → execute() recursion. Set to
 * 2 because the only legitimate recursion is one level deep (root review
 * fans out into per-batch executes). Anything beyond that means the
 * chunker couldn't reduce the file count and we'd loop forever — see
 * executeChunked's fail-fast guard, which catches the same condition at
 * its source. This guard remains as defense-in-depth.
 */
const MAX_RECURSION_DEPTH = 2;

/**
 * Abstract base class for code review agents (Bugs, Security, Performance).
 *
 * Uses Vercel AI SDK with native function calling instead of text-based ReAct.
 * This works with any model (BYOK) because the SDK translates tool definitions
 * to each provider's native format (OpenAI function_call, Anthropic tool_use,
 * Gemini function_calling, OpenRouter, etc.).
 *
 * Subclasses only define:
 * - identity (name, description, goal, expertise)
 * - category-specific system prompt
 * - category label
 */
@Injectable()
export abstract class BaseCodeReviewAgentProvider {
    private readonly agentLogger = createLogger('CodeReviewAgent');

    constructor(
        protected readonly permissionValidationService: PermissionValidationService,
        protected readonly observabilityService: ObservabilityService,
        /** Optional: when injected, enables the `searchDocs` tool on the
         *  agent loop. Falsy when API_EXA_KEY is not configured. */
        @Optional()
        protected readonly documentationSearchService?: DocumentationSearchExaService,
        /** Optional: when injected, wires BYOK LLM failures into the
         *  notification engine so OWNER gets `byok.llm_errors_threshold`
         *  after sustained errors. Falsy in the CLI/eval paths. */
        @Optional()
        protected readonly byokErrorCounter?: ByokErrorCounter,
    ) {}

    protected abstract getIdentity(): ReviewAgentIdentity;
    /**
     * Whether a run that ended without submitting a result and reported
     * nothing counts as stopped early. Off for the built-in agents, whose
     * prose answers prose recovery owns (#2171); a custom agent turns it on.
     */
    protected readsMissingResultAsIncomplete(): boolean {
        return false;
    }

    /**
     * How the review warnings name this agent: its run name, unless the
     * agent has a name people gave it (a custom agent).
     */
    protected getWarningName(runName: string): string {
        return runName;
    }

    /**
     * Whether the built-in low-signal file filter (tests, docs, styles) may
     * drop files for this agent. Custom agents override this to `false` so
     * their configured scope is never stripped.
     */
    protected shouldDropLowSignalFiles(): boolean {
        return true;
    }
    /**
     * Return the category-specific chunk that gets embedded in the system
     * prompt. Receives `input` so subclasses can include per-request data
     * (e.g. the kody-rules agent renders the current team rules) without
     * stashing it on instance state — keeping the provider safe to share
     * across concurrent reviews.
     */
    protected abstract getCategoryPrompt(input: ReviewAgentInput): string;
    protected abstract getCategoryLabel(): string;

    protected supportsMixedLabels(): boolean {
        return false;
    }

    /** Whether heavy mode runs the M3 lenses next to this agent. Only the
     *  generalist: its findings are the ones the lenses complement. */
    protected runsHeavyLenses(): boolean {
        return false;
    }

    protected getAllowedSuggestionLabels(
        _input: ReviewAgentInput,
    ): ReviewFindingLabel[] {
        const category = this.getCategoryLabel();
        if (
            category === 'bug' ||
            category === 'security' ||
            category === 'performance'
        ) {
            return [category];
        }

        return ['bug'];
    }

    /** Cost-span run name of this agent's model calls (`code-review*` buckets
     *  to the `review` area). */
    protected getUsageRunName(): string {
        return `code-review-${this.getCategoryLabel()}`;
    }

    /**
     * The run's model and, when the agent checks its findings on a model of
     * its own, the check slot (#2172). The built-in agents route `codeReview`
     * — `codeReviewHeavy` for the agent that runs the lenses in a heavy
     * review — and verify on the same model.
     */
    protected async resolveModels(
        input: ReviewAgentInput,
    ): Promise<ResolvedAgentModel & { checkByokConfig?: NormalizedModel }> {
        return resolveReviewAgentModel(
            input,
            this.permissionValidationService,
            this.runsHeavyLenses() && input.heavy
                ? LLM_TASK.codeReviewHeavy
                : LLM_TASK.codeReview,
        );
    }

    /**
     * Run settings that depend on the resolved model, applied once it is
     * known. Unchanged for every agent but the generalist. Must be idempotent:
     * a chunked review runs execute again on each batch.
     */
    protected applyModelSettings(
        input: ReviewAgentInput,
        _modelName: string,
        _byokConfig?: NormalizedModel,
    ): ReviewAgentInput {
        return input;
    }

    /**
     * Team guides whose findings take the convention second pass (#2172).
     * Unset for every built-in agent; a custom agent returns its linked
     * skills and docs (possibly none).
     */
    protected getConventionGuides(
        _input: ReviewAgentInput,
    ): string[] | undefined {
        return undefined;
    }

    /** Spec patterns whose documents a finding may quote once read (#2921).
     *  Unset for every built-in agent; a custom agent returns its own. */
    protected getConventionSpecs(
        _input: ReviewAgentInput,
    ): string[] | undefined {
        return undefined;
    }

    /** Unset for every built-in agent; a custom agent returns its
     *  instructions, so a rule quoted from them can pass the quote check. */
    protected getTeamInstructions(): string | undefined {
        return undefined;
    }

    /**
     * What this agent is allowed to report, as the verifier reads it: set
     * only for a custom agent kept to its lane, whose findings outside it are
     * dropped by the verification they already take. Unset → verification is
     * exactly as before.
     */
    protected getLaneFocus(_input: ReviewAgentInput): string | undefined {
        return undefined;
    }

    /**
     * Where read-only tool results are kept for this review run. Unset by
     * default, so a provider shared across reviews (every built-in agent)
     * gets a fresh cache per execute; a provider built per review returns
     * its own, so the batches of a chunked review share it.
     */
    protected getRunToolCache(): RunToolCache | undefined {
        return undefined;
    }

    /** Tools of this agent beyond the repository and knowledge tools. Built
     *  per run and closed when the run ends. */
    protected async buildAgentTools(
        _input: ReviewAgentInput,
    ): Promise<AgentRunToolset> {
        return NO_TOOLS;
    }

    /**
     * Execute the agent against the provided changed files.
     */
    async execute(input: ReviewAgentInput): Promise<ReviewAgentOutput> {
        const startTime = Date.now();
        const baseIdentity = this.getIdentity();
        const identity: ReviewAgentIdentity = {
            ...baseIdentity,
            name: input.agentRuntimeName || baseIdentity.name,
        };
        const agentCategory = this.getCategoryLabel();

        const recursionDepth = input.recursionDepth ?? 0;
        if (recursionDepth >= MAX_RECURSION_DEPTH) {
            this.agentLogger.error({
                message: `[AGENT] ${identity.name} recursion limit reached (depth=${recursionDepth}); aborting to protect the worker heap`,
                context: identity.name,
                metadata: {
                    prNumber: input.prNumber,
                    recursionDepth,
                    maxRecursionDepth: MAX_RECURSION_DEPTH,
                    filesCount: input.changedFiles.length,
                },
            });
            throw new Error('AGENT_RECURSION_LIMIT_EXCEEDED');
        }

        // When this execute() call is one batch of a chunked review
        // (executeChunked has split a large PR by token budget), enrich
        // every progress event emitted from inside this call with batch
        // info so the UI can render "batch i/N · step k" labels without
        // each emit site having to know about chunking.
        if (
            input.batchIndex &&
            input.batchTotal &&
            input.batchTotal > 1 &&
            input.onAgentProgress
        ) {
            const inner = input.onAgentProgress;
            const enrichedInput = {
                ...input,
                onAgentProgress: (event: AgentProgressEvent) =>
                    inner({
                        ...event,
                        batchIndex: event.batchIndex ?? input.batchIndex,
                        batchTotal: event.batchTotal ?? input.batchTotal,
                    }),
            };
            input = enrichedInput;
        }

        // Progress events repeat the same identity and batch fields — capture once.
        const progress = new AgentProgressReporter(input.onAgentProgress, {
            agentName: identity.name,
            agentCategory,
            agentReplicaIndex: input.agentReplicaIndex,
            agentReplicaTotal: input.agentReplicaTotal,
            batchIndex: input.batchIndex,
            batchTotal: input.batchTotal,
        });
        // Heavy mode's lenses report as one "Specialist Agents" entry: once
        // when they start, once when the agent finishes.
        const specialistsProgress = new AgentProgressReporter(
            input.onAgentProgress,
            {
                agentName: identity.name,
                agentCategory: SPECIALISTS_CATEGORY,
                agentReplicaIndex: input.agentReplicaIndex,
                agentReplicaTotal: input.agentReplicaTotal,
                batchIndex: input.batchIndex,
                batchTotal: input.batchTotal,
            },
        );
        let specialistsStarted = false;

        this.agentLogger.debug({
            message: `[AGENT] Starting ${identity.name} for PR#${input.prNumber}`,
            context: identity.name,
            metadata: {
                organizationId: input.organizationAndTeamData?.organizationId,
                teamId: input.organizationAndTeamData?.teamId,
                prNumber: input.prNumber,
                filesCount: input.changedFiles.length,
            },
        });

        // Resolve BYOK config + model (org config → per-repo override → trial
        // default). Scoped locally to prevent cross-review races. → ModelFactory.
        const {
            byokConfig,
            main: mainModel,
            checkByokConfig,
        } = await this.resolveModels(input);
        // Preflight (context window + warnings) runs against the resolved model.
        // `effectiveModelName` tracks the model that actually ran (there is one
        // model per run now — no fallback provider swap).
        const modelName = mainModel.modelName;
        let effectiveModelName = mainModel.modelName;

        this.agentLogger.log({
            message: `[AGENT] ${identity.name} using model: ${modelName}`,
            context: identity.name,
        });

        input = this.applyModelSettings(input, modelName, byokConfig);

        // Check if the estimated prompt exceeds the context window budget
        // and needs chunking. The measurement accounts for diff + callGraph
        // + PR context + coverage list + static overhead (system prompt +
        // tool schemas) — not just the diff.
        // Looked up by the bare model id: the `provider:model` label misses the
        // mirror's exact and normalized keys.
        const windowModelId = mainModel.modelId ?? modelName;
        const primaryWindow = resolveContextWindowWithSource({
            byokMaxInputTokens: mainModel.maxInputTokens,
            modelName: windowModelId,
        });
        // LLM.run re-sends a failed call to the fallback: the review and its
        // verify must fit the smaller window too (#2233).
        const contextWindow = cappedByFallback(
            primaryWindow.tokens,
            byokConfig,
        );
        const contextWindowSource =
            contextWindow < primaryWindow.tokens
                ? ('fallback' as const)
                : primaryWindow.source;
        // The window is otherwise invisible: a model the mirror does not know
        // gets the 128k default with no error, and the review plans against it.
        this.agentLogger.log({
            message: `[AGENT] ${identity.name} context window: ${contextWindow} tokens for ${modelName}${contextWindowSource === 'fallback' ? " (its fallback's, the smaller)" : ''}`,
            context: identity.name,
            metadata: {
                organizationId: input.organizationAndTeamData?.organizationId,
                teamId: input.organizationAndTeamData?.teamId,
                prNumber: input.prNumber,
                modelName,
                modelId: windowModelId,
                contextWindowTokens: contextWindow,
                contextWindowSource,
            },
        });
        // Resolve adaptive-fit profile from the same context window the
        // preflight will check against. Prefer the stage-supplied profile
        // when present (it's authoritative — the stage owns callGraph and
        // skipHeavyPasses decisions and we need to agree). Falling back
        // to local resolution covers callers (CLI trial, ad-hoc tests)
        // that didn't go through the stage.
        const adaptiveProfile =
            input.adaptiveProfile ?? resolveAdaptiveProfile(contextWindow);
        // Ensure downstream estimators (estimateNonDiffOverheadTokens,
        // estimatePromptTokens, the prompt builders) all see the same
        // profile — without this the preflight would be computing the
        // FULL overhead even when the compact path will fire, throwing
        // before the strategies could rescue the run (the exact failure
        // mode caught by the first post-fix benchmark).
        if (!input.adaptiveProfile) {
            input = { ...input, adaptiveProfile };
        }
        // Track which adaptive strategies fired so they bubble up to the
        // orchestrator as ReviewWarning entries → end-review PR comment.
        const agentWarnings: ReviewWarning[] = [];
        const emitWarning = (kind: ReviewWarning['kind'], detail?: string) => {
            agentWarnings.push({
                kind,
                reason: 'small_context_window',
                contextWindowTokens: contextWindow,
                modelName,
                detail,
                agentName: this.getWarningName(identity.name),
            });
        };
        // Fail fast when the configured model's context window cannot
        // even hold the agent's static overhead. Without this, the loop
        // would run to AGENT_TIMEOUT_MS (30 min) while the LLM 400s on
        // every retry — see runAgentLoop. Surfaces as CONTEXT_OVERFLOW
        // via classifyLLMError → friendlyMessage on lastReviewError.
        const toolSchemaTokens = this.measureToolSchemaTokens(input);
        const fixedPromptTokens = (current: ReviewAgentInput) =>
            this.measureFixedPromptTokens(current, toolSchemaTokens);
        const inputRoom =
            adaptiveProfile.kind === 'full'
                ? contextWindow
                : Math.min(
                      contextWindow,
                      await slotInputRoom(byokConfig, async (slot) =>
                          (await declaredAnswerTokens(
                              slot,
                              slot?.maxOutputTokens && slot.maxOutputTokens > 0
                                  ? slot.maxOutputTokens
                                  : undefined,
                          )) ?? 0,
                      ),
                  );
        assertContextWindowFitsOverhead({
            overheadTokens: fixedPromptTokens(input),
            inputRoom,
            contextWindow,
            modelName,
        });
        if (adaptiveProfile.compactPrompt) {
            emitWarning('PROMPT_COMPACTED');
        }
        const promptBudget = Math.min(inputRoom, Math.floor(contextWindow * PROMPT_BUDGET_RATIO));
        // Adaptive fit: when the profile says so, truncate per-file
        // diffs before estimating tokens. Each truncated file gets a
        // marker so the agent knows context is missing. Skipped when
        // the file already fits under the cap (no behavior change).
        if (adaptiveProfile.maxDiffChars && input.changedFiles?.length) {
            const cap = adaptiveProfile.maxDiffChars;
            const truncatedNames: string[] = [];

            const truncatedFiles = input.changedFiles.map((f) => {
                const diff = f.patchWithLinesStr ?? f.patch ?? '';

                if (diff.length <= cap) {
                    return f;
                }

                const head = diff.slice(0, cap);
                const marker = `\n... (diff truncated to ${cap} chars by adaptive-fit; readFile for the rest)`;

                truncatedNames.push(f.filename ?? 'unknown');

                return f.patchWithLinesStr
                    ? { ...f, patchWithLinesStr: head + marker }
                    : { ...f, patch: head + marker };
            });

            if (truncatedNames.length > 0) {
                input = { ...input, changedFiles: truncatedFiles };
                this.agentLogger.log({
                    message: `[AGENT] ${identity.name} adaptive-fit: truncated ${truncatedNames.length} long diffs to ${cap} chars`,
                    context: identity.name,
                    metadata: {
                        truncatedFiles: truncatedNames,
                        maxDiffChars: cap,
                    },
                });
                emitWarning(
                    'DIFF_TRUNCATED',
                    `${truncatedNames.length} files truncated to ${cap} chars`,
                );
            }
        }

        const initialOverheadTokens = fixedPromptTokens(input);
        let estimatedPromptTokens = estimatePromptTokens(
            input.changedFiles,
            initialOverheadTokens,
        );

        // Large-PR filter + priority tiering: when the estimated prompt
        // exceeds the single-batch budget AND we're not in deep mode, tier
        // files so coverage relaxes from "inspect every file" to "inspect
        // criticals + 70% total", and (for built-in agents only) drop
        // low-signal files that either cannot fit in a chunk or push batching
        // past the batch cap.
        //
        // Adaptive fit (`compact+`): drop the `reviewMode !== 'deep'`
        // gate AND the prompt-overflow gate so the low-signal filter
        // always fires on small windows for built-in agents. Deep-mode
        // small-window reviews are still better than no review at all.
        let fileTiers: Map<string, CoverageTier> | undefined;
        const shouldFireFilter =
            input.changedFiles.length > 1 &&
            (adaptiveProfile.lowSignalFilterUnconditional ||
                (estimatedPromptTokens > promptBudget &&
                    input.reviewMode !== 'deep'));

        // Tiers only where main has them: a PR over the prompt budget or a
        // small-window model. With tiers, CompletionGatePolicy holds the
        // result until every critical hunk is read, which on a PR that fits
        // can run a finder that answers from the diff to its step cap.
        const shouldTierFiles = shouldFireFilter;

        if (shouldFireFilter && this.shouldDropLowSignalFiles()) {
            const filesBefore = input.changedFiles.length;
            const filteredFiles = adaptiveProfile.lowSignalFilterUnconditional
                ? applyLargePrAggressiveFilter(input.changedFiles)
                : planLargePrLowSignalDrop(
                      input.changedFiles,
                      computeChunkDiffBudget(
                          promptBudget,
                          initialOverheadTokens,
                          contextWindow,
                      ),
                  ).keptFiles;

            if (filteredFiles.length < filesBefore) {
                input = { ...input, changedFiles: filteredFiles };
                const filteredTokens = estimatePromptTokens(
                    input.changedFiles,
                    fixedPromptTokens(input),
                );

                this.agentLogger.log({
                    message: `[AGENT] ${identity.name} large-PR aggressive filter dropped ${filesBefore - filteredFiles.length} low-signal files (tests/md/css): ${estimatedPromptTokens} → ${filteredTokens} prompt tokens`,
                    context: identity.name,
                    metadata: {
                        filesBefore,
                        filesAfter: filteredFiles.length,
                        tokensBefore: estimatedPromptTokens,
                        tokensAfter: filteredTokens,
                        reviewMode: input.reviewMode,
                    },
                });
                estimatedPromptTokens = filteredTokens;

                if (adaptiveProfile.lowSignalFilterUnconditional) {
                    emitWarning(
                        'LOW_SIGNAL_FILES_DROPPED',
                        `${filesBefore - filteredFiles.length} files dropped (tests/md/css)`,
                    );
                } else {
                    // Full-size model, large PR: the same files are dropped, so
                    // the run records it too, with its own cause.
                    agentWarnings.push({
                        kind: 'LOW_SIGNAL_FILES_DROPPED',
                        reason: 'large_pr',
                        contextWindowTokens: contextWindow,
                        modelName,
                        detail: `${filesBefore - filteredFiles.length} files dropped (tests/md/css) to fit a large pull request`,
                        agentName: this.getWarningName(identity.name),
                    });
                }
            }
        }

        if (shouldTierFiles) {
            const scores = computeFileScores(
                input.changedFiles,
                input.callGraphJson,
            );
            fileTiers = assignFileTiers(scores);
            // Adaptive fit (`minimal`): every file is `optional` for the
            // coverage gate. The prompt still sends full diffs; sending
            // optional files as hunk headers is #2652.
            if (adaptiveProfile.allOptional) {
                for (const filename of fileTiers.keys()) {
                    fileTiers.set(filename, 'optional');
                }
            }

            let criticalCount = 0;
            let warmCount = 0;
            let optionalCount = 0;

            for (const tier of fileTiers.values()) {
                if (tier === 'critical') {
                    criticalCount++;
                } else if (tier === 'warm') {
                    warmCount++;
                } else {
                    optionalCount++;
                }
            }

            const hasCallGraph = !!input.callGraphJson?.edges?.length;

            this.agentLogger.debug({
                message: `[AGENT] ${identity.name} large-PR priority tiering: critical=${criticalCount} warm=${warmCount} optional=${optionalCount} / ${input.changedFiles.length} (callGraph=${hasCallGraph ? 'yes' : 'fallback'})`,
                context: identity.name,
                metadata: {
                    totalFiles: input.changedFiles.length,
                    criticalCount,
                    warmCount,
                    optionalCount,
                    usedCallGraph: hasCallGraph,
                    reviewMode: input.reviewMode,
                },
            });
            // Feeds the coverage list and the completion gate. Diffs are
            // sent whole whatever the tier (#2652), so the estimate above
            // must not discount optional files.
            input = { ...input, fileTiers };
        }

        if (
            estimatedPromptTokens > promptBudget &&
            input.changedFiles.length > 1
        ) {
            // Per-chunk diff budget: prompt budget minus the FULL non-diff
            // overhead every chunk pays again (static system prompt + tool
            // schemas, callGraph, coverage list, PR context). Previously we
            // only subtracted the static piece, so chunkDiffBudget was too
            // generous: a PR whose diffs alone fit in the budget but whose
            // total prompt overflowed by ~2% produced 1 chunk containing
            // every file, tripping the recursion guard and killing the
            // review. Aligning this with estimatePromptTokens (which uses
            // the same helper for the split decision) keeps the two ends
            // from drifting.
            const overheadTokens = fixedPromptTokens(input);
            const chunkDiffBudget = computeChunkDiffBudget(
                promptBudget,
                overheadTokens,
                contextWindow,
            );
            // Pre-check the chunker BEFORE recursing: if it would
            // produce a single chunk containing every file (small files
            // packing comfortably), splitting won't help — the prompt
            // overflow is from the overhead, not the diffs. Falling
            // through to runAgentLoop on the same stack frame lets the
            // agent loop's mid-stream compressor handle marginal
            // overflow. Without this
            // check, executeChunked would recurse → execute() at depth 1
            // → same chunking decision → infinite recursion bounded by
            // MAX_RECURSION_DEPTH = an opaque user-facing failure.
            const previewChunks = chunkFilesByTokenBudget(
                input.changedFiles,
                chunkDiffBudget,
            );

            if (
                previewChunks.length === 1 &&
                previewChunks[0].length === input.changedFiles.length
            ) {
                this.agentLogger.log({
                    message: `[AGENT] ${identity.name} chunker would return 1 chunk for ${input.changedFiles.length} files; running single batch directly (overhead, not diff size, is the constraint)`,
                    context: identity.name,
                    metadata: {
                        prNumber: input.prNumber,
                        filesCount: input.changedFiles.length,
                        overheadTokens,
                        chunkDiffBudget,
                        estimatedPromptTokens,
                        promptBudget,
                    },
                });
                // Fall through to the single-batch runAgentLoop path
                // below by NOT entering executeChunked. The variables
                // (estimatedPromptTokens, fileTiers, etc) are already
                // set and runAgentLoop's compressor will handle the
                // rest.
            } else {
                this.agentLogger.warn({
                    message: `[AGENT] ${identity.name} prompt exceeds context budget (${estimatedPromptTokens} tokens > ${promptBudget} budget), splitting into batches`,
                    context: identity.name,
                    metadata: {
                        estimatedPromptTokens,
                        promptBudget,
                        chunkDiffBudget,
                        contextWindow,
                        filesCount: input.changedFiles.length,
                    },
                });

                return runChunkedReview(input, {
                    identity,
                    agentCategory,
                    startTime,
                    diffBudget: chunkDiffBudget,
                    // Parent-level warnings emitted before the chunk split
                    // (PROMPT_COMPACTED, DIFF_TRUNCATED, LOW_SIGNAL_FILES_DROPPED)
                    // — forward so they're preserved in the
                    // final aggregate. Each per-batch execute() resolves the
                    // profile again and may emit additional dedup-able copies;
                    // dedupReviewWarnings in the orchestrator folds them.
                    parentWarnings: agentWarnings,
                    runBatch: (batchInput) => this.execute(batchInput),
                    logger: this.agentLogger,
                });
            }
        }

        const systemPrompt = this.buildSystemPrompt(input);
        const userPrompt = this.buildUserPrompt(input);

        this.agentLogger.log({
            message: `[AGENT] ${identity.name} prompt context: memoryRules=${input.memoryRules?.length ?? 0}, overrides=${!!input.v2PromptOverrides}, language=${input.languageResultPrompt || 'default'}`,
            context: identity.name,
        });

        // Emit progress: agent started
        progress.send({ status: 'started' });

        let agentTools: AgentRunToolset = NO_TOOLS;
        try {
            agentTools = await this.buildAgentTools(input);
            agentWarnings.push(...(agentTools.warnings ?? []));
            const knowledgeTools =
                input.knowledge && input.knowledgeReader
                    ? buildKnowledgeTools(
                          input.knowledge,
                          input.knowledgeReader,
                          this.getRunToolCache() ?? new RunToolCache(),
                          input.customAgentTooling?.onSkillRead,
                      )
                    : [];
            // Agent tools before the skill tools: astGrep is the same for
            // every custom agent without rules, while loadSkill/readSkillFile
            // enumerate this agent's skills. Tools shared by the custom agents
            // of a review come first, so their tool blocks stay identical
            // for as long as possible (the provider prompt cache is a prefix).
            const extraTools = [...agentTools.tools, ...knowledgeTools];
            // Secrets are passed via closure (not as tracing arg) so that
            // Langfuse span I/O never serialises API keys, tokens, or
            // NestJS service instances (which carry ConfigService with all env vars).
            const byokErrorCounter = this.byokErrorCounter;
            const loopSecrets: AgentLoopSecrets = {
                remoteCommands: input.remoteCommands,
                byokConfig,
                verifyByokConfig: checkByokConfig,
                gitHubToken: input.gitHubToken,
                linkedRepoAccess: input.linkedRepoAccess,
                referenceRepositories: knowledgeRepositories(
                    input.knowledge,
                    input.knowledgeReader,
                ),
                documentationSearchService: this.documentationSearchService,
                documentationSearchOptions: {
                    organizationAndTeamData: input.organizationAndTeamData,
                    prNumber: input.prNumber,
                    byokConfig,
                },
                byokErrorReporter: byokErrorCounter
                    ? (entry) => {
                          // Fire-and-forget; ByokErrorCounter.record never
                          // throws, but we still drop the promise so the
                          // LLM call path returns immediately.
                          void byokErrorCounter.record(entry);
                      }
                    : undefined,
                ...(extraTools.length ? { extraTools } : {}),
            };

            // The single agent-loop run against the one resolved model. There is
            // no fallback provider swap (removed in 04b-05) — a provider failure
            // fails the run. Progress counters live inside so it starts fresh.
            const runAttempt = async (modelParams: AgentModelParams) => {
                effectiveModelName = modelParams.modelName;

                // Accumulate tool calls for batch progress updates
                const recentToolCalls: AgentProgressEvent['toolCalls'] = [];
                let stepCount = 0;
                const PROGRESS_BATCH_SIZE = 5;

                const loopParams = {
                    systemPrompt,
                    userPrompt,
                    agentName: identity.name,
                    // Cost-span run name for THIS category's leaf model calls.
                    // LLM.run records the ONE usage span per call under this name;
                    // deriveArea buckets `code-review*` to the `review` area. No
                    // separate aggregate span is emitted (that double-counted).
                    usageRunName: this.getUsageRunName(),
                    telemetryMetadata: {
                        organizationId:
                            input.organizationAndTeamData?.organizationId,
                        teamId: input.organizationAndTeamData?.teamId,
                        pullRequestId: input.prNumber,
                        repositoryId: input.repositoryId,
                        provider: modelParams.modelName,
                    },
                    changedFiles: input.changedFiles,
                    prNumber: input.prNumber,
                    repositoryFullName: input.repositoryFullName,
                    baseBranch: input.baseBranch,
                    callGraph: input.callGraph,
                    fileTiers,
                    reviewMode: input.reviewMode,
                    maxSteps: input.maxSteps,
                    // Heavy-pass gating: forwarded explicitly because loopParams
                    // is built field-by-field. Without this line, callers like
                    // KodyRulesAgentProvider that opt out of synthesis-rescue
                    // would have their preference silently dropped here.
                    skipHeavyPasses: input.skipHeavyPasses,
                    skipSynthesisRescue: input.skipSynthesisRescue,
                    // Verifier evidence (issue #1313) — forwarded explicitly for
                    // the same reason as the two fields above: loopParams is
                    // built field-by-field, so without this line the verifier
                    // never sees prior-round decisions.
                    previousDecisions: input.previousDecisions,
                    // Same reason: the verifier judges repo_instruction
                    // findings against these.
                    repoInstructions: input.repoInstructions,
                    // The finder reads the listed files through
                    // readRepoInstruction; only an agent whose prompt lists
                    // them gets it.
                    listsRepoInstructions: listsRepoInstructions(
                        input.repoInstructions,
                        this.getAllowedSuggestionLabels(input),
                    ),
                    allowedLabels: this.getAllowedSuggestionLabels(input),
                    conventionGuides: this.getConventionGuides(input),
                    ...specLoopParams(this.getConventionSpecs(input), input),
                    // The target branch: the knowledge reader, else the
                    // sandbox's fetched base ref through sandbox.run (a code
                    // file a convention cites, with no skill or doc linked).
                    conventionGuideReader:
                        input.knowledgeReader ??
                        sandboxBaseBranchReader(
                            input.customAgentTooling?.sandbox,
                            input.baseBranch,
                        ),
                    teamInstructions: this.getTeamInstructions(),
                    laneFocus: this.getLaneFocus(input),
                    ...(agentTools.teamSystemTools?.length && {
                        teamSystemTools: agentTools.teamSystemTools,
                    }),
                    // Heavy mode (`--heavy`) — forwarded explicitly: loopParams is
                    // built field-by-field, so without this line the lenses never run.
                    heavy: this.runsHeavyLenses() && input.heavy,
                    onHeavyLensesStarted: (labels: string[]) => {
                        specialistsStarted = true;
                        specialistsProgress.send({
                            status: 'started',
                            specialists: runningSpecialists(
                                labels,
                                input.batchIndex,
                            ),
                        });
                    },
                    // A chunked review runs the lenses per batch: tell them so.
                    ...(this.runsHeavyLenses() &&
                        input.heavy &&
                        input.batchIndex &&
                        (input.batchTotal ?? 0) > 1 && {
                            lensBatch: {
                                index: input.batchIndex,
                                total: input.batchTotal,
                            },
                        }),
                    outlineFirst: input.outlineFirst,
                    // Context window is sized against the resolved model.
                    contextWindowTokens: contextWindow,
                    reasoningEffort: modelParams.reasoningEffort,
                    reasoningConfigOverride:
                        modelParams.reasoningConfigOverride,
                    byokProvider: modelParams.byokProvider,
                    // Without this the reasoning mapper can't tell an Opus 5
                    // from a Sonnet 4.5 and has to guess the thinking shape —
                    // and the wrong guess is a 400 that fails the review.
                    modelName: modelParams.modelName,
                    // Drives the BYOK concurrency limiter bucket + wrapper role.
                    byokRole: modelParams.role,
                    openrouterProviderOrder:
                        modelParams.openrouterProviderOrder,
                    openrouterAllowFallbacks:
                        modelParams.openrouterAllowFallbacks,
                    parentSignal: input.parentSignal,

                    onStepFinish: (step: any) => {
                        stepCount++;
                        if (step.toolCalls) {
                            for (const tc of step.toolCalls) {
                                this.agentLogger.log({
                                    message: `[AGENT-TOOL] PR#${input.prNumber} ${identity.name} tool=${tc.toolName}`,
                                    context: identity.name,
                                });
                                recentToolCalls.push({
                                    tool: tc.toolName,
                                    args: JSON.stringify(
                                        tc.args || tc.input || {},
                                    ).substring(0, 100),
                                });
                            }
                        }
                        // Batch progress update every N steps
                        if (
                            stepCount % PROGRESS_BATCH_SIZE === 0 &&
                            recentToolCalls.length > 0
                        ) {
                            progress.send({
                                status: 'investigating',
                                step: stepCount,
                                toolCalls: [...recentToolCalls],
                            });
                            recentToolCalls.length = 0; // Clear after sending
                        }
                    },
                };

                // The agent harness is the only engine now (legacy loop retired).
                const loopFn = runAgentLoopViaCore;

                // Span input: strip the changedFiles patches (large) from
                // loopParams so the trace records shape without every diff.
                const { changedFiles: _cf, ...restParams } = loopParams as any;
                const safeInput = {
                    ...restParams,
                    ...(_cf && {
                        changedFiles: _cf.map(
                            ({ patch: _patch, ...rest }: Record<string, any>) =>
                                rest,
                        ),
                    }),
                };

                return runAgentWithTrace(
                    {
                        traceName: identity.name,
                        organizationId:
                            input.organizationAndTeamData?.organizationId,
                        teamId: input.organizationAndTeamData?.teamId,
                        prNumber: input.prNumber,
                        repositoryId: input.repositoryId,
                    },
                    safeInput,
                    () => loopFn(loopParams, loopSecrets),
                );
            };

            // Single run against the one resolved model — no fallback provider
            // swap (removed in 04b-05).
            const agentResult = await runAttempt(mainModel);

            // The provider run failed. Throw so the orchestrator records a real
            // failure — otherwise the harness's swallowed error (a non-throwing
            // error-status result, finishReason 'error') would surface as a
            // silent "0 suggestions, 0 failures" SUCCESS, masking a provider
            // outage. The thrown message is classified (classifyLLMError) into
            // the end-review comment's failure reason.
            const providerError = providerErrorFromResult(agentResult);
            if (providerError) {
                throw providerError;
            }

            const durationMs = Date.now() - startTime;

            // Usage is recorded by LLM.run — ONE cost span per leaf model call
            // (finder + verify + resample + prose-recovery), each carrying the
            // `code-review-*` runName so `deriveArea` buckets it to `review`.
            // The old aggregate span (recordAgentUsageSpans) is gone: it
            // re-recorded the same tokens the leaf spans already record, which
            // double-counted the review's cost on the Token Usage screen.

            const mapped = this.mapFindings(agentResult, input);
            const suggestions = mapped.suggestions;
            if (mapped.droppedForPath > 0) {
                agentWarnings.push(
                    buildPathMismatchWarning({
                        count: mapped.droppedForPath,
                        modelName,
                        agentName: this.getWarningName(this.getIdentity().name),
                    }),
                );
            }

            if (mapped.discardedByVerifyError.length > 0) {
                agentWarnings.push(
                    buildVerifyUnavailableWarning({
                        count: mapped.discardedByVerifyError.length,
                        modelName,
                        agentName: this.getWarningName(this.getIdentity().name),
                    }),
                );
            }

            // Emit progress: agent completed
            // The agent hit a hard limit when its finder ended without
            // submitting a result: out of steps, or its turn truncated by the
            // provider. A run that finished with nothing to report is not one.
            // A per-agent timeout aborts the run and fails the agent above.
            // A custom agent that ended without submitting a result and
            // reported nothing stopped early too: its silence is not a clean
            // check. The generalist's prose answer stays with prose recovery.
            const endedWithoutResult =
                this.readsMissingResultAsIncomplete() &&
                agentResult.incompleteReason === undefined &&
                agentResult.submittedResult === false &&
                agentResult.finishReason !== 'error' &&
                suggestions.length === 0;
            const hitHardLimit =
                agentResult.incompleteReason !== undefined ||
                endedWithoutResult;
            const stopReason: ReviewAgentOutput['finishReason'] =
                agentResult.incompleteReason === 'truncated'
                    ? 'truncated'
                    : endedWithoutResult
                      ? 'no-result'
                      : hitHardLimit
                        ? 'max-steps'
                        : 'stop';

            // Each agent counts its own findings: the lenses' leave the
            // generalist's count and go on the Specialist Agents entry.
            const lensKept = keptByLensTotal(mapped.keptByLens);
            if (agentResult.heavyLensOutcomes?.length) {
                const specialists = finishedSpecialists(
                    agentResult.heavyLensOutcomes,
                    mapped.keptByLens,
                    input.batchIndex,
                    typeof byokConfig?.provider === 'string'
                        ? byokConfig.provider
                        : undefined,
                );
                specialistsProgress.send({
                    status: specialists.every((e) => e.status !== 'success')
                        ? 'error'
                        : 'completed',
                    findings: lensKept,
                    specialists,
                });
            }

            progress.send({
                status: hitHardLimit ? 'error' : 'completed',
                findings: mapped.ownSuggestions.length,
                durationMs,
                totalTokens: agentResult.usage.totalTokens,
                step: agentResult.steps,
                finishReason: stopReason,
                source: agentResult.source,
                coverage: agentResult.coverage,
                verification: agentResult.verification,
                anomalies: agentResult.anomalies,
                suggestionsPreview: mapped.ownSuggestions
                    .slice(0, 10)
                    .map((s) => ({
                        relevantFile: s.relevantFile,
                        relevantLinesStart: s.relevantLinesStart,
                        relevantLinesEnd: s.relevantLinesEnd,
                        oneSentenceSummary: s.oneSentenceSummary,
                        label: s.label,
                        severity: s.severity,
                    })),
                toolCalls: agentResult.toolCalls.map((tc) => ({
                    tool: tc.toolName || tc.tool,
                    args: JSON.stringify(tc.args).substring(0, 100),
                })),
            });

            const cacheReadTokens =
                (agentResult.usage as any).cacheReadTokens ?? 0;
            const cacheWriteTokens =
                (agentResult.usage as any).cacheWriteTokens ?? 0;
            const cacheHitRate =
                agentResult.usage.inputTokens > 0
                    ? Math.round(
                          (cacheReadTokens / agentResult.usage.inputTokens) *
                              100,
                      )
                    : 0;

            this.agentLogger.debug({
                message: `[AGENT] ${identity.name} completed for PR#${input.prNumber}: ${suggestions.length} suggestions in ${durationMs}ms (source=${agentResult.source}, steps=${agentResult.steps}, tools=${agentResult.toolCalls.length}, input=${agentResult.usage.inputTokens} [cacheRead=${cacheReadTokens}, hit=${cacheHitRate}%], output=${agentResult.usage.outputTokens}, total=${agentResult.usage.totalTokens})`,
                context: identity.name,
                metadata: {
                    organizationId:
                        input.organizationAndTeamData?.organizationId,
                    prNumber: input.prNumber,
                    suggestionsCount: suggestions.length,
                    durationMs,
                    source: agentResult.source,
                    steps: agentResult.steps,
                    toolCalls: agentResult.toolCalls.length,
                    inputTokens: agentResult.usage.inputTokens,
                    cacheReadTokens,
                    cacheWriteTokens,
                    cacheHitRate,
                    outputTokens: agentResult.usage.outputTokens,
                    totalTokens: agentResult.usage.totalTokens,
                    finishReason: agentResult.finishReason,
                    model: effectiveModelName,
                    coverage: agentResult.coverage,
                    verification: agentResult.verification,
                    anomalies: agentResult.anomalies,
                },
            });

            return {
                suggestions,
                discardedBySeverity: mapped.discardedBySeverity,
                discardedByVerify: mapped.discardedByVerify,
                discardedByVerifyError: mapped.discardedByVerifyError,
                agentName: identity.name,
                agentCategory,
                agentReplicaIndex: input.agentReplicaIndex,
                agentReplicaTotal: input.agentReplicaTotal,
                turnsUsed: agentResult.steps,
                durationMs,
                ...(lensKept > 0 && { specialistFindings: lensKept }),
                // Merge agent-loop-emitted warnings (currently none — the
                // loop's warnings: [] is the PR1 placeholder) with the
                // strategy warnings emitted in this provider above.
                warnings: [...agentWarnings, ...(agentResult.warnings ?? [])],
                // Carry the cut-short signal out of the provider. It used to
                // stop at `progress.send` (UI only), so the pipeline had no way
                // to tell "found nothing" from "never finished looking".
                hitHardLimit,
                finishReason: stopReason,
            };
        } catch (error) {
            const durationMs = Date.now() - startTime;
            const errMsg =
                error instanceof Error ? error.message : String(error);
            const errName = error instanceof Error ? error.name : undefined;

            // Classify HERE, while the error still carries its status and
            // response body, and attach the result so every downstream reader
            // (orchestrator, stage, PR comment, UI label) shares one actionable
            // sentence instead of re-deriving from a lossy copy.
            const classification =
                getClassification(error) ??
                classifyLLMError(
                    error,
                    typeof byokConfig?.provider === 'string'
                        ? byokConfig.provider
                        : undefined,
                );
            if (error instanceof Error) {
                attachClassification(error, classification);
            }

            // The generalist failing stops its lenses (runFinderWithVerify).
            if (specialistsStarted) {
                specialistsProgress.send({
                    status: 'error',
                    specialistsStoppedByGeneralist: true,
                });
            }

            progress.send({
                status: 'error',
                durationMs,
                errorMessage: errMsg.substring(0, 500),
                errorName: errName,
                errorFriendlyMessage: classification.friendlyMessage,
            });
            // Terminal BYOK (suspended key / no credit) → warn: user's provider
            // config, not a Kodus fault. Reuses the classification computed
            // above; a real fault stays error.
            this.agentLogger[
                isTerminalCategory(classification.category) ? 'warn' : 'error'
            ]({
                message: `[AGENT] ${identity.name} failed for PR#${input.prNumber} after ${durationMs}ms: ${errMsg}`,
                context: identity.name,
                error,
                metadata: {
                    prNumber: input.prNumber,
                    durationMs,
                    model: effectiveModelName,
                    errorName: errName,
                    errorStack:
                        error instanceof Error
                            ? error.stack?.substring(0, 500)
                            : undefined,
                },
            });
            // Re-throw so the orchestrator's Promise.allSettled captures this
            // as a rejected agent and accounts for it in `failures[]`. Before
            // this, we returned `{ suggestions: [], turnsUsed: 0 }` which the
            // orchestrator treated as a fulfilled-with-no-findings result,
            // silently masking real crashes as legitimate "0 suggestions".
            throw error;
        } finally {
            await agentTools.close().catch(() => undefined);
        }
    }

    /**
     * Map raw agent findings → CodeSuggestion (path validation, kody-rule UUID
     * recovery, label/severity) under this agent's label policy. Extracted to
     * FindingMapper; public so the parse eval (evals/parse) maps recorded run
     * ends the way a review does.
     */
    mapFindings(
        agentResult: MappableAgentResult,
        input: ReviewAgentInput,
    ): MappedFindings {
        return mapAgentFindings(agentResult, {
            changedFiles: input.changedFiles,
            kodyRules: input.kodyRules,
            prNumber: input.prNumber,
            organizationId: input.organizationAndTeamData?.organizationId,
            teamId: input.organizationAndTeamData?.teamId,
            isKodyRules: this.getCategoryLabel() === 'kody_rules',
            leanOutput:
                this.getCategoryLabel() !== 'kody_rules' &&
                this.getConventionGuides(input) === undefined,
            identityName: this.getIdentity().name,
            labelPolicy: {
                categoryLabel: this.getCategoryLabel(),
                allowedLabels: this.getAllowedSuggestionLabels(input),
                supportsMixed: this.supportsMixedLabels(),
            },
            logger: this.agentLogger,
        });
    }

    /** Subclass-specific bits the (pure) prompt builders need. */
    private promptMeta(input: ReviewAgentInput): PromptAgentMeta {
        return {
            identity: this.getIdentity(),
            categoryPrompt: this.getCategoryPrompt(input),
            categoryLabel: this.getCategoryLabel(),
            allowedLabels: this.getAllowedSuggestionLabels(input),
            supportsMixed: this.supportsMixedLabels(),
            conventionGuides: this.getConventionGuides(input),
            conventionSpecs: this.getConventionSpecs(input),
            conventionSpecFiles: specFilesOf(
                this.getConventionSpecs(input),
                input,
            ),
            knowledgeSection: renderKnowledgeSection(input.knowledge),
        };
    }

    /**
     * Tokens of the finder's tool schemas, as the loop counts them for its
     * compressor. The agent's own tools (custom agents, knowledge) are built
     * later and are not counted here.
     */
    private measureToolSchemaTokens(input: ReviewAgentInput): number {
        const { registry } = buildFinderToolRegistry({
            remoteCommands: input.remoteCommands,
            gitHubToken: input.gitHubToken,
            repositoryFullName: input.repositoryFullName,
            documentationSearchService: this.documentationSearchService,
            callGraph: input.callGraph,
            linkedRepoAccess: input.linkedRepoAccess,
            referenceRepositories: knowledgeRepositories(
                input.knowledge,
                input.knowledgeReader,
            ),
        });
        return estimateOverheadTokens(undefined, [
            ...registry.list(),
            submitResultTool,
        ]);
    }

    /**
     * Everything the first call sends besides the diffs: system prompt,
     * user prompt with every diff emptied, and the tool schemas. Rendered by
     * the same builders as the real prompt, so it follows the profile and
     * whatever the prompt carries. The callGraph is counted on its own: the
     * same string every pass, so a large one is tokenized once.
     */
    private measureFixedPromptTokens(
        input: ReviewAgentInput,
        toolSchemaTokens: number,
    ): number {
        const withoutDiffs: ReviewAgentInput = {
            ...input,
            callGraph: undefined,
            changedFiles: input.changedFiles.map((f) => ({
                ...f,
                patch: '',
                patchWithLinesStr: '',
            })),
        };
        return (
            estimateTextTokens(this.buildSystemPrompt(input)) +
            estimateTextTokens(this.buildUserPrompt(withoutDiffs)) +
            estimateTextTokens(input.callGraph ?? '') +
            toolSchemaTokens
        );
    }

    private buildSystemPrompt(input: ReviewAgentInput): string {
        return buildSystemPromptFor(input, this.promptMeta(input));
    }

    /** Protected so KodyRulesAgentProvider can override the user prompt. */
    protected buildUserPrompt(input: ReviewAgentInput): string {
        return buildUserPromptFor(input, this.promptMeta(input));
    }
}

/** The other repositories an agent's skills and docs come from
 *  (`owner/repo:path` → `owner/repo`), which readReference may read. */
export function knowledgeRepositories(
    knowledge: ResolvedKnowledge | undefined,
    reader: BaseBranchReader | undefined,
): string[] {
    const paths = [
        ...(knowledge?.skills ?? []).map((skill) => skill.path),
        ...(knowledge?.docs ?? []).map((doc) => doc.path),
    ];
    return [
        ...new Set(
            paths
                // Only what the reader routes to a linked repository: a path
                // of the reviewed repository can hold a colon too.
                .filter((path) => reader?.isOtherRepository?.(path))
                .map((path) => parseKnowledgeSourcePath(path)?.repository)
                .filter((repository): repository is string => !!repository),
        ),
    ];
}

/** The loop fields of an agent's specs (#2921): the patterns, and the pull
 *  request a spec must belong to (its files in every round, ignored ones
 *  included, else this round's; its title and description). Nothing for an
 *  agent without specs, whose loop stays as before. */
export function specLoopParams(
    specs: string[] | undefined,
    input: Pick<
        ReviewAgentInput,
        'specPullRequestFiles' | 'changedFiles' | 'prTitle' | 'prBody'
    >,
): {
    conventionSpecs?: string[];
    specPullRequest?: { files: string[]; text: string };
} {
    if (specs === undefined) return {};
    if (!specs.length) return { conventionSpecs: [] };
    return {
        conventionSpecs: specs,
        specPullRequest: {
            files:
                input.specPullRequestFiles ??
                (input.changedFiles ?? []).map((file) => file.filename),
            text: [input.prTitle, input.prBody]
                .filter((part) => part?.trim())
                .join('\n\n'),
        },
    };
}

/** The pull request's files under an agent's spec patterns, which its prompt
 *  names: the agent is not handed them when they are outside its scope. */
export function specFilesOf(
    specs: string[] | undefined,
    input: Parameters<typeof specLoopParams>[1],
): string[] | undefined {
    if (!specs?.length) return undefined;
    return specLoopParams(specs, input).specPullRequest?.files.filter(
        (file) => matchingSpecPattern(file, specs) !== undefined,
    );
}
