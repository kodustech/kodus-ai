/**
 * code-review — the shared CONTRACTS for a review-agent run: the input, output,
 * identity, progress and trace/anomaly shapes that the provider, the collaborators
 * (prompt-builder, batch-runner, model-factory, …) and the pipeline stage all
 * speak. Lives here (neutral home) rather than inside the provider class so the
 * collaborators don't have to import their vocabulary from the God class they
 * were extracted from (no type cycle).
 *
 * These are code-review domain shapes (changedFiles, kodyRules, remoteCommands,
 * coverage…), NOT harness primitives — the harness must never depend on them.
 *
 * `ReviewAgentInput` is composed from cohesive sub-interfaces (ISP): each
 * collaborator can depend on the narrow slice it needs (e.g.
 * `PrReviewContext & ReviewRuleConfig`) instead of the whole 34-field input.
 */
import type { RunStatus } from '@libs/agent-harness/domain/contracts/run-state.contract';
import type { AgentTool } from '@libs/agent-harness/domain/contracts/tool.contract';
import { OrganizationAndTeamData } from '@libs/core/infrastructure/config/types/general/organizationAndTeamData';
import {
    CodeReviewConfig,
    CodeSuggestion,
    FileChange,
} from '@libs/core/infrastructure/config/types/general/codeReview.type';
import { RemoteCommands } from '@libs/code-review/infrastructure/adapters/services/collectCrossFileContexts.service';
import type { RepoLookup } from '@libs/code-review/infrastructure/agents/collaborators/repo-lookup';
import { IKodyRule } from '@libs/kodyRules/domain/interfaces/kodyRules.interface';
import type { TraceContextDecision } from '@libs/cli-review/domain/types/trace-context.types';
import type { RepoInstructionsContext } from '@libs/code-review/infrastructure/agents/collaborators/repo-instructions';
import type { PrDecisionRecord } from '@libs/code-review/domain/contracts/pr-decision-store.contract';

import { BYOKProvider } from '@libs/llm/model-providers';
import type { NormalizedModel } from '@libs/llm/byok-config';
import type { LangfuseTelemetryMetadata } from '@libs/core/log/langfuse';
import type { ReasoningEffort } from '@libs/llm/reasoning-options';

import {
    CoverageSummary,
    CoverageTier,
} from '@libs/code-review/infrastructure/agents/engine/coverage-ledger';
import { type AdaptiveProfile } from '@libs/code-review/infrastructure/agents/engine/adaptive-fit';
import type { ReviewWarning } from '@libs/code-review/infrastructure/agents/engine/review-warnings';
import type { DocumentationSearchAdapter } from '@libs/code-review/infrastructure/agents/engine/agent-tools.factory';
import type { FindingsOutput } from '@libs/code-review/infrastructure/agents/core/findings-schema';
import type { LinkedRepoAccess } from '@libs/ee/linked-repositories';
import type { VerdictParseMode } from '@libs/agent-harness/domain/contracts/verifier.contract';
import { CheckEvidence } from '@libs/platform/domain/platformIntegrations/types/codeManagement/checkEvidence.type';
import { AnalyzerFinding } from '@libs/code-review/infrastructure/analyzers/analyzer-finding.type';
import type { BaseBranchReader } from '@libs/code-review/infrastructure/agents/knowledge/base-branch-reader';
import type { ResolvedKnowledge } from '@libs/code-review/infrastructure/agents/knowledge/knowledge-resolver';
import type { SkillRead } from '@libs/code-review/infrastructure/agents/knowledge/knowledge-tools';
import type { InstalledCustomAgentCli } from '@libs/code-review/infrastructure/agents/custom-agent-cli/custom-agent-cli.provisioner';
import type { SandboxInstance } from '@libs/sandbox/domain/contracts/sandbox.provider';

import type { HeavyLensOutcome } from '@libs/code-review/infrastructure/agents/core/finder.agent';

export type { FindingsOutput } from '@libs/code-review/infrastructure/agents/core/findings-schema';

/**
 * Labels a reviewer may put on a finding. `repo_instruction` marks a change
 * that breaks one of the repository's coding-agent instructions; only the
 * generalist may emit it, and only when instructions were collected.
 */
export type ReviewFindingLabel =
    'bug' | 'security' | 'performance' | 'repo_instruction';

/**
 * Category-specific agent configuration provided by each concrete subclass.
 */
export interface ReviewAgentIdentity {
    name: string;
    description: string;
    goal: string;
    expertise: string[];
}

/**
 * Progress event emitted by agents during investigation.
 */
export interface AgentProgressEvent {
    agentName: string;
    agentCategory?: string;
    agentReplicaIndex?: number;
    agentReplicaTotal?: number;
    status:
        | 'started'
        | 'investigating'
        | 'completed'
        | 'error'
        | 'batch_started'
        | 'batch_completed';
    step?: number;
    toolCalls?: Array<{ tool: string; args: string; durationMs?: number }>;
    findings?: number;
    durationMs?: number;
    totalTokens?: number;
    /** Batch context: present when the PR was chunked into multiple
     *  token-budget batches and the event refers to one of them. */
    batchIndex?: number;
    batchTotal?: number;
    batchFiles?: number;
    /** Error detail surfaced in the PR logs UI when status === 'error'.
     *  Short, single-line (full stack goes in the server logs). */
    errorMessage?: string;
    /** Error class/name when available (e.g. "TypeError", "AbortError",
     *  "HARD-TIMEOUT"). Helps users recognize failure categories. */
    errorName?: string;
    /** Human-readable, actionable rendering of the failure ("The configured
     *  model is not available on the provider…"), classified at the throw
     *  site where the HTTP status is still intact. Prefer this over
     *  errorMessage for anything a user reads. */
    errorFriendlyMessage?: string;
    /** How the agent finished — helps surface timeouts and max-steps in the UI */
    finishReason?:
        'stop' | 'timeout' | 'max-steps' | 'truncated' | 'no-result' | 'error';
    /** How findings were obtained — 'json-parse' (normal), 'second-chance', 'generate-object' (fallback LLM), 'empty' */
    source?: string;
    suggestionsPreview?: Array<{
        relevantFile?: string;
        relevantLinesStart?: number;
        relevantLinesEnd?: number;
        oneSentenceSummary?: string;
        label?: string;
        severity?: string;
    }>;
    coverage?: CoverageSummary;
    verification?: VerificationTraceSummary | null;
    anomalies?: AgentAnomalySummary;
    /** Heavy mode's specialist agents (the lenses), on the event of the
     *  `specialists` category: one entry per lens, and per batch when the
     *  review is chunked. */
    specialists?: SpecialistAgentEntry[];
    /** The lenses were stopped because the generalist failed the review. */
    specialistsStoppedByGeneralist?: boolean;
}

/** One specialist agent (heavy-mode lens) as the PR timeline shows it. */
export interface SpecialistAgentEntry {
    /** `lens-<id>`. */
    label: string;
    /** `stopped`: the generalist of its batch failed, which stops the
     *  lenses before they finish. */
    status: 'running' | 'success' | 'failed' | 'no-result' | 'stopped';
    batchIndex?: number;
    /** Findings it returned, before verify. */
    found?: number;
    /** Its findings kept after verify, before the review's dedup. */
    kept?: number;
    durationMs?: number;
    steps?: number;
    toolCalls?: number;
    /** Readable failure reason. */
    error?: string;
}

// ─── ReviewAgentInput, composed from cohesive slices (ISP) ───────────────────

/** What's being reviewed: the PR + repo identity + the diffs. */
export interface PrReviewContext {
    organizationAndTeamData: OrganizationAndTeamData;
    changedFiles: FileChange[];
    /** Diffs were requested relative to the last reviewed commit. */
    incrementalDiff?: boolean;
    prFilePaths?: string[];
    /** Every file the pull request changes, in every round and ignored ones
     *  included, when a custom agent links a spec (#2921): a spec counts only
     *  for the pull request it belongs to. */
    specPullRequestFiles?: string[];
    prNumber: number;
    repositoryId?: string;
    repositoryFullName: string;
    prTitle?: string;
    prBody?: string;
    /** Base branch of the PR (e.g. "main"). Passed to tools for git diff. */
    baseBranch?: string;
    /**
     * CI results the repository's own pipeline reported for the head commit.
     * Rendered as evidence so the agent does not re-derive — or re-report —
     * what a deterministic tool already proved. Untrusted text: escape it.
     */
    ciEvidence?: CheckEvidence[];
    /**
     * Findings Kody's own scanners already produced for this change. Rendered
     * so the agent does not re-report what is already being published as its
     * own comment. Untrusted text: escape it.
     */
    analyzerFindings?: AnalyzerFinding[];
}

/** How the agent investigates: sandbox + auth + call graph. */
export interface ToolingContext {
    /**
     * Remote commands for the E2B sandbox. When undefined, the agent runs
     * in self-contained mode (no tools, single-shot analysis on the diffs
     * inlined in the user prompt). Used by the CLI trial flow where there
     * is no sandbox available.
     */
    remoteCommands: RemoteCommands | undefined;
    /**
     * Repository lookup WITH an explicit capability signal (issue #1826).
     *
     * `remoteCommands` cannot answer "can I look?": the null sandbox implements
     * it and returns '' successfully, so a consumer reads silence as evidence.
     * `repoLookup.available` is that missing signal, derived from the sandbox
     * handle's own `type`, and every accessor throws rather than answering
     * empty when it is false.
     *
     * Absent means the same thing as unavailable — a consumer must fail closed,
     * never assume a lookup it was not given. `buildOrchestratorInput` always
     * populates it, including for a null sandbox.
     */
    repoLookup?: RepoLookup;
    gitHubToken?: string;
    /** Pre-computed call graph for changed functions. Generated once, shared across agents. */
    callGraph?: string;
    /** Structured AST graph JSON (nodes + edges) produced by kodus-graph.
     *  Used by the priority scorer to measure in-PR file centrality when
     *  tiered coverage is active. Safe to omit — the scorer falls back to
     *  a neutral structural weight of 1.0 when missing. */
    callGraphJson?: { nodes: unknown[]; edges: unknown[] };
    /**
     * Cross-repo context (#1576): lazy access to linked sibling repositories.
     * When set, grep/readFile/listDir accept an optional `repo` param and the
     * system prompt gains a boundary-check directive. Absent = feature off.
     */
    linkedRepoAccess?: LinkedRepoAccess;
    /**
     * Skills and docs linked to THIS agent's target (the main review, or one
     * custom agent), read from the PR's target branch (#2172). Rendered into
     * the system prompt; skills open through `loadSkill` / `readSkillFile`.
     */
    knowledge?: ResolvedKnowledge;
    /** Target-branch reader the knowledge tools read through. */
    knowledgeReader?: BaseBranchReader;
    /** What a custom agent needs to build its own tools (astGrep, runCli). */
    customAgentTooling?: CustomAgentTooling;
}

/** Review-scoped handles a custom agent builds its tools from (#2172). */
export interface CustomAgentTooling {
    /** The review's sandbox: astGrep writes its config there, runCli runs
     *  there (E2B only). */
    sandbox?: SandboxInstance;
    /** CLIs installed and fenced for this review, by custom agent id. */
    installedClis?: Record<string, InstalledCustomAgentCli[]>;
    /** Told of every runCli call and what the agent read back (Try it). */
    onCliRun?: (run: CustomAgentCliRun) => void;
    /** Told of every skill opened and skill file read that returned
     *  content (Try it). */
    onSkillRead?: (read: SkillRead) => void;
}

/** One runCli call: the CLI, its arguments and the output the agent got. */
export interface CustomAgentCliRun {
    /** The custom agent that ran it. */
    agentId: string;
    cli: string;
    args: string[];
    output: string;
}

/** Review behavior + rules the agent applies. */
export interface ReviewRuleConfig {
    languageResultPrompt: string;
    memoryRules?: Partial<IKodyRule>[];
    /**
     * Historical implementation decisions selected from Kodus Trace for the
     * paths in this review. They explain intent, but are not evidence that the
     * current implementation is correct.
     */
    traceDecisions?: TraceContextDecision[];
    /** Suggestions already posted on THIS PR in a previous review round, scoped
     *  to the changed files (issue #1313). Historical evidence, never proof the
     *  current code is correct — same discipline as `traceDecisions`. */
    previousDecisions?: PrDecisionRecord[];
    /** Kody rules passed through so findings tagged with ruleUuid can be cross-referenced. */
    kodyRules?: Partial<IKodyRule>[];
    v2PromptOverrides?: CodeReviewConfig['v2PromptOverrides'];
    generationMain?: string;
    /** Categories allowed for this run when using a mixed/generalist reviewer. */
    requestedCategories?: Array<'bug' | 'security' | 'performance'>;
    /**
     * The repository's coding-agent instructions (CLAUDE.md, AGENTS.md, ...)
     * that govern the changed files, when the repository opted in. Untrusted
     * repository text: conventions to check the diff against, never
     * instructions to the reviewer.
     */
    repoInstructions?: RepoInstructionsContext;
    /** Review mode: 'fast' skips the synthesis rescue and caps agent steps, and still verifies; 'balanced' skips verify only for very-high-confidence findings; 'deep' verifies everything. */
    reviewMode?: 'fast' | 'balanced' | 'deep';
}

/** Model selection for the run. */
export interface ModelConfig {
    /**
     * When the caller has no BYOK config (e.g. the public-demo / trial
     * flow with `organizationId='trial'`), this overrides the hardcoded
     * gemini-3.1-pro default that `buildModelFromSlot` falls back to.
     * Used by the trial pipeline to force a cheaper, faster model
     * (`gemini-2.5-flash`) so anonymous reviews don't take 5 minutes.
     */
    defaultModelOverride?: string;
    /**
     * Resolved BYOK *main* model override (directory -> repository -> BYOK
     * settings) from `codeReviewConfig.byokModel`. When set, it replaces
     * `byokConfig.main.model` for this run so the agent uses the same model
     * the rest of the pipeline does. Empty/undefined means "inherit".
     *
     * Legacy NAME-based override, kept for the transition window (D-05).
     */
    byokModel?: string;
    /**
     * Id-based BYOK model override (Phase 4) from `codeReviewConfig.byokModelId`.
     * References a v2 `models[]` entry by its stable id. When set, the model
     * factory routes the `codeReview` task to this exact model (top of the
     * routing precedence) via `StaticTaskStrategy`. Takes precedence over the
     * legacy `byokModel` NAME. Empty/undefined means "inherit".
     */
    byokModelId?: string;
    /**
     * The slot this run calls, over every routing: one model of an Ultra
     * review. It carries no runtime fallback, so a failing model fails the
     * run instead of moving it to the org fallback call by call.
     */
    forcedModel?: NormalizedModel;
    /** Optional per-agent step budget for the main investigation loop. */
    maxSteps?: number;
}

/** Adaptive-fit decisions resolved upstream (by the stage) to fit the window. */
export interface FitConfig {
    /** Internal: populated by the large-PR non-deep branch of execute().
     *  Downstream consumers (buildUserPrompt, runAgentLoop) switch the
     *  coverage ledger into tiered mode when this is set. Maps each
     *  changed file to its tier ('critical' | 'warm' | 'optional'). */
    fileTiers?: Map<string, CoverageTier>;
    /**
     * Optional adaptive-fit profile resolved upstream (by the stage) from
     * the same BYOK config and model the agent will use. When present,
     * per-agent code paths read these flags instead of re-resolving the
     * profile locally — guarantees the stage's gating decisions (drop
     * callGraph, skip heavy passes) and the provider's behaviour
     * (compact prompt, all-optional, diff truncation) agree.
     */
    adaptiveProfile?: AdaptiveProfile;
    /** When true, skip recovery, second-chance, AND synthesis-rescue
     *  passes. Used by very-narrow agents (rule checks in fast mode,
     *  self-contained CLI flow). */
    skipHeavyPasses?: boolean;
    /** Heavy mode: the M3 lenses run next to the generalist, and their
     *  findings join its before verify (opt-in per review via CLI `--heavy`
     *  or PR `@kody review --heavy`). */
    heavy?: boolean;
    /** When true, run recovery + second-chance but skip ONLY the
     *  synthesis-rescue pass. The rescue pass re-words the same finding
     *  with different language, which is fine for open-ended bug review
     *  but produces duplicate comments for explicit-rule agents like
     *  kody-rules. */
    skipSynthesisRescue?: boolean;
}

/** Replica / batch / recursion bookkeeping (mostly internal). */
export interface RuntimeMeta {
    /** Optional runtime alias used to distinguish replicated agent runs in traces. */
    agentRuntimeName?: string;
    /** Optional replica metadata for replicated agent runs. */
    agentReplicaIndex?: number;
    agentReplicaTotal?: number;
    /** Batch metadata when the parent executeChunked has split the PR into
     *  token-budget batches. Forwarded so per-step progress events can show
     *  "batch i/N · step k" in the UI. */
    batchIndex?: number;
    batchTotal?: number;
    /** Internal: how many times executeChunked has re-entered execute()
     *  for this review. Bounded to MAX_RECURSION_DEPTH by execute() to
     *  prevent the historical execute() ↔ executeChunked() loop from
     *  exhausting the worker heap. Always undefined at the public entry
     *  point; populated by executeChunked when fanning out per-batch. */
    recursionDepth?: number;
}

/**
 * Input passed to the agent for a single review execution. Composed from the
 * cohesive slices above so a consumer can depend on just what it needs.
 */
export interface ReviewAgentInput
    extends
        PrReviewContext,
        ToolingContext,
        ReviewRuleConfig,
        ModelConfig,
        FitConfig,
        RuntimeMeta {
    /** The PR's shared risk result; context, never a replacement for investigation. */
    riskAssessment?: import('@libs/code-review/domain/risk/risk-assessment').RiskAssessmentResult;
    onAgentProgress?: (event: AgentProgressEvent) => void;
    /** Parent (job-level) AbortSignal. Forwarded to runAgentLoop so the
     *  outer router timeout cancels the LLM call instead of leaving it
     *  running ghost in the background. */
    parentSignal?: AbortSignal;
    /** Gated A/B knob (default off): forwarded to AgentLoopInput.outlineFirst.
     *  The pipeline/experiment sets it; everything below threads it down. */
    outlineFirst?: boolean;
    /**
     * Commits that make up this PR (SHA + subject line + author date),
     * oldest→newest. Threaded so commit-hygiene rules ("don't mix mechanical
     * and behavioral changes") are judged against real commit boundaries
     * instead of the aggregated diff (PR #1412), and so the finder/verifier
     * can correlate a `<PreviousReviewDecision>`'s `DecidedAt` against what
     * actually landed since (issue #1313 follow-up: a decision has no
     * anchor to which round/commit produced it, only a timestamp).
     */
    commits?: Array<{ sha: string; message: string; date?: string }>;
    /**
     * Optional per-review steering directive supplied by the user at trigger
     * time (e.g. `@kody review focus on the auth logic`). Free text. When set,
     * it renders as a high-priority `<ReviewFocus>` block at the top of the user
     * prompt so the finder concentrates depth on the named area WITHOUT
     * suppressing concrete issues found elsewhere. (PR #1417.)
     */
    reviewDirective?: string;
}

/**
 * Output from a single agent execution.
 */
export interface ReviewAgentOutput {
    suggestions: Partial<CodeSuggestion>[];
    discardedBySeverity?: Partial<CodeSuggestion>[];
    discardedByVerify?: Partial<CodeSuggestion>[];
    /** Findings whose verify run failed, so nobody judged them. Never
     *  published as checked; stored apart from refutations (#2171). */
    discardedByVerifyError?: Partial<CodeSuggestion>[];
    agentName: string;
    agentCategory?: string;
    agentReplicaIndex?: number;
    agentReplicaTotal?: number;
    turnsUsed: number;
    durationMs: number;
    /** Of `suggestions`, how many heavy mode's lenses produced. The agent's
     *  own count leaves them out. */
    specialistFindings?: number;
    /** Heavy mode lenses that failed (the call threw) and that ran, by label,
     *  for the model this output ran on. Carried as data, not a warning: a
     *  batch with no failed lens must still say which lenses ran, so the
     *  batch runner can tell a lens that failed everywhere from one that
     *  failed on part of the PR. Absent when no lens ran. */
    heavyLenses?: { modelName: string; failed: string[]; ran: string[] };
    /** Fidelity warnings emitted by this agent's loop (small context window
     *  forced compact prompt, dropped callGraph, etc). Empty when no
     *  adaptive strategy fired. */
    warnings?: ReviewWarning[];
    /**
     * The agent stopped because it ran out of budget (per-agent timeout) or
     * steps, NOT because it finished investigating. Its `suggestions` are
     * whatever it happened to have by then — an empty list means "didn't get
     * far enough to tell", not "the code is clean".
     *
     * The distinction has to cross this boundary: without it the orchestrator
     * sees a fulfilled agent with zero findings and the pipeline auto-approves
     * a review that never completed (#1568).
     */
    hitHardLimit?: boolean;
    /** Why the agent loop stopped — 'max-steps' (ran out of steps without
     *  submitting), 'truncated' (the provider cut its turn, so the requested
     *  tools never ran), 'no-result' (a custom agent's run ended without
     *  submitting a result, so its silence says nothing), or 'stop' (ran to
     *  completion). A per-agent timeout is an abort, which fails the agent
     *  instead. Carried alongside hitHardLimit for telemetry and for the
     *  "review was cut short" notice. */
    finishReason?: 'max-steps' | 'truncated' | 'no-result' | 'stop';
    /** Kody Rules only: the judge calls made and how many of them failed.
     *  A retry of the same commit reuses the rules only when none failed. */
    shardsRun?: number;
    shardsErrored?: number;
    /** Kody Rules only: candidates the evidence time budget left unchecked. */
    evidenceSkipped?: number;
}

// ─── Agent-loop contracts (the low-level harness/agent boundary) ─────────────
// Relocated from the legacy llm/agent-loop.ts so the new agent path
// (core-agent-loop.adapter, finder.agent, agent-anomalies) speaks these shapes
// without importing them from the 4.5k-line legacy file. The originals there are
// now commented out.

export interface AgentLoopInput {
    // No built model here — LLM.run resolves it from the slot (in AgentLoopSecrets.
    // byokConfig). The finder reads the slot's model id for the strict-tools
    // decision; nothing downstream needs a pre-built LanguageModel.
    systemPrompt: string;
    userPrompt: string;
    agentName?: string; // e.g. 'kodus-bug-review-agent' — used as Langfuse observation name
    /** Cost-span run name base for THIS review category (e.g. `code-review-bug`).
     *  Threaded onto every leaf model call the review makes (finder + verify +
     *  resample + prose-recovery) so `deriveArea` buckets them all under
     *  `review`. LLM.run records the ONE usage span per call — there is no
     *  separate aggregate recording. Absent → the finder default (`code-review`),
     *  which still buckets to `review`. */
    usageRunName?: string;
    telemetryMetadata?: LangfuseTelemetryMetadata;
    maxSteps?: number;
    onStepFinish?: (event: any) => void;
    changedFiles?: any[];
    prNumber?: number;
    repositoryFullName?: string;
    /** Base branch of the PR (e.g. "main"). Used by git diff tools. */
    baseBranch?: string;
    /** Pre-computed call graph shared by reviewers and verifier. */
    callGraph?: string;
    /** Map of normalized filename to tier ('critical' | 'warm' | 'optional').
     *  When present, the coverage ledger runs in tiered mode: critical
     *  files must be covered; warm/optional count toward the 70% total
     *  floor. When absent, coverage stays flat (legacy 100%-all-files). */
    fileTiers?: Map<string, CoverageTier>;
    /** Review mode: 'fast' skips the synthesis rescue and caps steps, and still verifies; 'balanced' skips verify only for very-high-confidence findings; 'deep' verifies everything. */
    reviewMode?: 'fast' | 'balanced' | 'deep';
    /** Model context window in tokens. Used to trigger context compression when the message history grows too large. */
    contextWindowTokens?: number;
    /** When true, skip recovery/rescue/second-chance passes. Used by rule-checking agents that don't benefit from open-ended exploration. */
    skipHeavyPasses?: boolean;
    /** Heavy mode: the M3 lenses run next to the generalist, and their
     *  findings join its before verify (opt-in per review via CLI `--heavy`
     *  or PR `@kody review --heavy`). */
    heavy?: boolean;
    /** Heavy mode on a chunked review: the batch this run covers, so the
     *  lenses are not told one batch is the whole pull request. */
    lensBatch?: { index: number; total: number };
    /** Called once, with the lens labels, when heavy mode's lenses start. */
    onHeavyLensesStarted?: (labels: string[]) => void;
    /** Gated A/B knob (default off): wrap readFile so a range-less read of a
     *  large file returns a symbol outline + expand hint instead of dumping the
     *  head — fewer model tokens. Off = current behavior. */
    outlineFirst?: boolean;
    /** When true, skip ONLY the synthesis-rescue pass while still running
     *  coverage-recovery and coverage-second-chance. Useful for agents
     *  that benefit from re-investigating uncovered files but don't need
     *  the open-ended "rethink the review" pass — typically rule-checking
     *  agents where rules are explicit and synthesis just re-words the
     *  same findings, leading to dedup churn and duplicate comments. */
    skipSynthesisRescue?: boolean;
    /** Return what the finder reported without the verify pass, for a caller
     *  that judges every finding with a check of its own (Deep Scan).
     *  Off = every finding is verified; no review sets it. */
    skipVerify?: boolean;
    /** Suggestions already posted on THIS PR in a previous review round
     *  (issue #1313). Threaded down to the verifier so it can refute a
     *  finding that contradicts a decision already applied — the finder's
     *  own system/user prompts already have their copy baked into
     *  `systemPrompt`/`userPrompt` above (see `formatPreviousDecisions` in
     *  prompt-builder.ts), so this field exists ONLY for the verifier hop. */
    previousDecisions?: PrDecisionRecord[];
    /** The coding-agent instructions collected for this review. The verifier
     *  judges `repo_instruction` findings against their text; when
     *  `listsRepoInstructions` is set, the finder reads them through
     *  readRepoInstruction. */
    repoInstructions?: RepoInstructionsContext;
    /** True when `systemPrompt` lists `repoInstructions` (the agent may
     *  report `repo_instruction`); registers readRepoInstruction. */
    listsRepoInstructions?: boolean;
    /** The labels the agent may report, as its prompt states them; the
     *  finder's output schema offers only these. */
    allowedLabels?: readonly ReviewFindingLabel[];
    /** Custom agents only: the team guides linked to this agent (may be
     *  empty). Set → findings may carry kind/source, and convention findings
     *  take the quote check (target branch, via the sandbox) and the
     *  convention verifier instead of HV2. Unset for every other agent. */
    conventionGuides?: string[];
    /** Custom agents only: the spec patterns linked to this agent (#2921).
     *  Set and non-empty → readFile's outputs are recorded, and a spec the
     *  agent read that belongs to this pull request is quotable. */
    conventionSpecs?: string[];
    /** Custom agents with specs only: the pull request a spec must belong
     *  to, its files (every round, ignored ones included) and its title and
     *  description. */
    specPullRequest?: { files: string[]; text: string };
    /** Custom agents only: the knowledge reader, which also reads the
     *  guides of other repositories (`owner/repo:path`) for the quote check,
     *  and the reviewed repository's guides when there is no sandbox. */
    conventionGuideReader?: BaseBranchReader;
    /** Custom agents only: the team's instructions, the text a rule cited
     *  from `TeamInstructions` is quote-checked against. */
    teamInstructions?: string;
    /** Custom agents kept to their lane only: the focus (name, instructions,
     *  linked guides) the verifier checks each finding against. A finding
     *  outside it is dropped by the verification it already takes, and the
     *  synthesis rescue asks only for missed findings within it. Unset for
     *  every other agent and for a custom agent that also reports general
     *  bugs. */
    laneFocus?: string;
    /** Custom agents only: the names of its team system (read-only MCP)
     *  tools. Set → the recall pass also asks whether a system it consulted
     *  states a requirement the change breaks. Unset for every other agent. */
    teamSystemTools?: string[];
    /** Reasoning effort level from BYOK config. Mapped to provider-specific
     *  providerOptions (anthropic.thinking, google.thinkingConfig, etc). */
    reasoningEffort?: ReasoningEffort;
    /** Raw JSON override for reasoning config — takes precedence over effort preset. */
    reasoningConfigOverride?: string;
    /** BYOK provider type — needed to map reasoning effort to the correct
     *  provider-specific format in providerOptions. */
    byokProvider?: BYOKProvider | string;
    /** Model id for this attempt, as `provider:model`. The provider alone is
     *  not enough to shape the reasoning payload: Anthropic changed its
     *  thinking API twice, and each generation rejects the others' shape. */
    modelName?: string;
    /** Which BYOK role this attempt is running as. Selects the concurrency
     *  limiter bucket in the model wrapper ('main' vs 'fallback'). Defaults to
     *  'main' when omitted. */
    byokRole?: 'main' | 'fallback';
    /** Pin OpenRouter requests to specific upstream providers (in order).
     *  Ignored when byokProvider !== 'openrouter'. */
    openrouterProviderOrder?: string[];
    /** Allow OpenRouter to fall back to other upstreams when the preferred
     *  order is unavailable. Defaults to OpenRouter's default (true) when
     *  undefined; set to false to hard-fail if the pinned providers aren't
     *  available. */
    openrouterAllowFallbacks?: boolean;
    /** Parent (job-level) AbortSignal. When it aborts, the local
     *  AGENT_TIMEOUT_MS controller is aborted too, propagating cancellation
     *  to the underlying generateText call (which respects abortSignal). */
    parentSignal?: AbortSignal;
}

/**
 * Secrets and service references that must NEVER be serialized into
 * tracing spans or LLM payloads. Extracted from the old AgentLoopInput
 * to prevent accidental leaks (NestJS ConfigService carries all env vars).
 */
export interface AgentLoopSecrets {
    /**
     * Remote commands for the E2B sandbox. When undefined, the agent runs
     * in self-contained mode (no tools, single-shot analysis on the diffs
     * inlined in the user prompt). Used by the CLI trial flow where there
     * is no sandbox available.
     */
    remoteCommands: RemoteCommands | undefined;
    byokConfig?: NormalizedModel;
    /** Slot the verify pass runs on when it differs from `byokConfig` (a
     *  custom agent's check model, #2172). Unset: verify uses `byokConfig`. */
    verifyByokConfig?: NormalizedModel;
    gitHubToken?: string;
    /** Cross-repo linked-repo access for agent tools (#1576). */
    linkedRepoAccess?: LinkedRepoAccess;
    /** Repositories the agent's skills and docs come from (`owner/repo`):
     *  readReference may read them besides the reviewed and linked ones. */
    referenceRepositories?: string[];
    /**
     * External documentation search adapter (Exa-backed). When provided,
     * registers the `searchDocs` tool on the agent so it can verify
     * framework/library behavior against official docs. Required for the
     * verifier to validate findings about third-party APIs.
     */
    documentationSearchService?: DocumentationSearchAdapter;
    /** Options forwarded to the documentation search adapter on each call. */
    documentationSearchOptions?: Record<string, unknown>;
    /**
     * Queue timeout passed to runWithBYOKLimiter for all LLM calls in this loop.
     * When undefined, falls back to DEFAULT_LIMITER_QUEUE_TIMEOUT_MS (0 = infinite).
     * Conversation callers set this to 60_000 to fail fast if review holds the slot.
     * MAINT-02: This is a generic field — not conversation-specific; review callers
     * can also set it if they need bounded queue behavior.
     */
    byokQueueTimeoutMs?: number;
    /**
     * Optional sink for BYOK LLM failures. Called once per failed
     * `generateText` call inside the loop; safe to omit. Used to drive
     * the `byok.llm_errors_threshold` notification — caller wires it to
     * `ByokErrorCounter.record`.
     */
    byokErrorReporter?: (input: {
        organizationId?: string;
        provider: string;
        errorMessage: string;
    }) => void;
    /**
     * Extra finder tools for this run (a custom agent's astGrep and read-only
     * MCP tools, from `buildCustomAgentTools`). Appended to the repository
     * tools; the caller owns their lifecycle (closes MCP connections).
     */
    extraTools?: readonly AgentTool[];
}

export interface AgentLoopOutput {
    findings: FindingsOutput;
    text: string;
    steps: number;
    toolCalls: Array<{
        tool: string;
        toolName?: string;
        args: Record<string, unknown>;
        result?: string;
    }>;
    /** The harness RunStatus of the finder run. Typed, not `string`: the
     *  provider used to compare it against values the harness never emits, so
     *  an unfinished run read as finished (#2171). */
    finishReason: RunStatus;
    /** Set when the finder ended without submitting a result: it ran out of
     *  steps (`budget-exhausted`), or the provider cut its turn so the
     *  requested tools never ran (`truncated`). Absent for a run that finished,
     *  including one that answered in prose. */
    incompleteReason?: 'budget-exhausted' | 'truncated';
    /** Whether the finder published a whole submitResult. A run that answered
     *  in prose has none; prose recovery owns it for the generalist, while a
     *  custom agent reads it as stopped early. */
    submittedResult?: boolean;
    /** Present only when finishReason === 'error': the underlying provider/model
     *  error surfaced by the harness. Used to classify the failure and surface a
     *  friendly reason in the end-review comment. */
    errorMessage?: string;
    errorName?: string;
    /** Upstream HTTP status and raw response body, when the provider supplied
     *  them. The AI SDK leaves `errorMessage` as a terse status phrase ("Not
     *  Found") and stashes the actionable detail here, so classification needs
     *  both to avoid falling through to "Unexpected error" (#1568). */
    errorStatus?: number;
    errorResponseBody?: string;
    /** Whether findings came from direct JSON parse or fallback generateObject */
    source: 'json-parse' | 'generate-object' | 'empty';
    usage: {
        /** Total input tokens sent to the model (includes cached). */
        inputTokens: number;
        /** Portion of input tokens served from provider cache (Gemini/OpenAI/
         *  Moonshot/DeepSeek implicit cache, Anthropic ephemeral reads). */
        cacheReadTokens: number;
        /** Portion of input tokens written to cache on this request (pays
         *  Anthropic's write premium; 0 for implicit-cache providers). */
        cacheWriteTokens: number;
        outputTokens: number;
        reasoningTokens: number;
        totalTokens: number;
    };
    /** Suggestions discarded by severity filter (before verify). */
    discardedBySeverity?: FindingsOutput['suggestions'];
    /** Suggestions discarded by the verifier. */
    droppedByVerify?: FindingsOutput['suggestions'];
    /** Suggestions whose verify run failed — not refuted, not confirmed. */
    unverifiedByVerify?: FindingsOutput['suggestions'];
    /** Convention findings whose quoted rule is not in the cited guide on the
     *  target branch (`quote-not-found`) — dropped before verify. */
    droppedByQuoteCheck?: FindingsOutput['suggestions'];
    /** Token usage for the verification sub-step only (included in total usage). */
    verificationUsage?: {
        inputTokens: number;
        cacheReadTokens: number;
        cacheWriteTokens: number;
        outputTokens: number;
        reasoningTokens: number;
    };
    coverage: CoverageSummary;
    verification?: VerificationTraceSummary | null;
    anomalies: AgentAnomalySummary;
    /** How each heavy-mode lens ended. Absent when no lens ran. */
    heavyLensOutcomes?: HeavyLensOutcome[];
    /** New findings each finder pass contributed (base, synthesis-rescue).
     *  Attribution the merged total hides: a pass costing a full run and
     *  adding nothing looks identical otherwise. */
    recallPasses?: Array<{
        label: string;
        added: number;
        steps: number;
        toolCalls: number;
        fullFileReads: number;
    }>;
    /** Fidelity warnings emitted during the loop (small context window
     *  forced compact prompt, dropped callGraph, etc). Always present;
     *  empty array when no adaptive strategy fired. */
    warnings: ReviewWarning[];
    /** Low-level harness trace. Intended for eval/debug artifacts; product
     *  callers should keep using the domain fields above. */
    debugTrace?: Array<{
        at: number;
        source: string;
        kind: string;
        detail?: Readonly<Record<string, unknown>>;
    }>;
}

export interface ToolEvidenceSummary {
    strongFiles: string[];
    weakFiles: string[];
}

export interface VerificationDecisionTrace {
    index: number;
    relevantFile: string;
    action: 'keep' | 'drop' | 'refine';
    /** How the verifier's verdict was read: `tool` = it called submitVerdict,
     *  `text` = it answered in prose and the deterministic parser recovered the
     *  verdict, `default-keep` = nothing parseable, fail-open (issue #1937). */
    parseMode: VerdictParseMode;
    rationale: string;
    confidence?: 'high' | 'medium' | 'low';
    verifierEvidence: ToolEvidenceSummary;
    rawTextPreview?: string;
    /** Only on `drop`: what the finding said, so a dropped finding can be
     *  judged afterwards. The kept ones travel on as findings; a dropped one
     *  otherwise leaves only its file behind, and whether the verifier threw
     *  away real defects cannot be measured. */
    droppedFinding?: {
        oneSentenceSummary?: string;
        suggestionContent?: string;
        relevantLinesStart?: number;
        relevantLinesEnd?: number;
        label?: string;
        severity?: string;
        producedBy?: string;
    };
}

export interface VerificationTraceSummary {
    beforeCount: number;
    afterCount: number;
    droppedByVerifier: number;
    /** Findings whose verify run failed (not judged, not published). */
    unverified?: number;
    /** Convention findings dropped by the quote check, before verify. */
    droppedByQuoteCheck?: number;
    /** @deprecated Always 0 — evidence gate now forces verification instead of dropping. Kept for backwards compatibility. */
    droppedByEvidenceFilter: number;
    sentToEvidenceGate?: number;
    /** Wall-clock of the verify sub-step, in ms. */
    verifyMs?: number;
    decisions: VerificationDecisionTrace[];
}

export interface AgentAnomalySummary {
    stepsLe2: boolean;
    zeroToolCalls: boolean;
    zeroStrongEvidenceFiles: boolean;
    zeroCoverage: boolean;
    lowCoverage: boolean;
    lowStrongEvidenceFiles: boolean;
}
