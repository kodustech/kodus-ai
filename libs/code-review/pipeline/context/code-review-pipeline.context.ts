import type { ReviewCommandAccess } from '@libs/platform/application/services/commenter-access';
import type {
    RequestedReviewMode,
    ReviewRoutingReason,
} from '@libs/code-review/domain/review-mode';
import type { RiskAssessmentResult } from '@libs/code-review/domain/risk/risk-assessment';
import type { UltraReviewState } from '@libs/code-review/domain/ultra-review-state';
import { readAttemptedSlot } from '@libs/llm/model-failover';
import type {
    ContextEvidence,
    ContextLayer,
    ContextPack,
} from '@libs/ai-engine/infrastructure/adapters/services/context/context-pack';
import { IExternalPromptContext } from '@libs/ai-engine/domain/prompt/interfaces/promptExternalReference.interface';
import { ContextAugmentationsMap } from '@libs/ai-engine/infrastructure/adapters/services/context/interfaces/code-review-context-pack.interface';
import { IAutomationExecution } from '@libs/automation/domain/automationExecution/interfaces/automation-execution.interface';
import {
    CreateSandboxParams,
    SandboxInstance,
} from '@libs/sandbox/domain/contracts/sandbox.provider';
import { CheckEvidence } from '@libs/platform/domain/platformIntegrations/types/codeManagement/checkEvidence.type';
import { ManagedTool } from '@libs/code-review/infrastructure/adapters/services/ci-evidence/recognize-ci-analyzers';
import { AnalyzerFinding } from '@libs/code-review/infrastructure/analyzers/analyzer-finding.type';
import { RouteDecision } from '@libs/code-review/infrastructure/analyzers/tool.contract';
import { IPullRequestMessages } from '@libs/code-review/domain/pullRequestMessages/interfaces/pullRequestMessages.interface';
import { CollectCrossFileContextsResult } from '@libs/code-review/infrastructure/adapters/services/collectCrossFileContexts.service';
import type { TraceContextDecision } from '@libs/cli-review/domain/types/trace-context.types';
import type { PrDecisionRecord } from '@libs/code-review/domain/contracts/pr-decision-store.contract';
import { LlmErrorCategory } from '@libs/llm/error-classifier';
import { resolveEnvProvider } from '@libs/llm/managed-slot';
import { isPlatformFundedProvider } from '@libs/llm/platform-funded-provider';
import { environment } from '@libs/ee/configs/environment';
import type { ReviewWarning } from '@libs/code-review/infrastructure/agents/engine/review-warnings';
import type { CustomAgentCliProvisioning } from '@libs/code-review/infrastructure/agents/custom-agent-cli/custom-agent-cli.provisioner';
import type { LinkedRepositoriesReviewMetadata } from '@libs/ee/linked-repositories';
import type { RepoLookupCause } from '@libs/code-review/infrastructure/agents/collaborators/repo-lookup';
import { PlatformType } from '@libs/core/domain/enums';
import type {
    ApprovalDecision,
    ApprovalRiskAssessment,
} from '@libs/code-review/domain/approval/approval-decision';
import {
    AnalysisContext,
    AutomaticReviewStatus,
    CodeReviewConfig,
    CodeSuggestion,
    CommentResult,
    FileChange,
    Repository,
} from '@libs/core/infrastructure/config/types/general/codeReview.type';
import { Commit } from '@libs/core/infrastructure/config/types/general/commit.type';
import { OrganizationAndTeamData } from '@libs/core/infrastructure/config/types/general/organizationAndTeamData';
import { PipelineContext } from '@libs/core/infrastructure/pipeline/interfaces/pipeline-context.interface';
import { ISuggestionByPR } from '@libs/platformData/domain/pullRequests/interfaces/pullRequests.interface';

export type PullRequestType = {
    number: number;
    title: string;
    base: {
        repo: {
            fullName: string;
        };
        ref: string;
        /** The target branch's commit, when the host's pull request has it. */
        sha?: string;
    };
    head?: {
        sha: string;
        ref: string;
    };
    repository: Repository;
    isDraft: boolean;
    tags?: string[];
    labelsUnavailable?: boolean;
    stats: {
        total_additions: number;
        total_deletions: number;
        total_files: number;
        total_lines_changed: number;
    };
    [key: string]: any;
};

export interface CodeReviewPipelineContext extends PipelineContext {
    organizationAndTeamData: OrganizationAndTeamData;
    repository: Repository;
    branch: string;
    pullRequest: PullRequestType;
    teamAutomationId: string;
    origin: string;
    action: string;
    platformType: PlatformType;
    triggerCommentId?: number | string;
    userGitId?: string;
    /**
     * Free-text steering directive from a review command
     * (`@kody review focus on the auth logic`). Threaded into the finder prompt
     * as a high-priority focus block. Empty/undefined = a normal review.
     */
    reviewDirective?: string;

    /** The mode the review command asked for (`@kody review --heavy` /
     *  `--balanced` / `--ultra`), over the review mode set in settings. */
    requestedReviewMode?: RequestedReviewMode;
    /** Whether the author of a `--heavy` / `--ultra` command can write to
     *  the repository; set by the webhook handler for those two only. */
    requestedReviewModeAccess?: ReviewCommandAccess;
    reviewRoutingReason?: ReviewRoutingReason;

    /**
     * Whether this review runs heavy: the requested mode, else the review mode
     * in settings (ValidateConfigStage). The M3 lenses run next to the
     * generalist on the `codeReviewHeavy` model, at the cost of up to nine
     * short lens runs.
     */
    heavy?: boolean;

    /**
     * The Ultra review this run is (libs/ee/ultra-review): set by
     * ValidateConfigStage when the review runs Ultra, then filled with each
     * model's outcome and the merge by AgentReviewStage. Read by the final
     * comment (the degraded notice) and the execution record.
     */
    ultra?: UltraReviewState;

    /** The execution whose Kody Rules findings this retry reused instead of
     *  running the rules again (#2412); the final comment says so. */
    kodyRulesReusedFrom?: string;

    /** Whether each comment stage stored its findings; a Kody Rules retry
     *  reuses only an execution that stored both (#2412). */
    prLevelSuggestionsSaved?: boolean;
    fileSuggestionsSaved?: boolean;

    codeReviewConfig?: CodeReviewConfig;
    automaticReviewStatus?: AutomaticReviewStatus;

    /** Commits NOVOS do PR (após lastAnalyzedCommit) - usados para validação de merge-only */
    prCommits?: Commit[];

    /** TODOS os commits do PR - usados para salvar no banco (aggregateAndSaveDataStructure) */
    prAllCommits?: Commit[];

    /** Arquivos preliminares SEM conteúdo - buscados no ResolveConfigStage para determinar config */
    preliminaryFiles?: FileChange[];

    /** Arquivos filtrados COM conteúdo - após aplicar ignorePaths no FetchChangedFilesStage */
    changedFiles?: FileChange[];
    /** Path inventory of the PR for rules that also examine prior rounds. */
    prFilePaths?: string[];
    /** Every file of the PR, every round and ignored ones included, when a
     *  custom agent links a spec (#2921): a spec counts only for its PR. */
    specPullRequestFiles?: string[];

    /** List of files ignored by configuration patterns */
    ignoredFiles?: string[];

    /**
     * The same ignored files, with their diffs.
     *
     * `ignorePaths` answers "do not comment on this file", which is not the
     * same question as "do not check this file at all". Lockfiles are ignored
     * by default and are also the only place a dependency advisory can be
     * found, so the deterministic analyzers read this alongside `changedFiles`
     * and let each tool's own `selectFiles` decide what it wants.
     */
    ignoredFileChanges?: FileChange[];

    lastExecution?: {
        commentId?: any;
        noteId?: any;
        threadId?: any;
        lastAnalyzedCommit?: any;
        /** Base branch the last review read the PR against. */
        reviewedBaseBranch?: string;
        /** Base commit the last review read the PR against (#2872). */
        reviewedBaseSha?: string;
        riskAssessment?: RiskAssessmentResult;
        approvalPolicyEligibility?: import('../services/approval-policies.service').ApprovalEligibilityCache;
    };
    /** The status note of the latest finished run, partial or failed ones
     *  included, which the next run edits (#1721). `lastExecution` is the
     *  latest SUCCESS only, since it also decides what is reviewed again. */
    previousStatusNote?: {
        commentId?: any;
        noteId?: any;
        threadId?: any;
    };
    pipelineMetadata?: {
        // Inherited from PipelineContext.pipelineMetadata — re-declared here
        // because TS treats the child shape as a full override of the parent,
        // not an intersection, and the PipelineExecutor populates these at
        // runtime (see pipeline-executor.service.ts).
        pipelineId?: string;
        pipelineName?: string;
        parentPipelineId?: string;
        rootPipelineId?: string;
        /** The execution this run writes to: its uuid, plus the data the
         *  trigger carried over from the previous successful run (a plain
         *  object, not an AutomationExecutionEntity). */
        lastExecution?: Partial<IAutomationExecution> & { uuid: string };
        notificationHandled?: boolean;
        showStatusFeedback?: boolean;
        forceFullRerun?: boolean;
        /** Org subscription status (e.g. 'trial', 'active'), captured by
         *  ValidatePrerequisitesStage from the license validation so later
         *  stages can pick a trial-specific model. */
        subscriptionStatus?: string;
        [key: string]: any;
    };

    initialCommentData?: {
        commentId: number;
        noteId: number;
        threadId?: number;
    };

    pullRequestMessagesConfig?: IPullRequestMessages;

    preparedFileContexts: AnalysisContext<PullRequestType>[];

    fileAnalysisResults?: Array<{
        validSuggestionsToAnalyze: Partial<CodeSuggestion>[];
        discardedSuggestionsBySafeGuard: Partial<CodeSuggestion>[];
        file: FileChange;
    }>;

    prAnalysisResults?: {
        validSuggestionsByPR?: ISuggestionByPR[];
        validCrossFileSuggestions?: CodeSuggestion[];
    };

    validSuggestions: Partial<CodeSuggestion>[];
    discardedSuggestions: Partial<CodeSuggestion>[];
    lastAnalyzedCommit?: any;

    /**
     * Set by ValidateNewCommitsStage when lastAnalyzedCommit is no longer
     * reachable from the PR branch (rebase / force-push rewrote history).
     * Forwarded by CodeReviewHandlerService and persisted to
     * dataExecution.orphanedBaseCommit for observability. Absent on normal
     * runs.
     */
    orphanedBaseCommit?: {
        previousSha: string;
        currentHeadSha?: string;
        totalCommits: number;
        /** What the rebase left to review (#2037), or why it fell back to a full review. */
        interdiff?:
            | {
                  filesToReview: number;
                  unchangedFiles: number;
                  partialFiles: number;
                  uncomparedFiles: number;
                  /** Files that lost a reviewed change: reviewed whole when
                   *  still in the PR (#2872). */
                  revertedFiles: number;
                  hunksKept: number;
                  hunksDropped: number;
                  /** What the earlier diff was read against (#2872). */
                  previousDiffBase: 'reviewed_sha' | 'base_branch';
              }
            | { fallback: string };
    };

    /**
     * After a rebase, the PR files with only the hunks that changed since the
     * last review (#2037). ResolveConfigStage reviews these instead of the
     * whole PR diff.
     */
    rebaseInterdiffFiles?: FileChange[];

    validSuggestionsByPR?: ISuggestionByPR[];
    /**
     * Findings of `single-comment` custom agents, delivered inside one
     * PR-level comment each (`singleCommentId`). CreateFileCommentsStage
     * stores them with the file suggestions, without posting them, so the
     * implementation check judges each one (#2964).
     */
    singleCommentFindings?: Partial<CodeSuggestion>[];
    validCrossFileSuggestions?: CodeSuggestion[];

    /** Business logic validation results — merged into PR-level comments by CreatePrLevelCommentsStage. */
    businessLogicResults?: ISuggestionByPR[];

    /**
     * Per-stage outcome reported by BusinessLogicValidationStage (agent engine)
     * for UI/observer display. Distinct from the pipeline-wide statusInfo —
     * setting statusInfo.status = SKIPPED would abort the whole pipeline,
     * which is NOT what we want when only this validation is skipped.
     */
    businessLogicOutcome?: {
        /** `pending`: started beside the review, not ended yet (#2747). */
        kind: 'pending' | 'success' | 'gap_found' | 'skipped' | 'error';
        message: string;
        reason?: string;
    };

    /**
     * The validation BusinessLogicValidationStage started beside the review;
     * AwaitBusinessLogicValidationStage settles it (#2747).
     */
    businessLogicPendingId?: string;

    /**
     * Set by BusinessLogicValidationStage when a business-logic message was
     * actually delivered to the PR author. Persisted to
     * dataExecution.businessLogicValidatedAt and carried across executions, so
     * the automatic validation runs once per PR instead of once per push.
     */
    businessLogicValidatedAt?: string;

    /**
     * Set by ValidatePrerequisitesStage when the "author has no Kodus
     * license" notice was posted on the PR. Persisted to
     * dataExecution.licenseNoticePostedAt so later pushes on the same PR skip
     * the notice.
     */
    licenseNoticePostedAt?: string;

    /**
     * `@kody -v <agent-slug>`: run only that custom agent on this review
     * (#2172). Unset on every other review.
     */
    onlyCustomAgent?: string;

    /**
     * SHA-256 hash of the PR body at the time of the last successful business
     * logic validation. Written by ProcessFilesPrLevelReviewStage (legacy EE
     * path); superseded by businessLogicValidatedAt on the agent pipeline,
     * which does not key the gate on a body Kody's own summary may rewrite.
     */
    businessLogicPrBodyHash?: string;

    lineComments?: CommentResult[];

    /** Approval policy result for this reviewed head; reused by the finish stage. */
    mainReviewCompleted?: boolean;
    noPendingReviewFindings?: boolean;
    unchangedReviewedHead?: boolean;
    /** A rebase that changed nothing since a clean review: that review's readiness, at the rebased head (#2896). */
    rebasedHumanReview?: { headSha: string; baseSha: string; reason: string };
    unresolvedHumanReview?: { commentIds: string[]; metadataKey: string };
    approvalDecision?: ApprovalDecision;
    /** This run's own approval landed on the host, on this snapshot: the
     *  approval check gives it back if the host takes it away on a push that
     *  leaves this code as it is (#3101). */
    kodyApproved?: { headSha: string; baseSha: string };
    approvalPolicyEligibility?: import('../services/approval-policies.service').ApprovalEligibilityCache;
    approvalReviewSummary?: {
        lineFindings: number;
        /** One entry per line finding. Null marks publication without a verifiable ID. */
        lineCommentIds?: Array<string | null>;
        prFindings: number;
        complete: boolean;
    };
    approvalRisk?: ApprovalRiskAssessment;
    /** Shared pre-review result, including disabled and unavailable states. */
    riskAssessment?: RiskAssessmentResult;
    /** Intentional automatic skips, including reviews stopped before dispatch. */
    /** Custom agents a run condition kept from starting: confirmed risk
     *  (`risk-not-found`, …) or pull-request conditions (`condition N: …`). */
    customAgentRiskSkips?: Array<{ id: string; reason: string }>;
    /** Complete base-to-head diff; never filtered for incremental review or ignorePaths. */
    fullPrFiles?: FileChange[];
    /** A partial diff could not establish which risk configuration applies. */
    riskConfigurationUnavailable?: boolean;

    // Resultados dos comentários de nível de PR
    prLevelCommentResults?: Array<CommentResult>;

    // Metadados dos arquivos processados (reviewMode, codeReviewModelUsed, etc.)
    fileMetadata?: Map<string, any>;

    /** Bloco com conteúdos de arquivos externos referenciados pelos prompts. */
    externalPromptContext?: IExternalPromptContext;
    /** Decisions recorded by Kodus Trace, scoped to the changed files. */
    traceDecisions?: TraceContextDecision[];
    /** Suggestions already posted on THIS PR in a previous review round —
     *  the most recent across the whole PR, not only the changed files
     *  (issue #1313, #2020). */
    previousDecisions?: PrDecisionRecord[];
    /** Camadas já formatadas para incluir no ContextPack (ex.: arquivos, instruções). */
    externalPromptLayers?: ContextLayer[];

    /** ContextPack compartilhado entre os stages (instruções + camadas externas). */
    sharedContextPack?: ContextPack;
    /** Augmentations geradas dinamicamente durante o pipeline, mapeadas por nome de arquivo. */
    augmentationsByFile?: Record<string, ContextAugmentationsMap>;

    fileContextMap?: Record<string, FileContextAgentResult>;

    crossFileContexts?: CollectCrossFileContextsResult;

    discoveredPackages?: RepositoryPackageReference[];
    documentationQueryPlanByFile?: Record<string, DocumentationQueryPlanByFile>;
    documentationByFile?: Record<string, DocumentationItem[]>;

    /** Graph JSON (nodes + edges) from kodus-graph parse, used by GraphContentFormatter for Tier 1 formatting */
    callGraphJson?: { nodes: any[]; edges: any[] };

    /**
     * CI results the customer's own pipeline reported for the head commit.
     * Absent when the host cannot report them, or when there were none.
     */
    ciEvidence?: CheckEvidence[];

    /**
     * Managed tools whose analysis the customer's CI already covers, so we
     * do not publish the same finding twice or pay to rediscover it.
     */
    ciCoveredTools?: ManagedTool[];

    /** In-diff findings from the deterministic tools that ran. */
    analyzerFindings?: AnalyzerFinding[];

    /**
     * What the router decided for every registered tool, including the ones
     * it skipped and why. Absent findings alone cannot distinguish "found
     * nothing" from "never ran"; this is what tells them apart.
     */
    analyzerRouting?: RouteDecision[];

    /** Tools that were selected but failed. Never read as "clean". */
    analyzerFailures?: string[];

    /** Sandbox handle kept alive for safeguard agent verification */
    sandboxHandle?: SandboxInstance;

    /**
     * The sandbox lease was superseded (PR closed or force-pushed) while it was
     * being acquired. The review runs without a sandbox, but it is moot, so it
     * is not reported as a review that lost its checkout.
     */
    sandboxSuperseded?: boolean;

    /**
     * Why the review has no sandbox when it is a capacity matter (the wait for
     * one outlasted SANDBOX_QUEUE_MAX_WAIT_MS). Shown in the SANDBOX_UNAVAILABLE
     * warning so the admin sees "waited N min for capacity", not a mystery.
     */
    sandboxUnavailableReason?: string;
    /**
     * Why the review has no sandbox, in words for the team, when the reason
     * is theirs to act on: today only a Git host that refused Kodus's shared
     * network for a team without the fixed outbound IP. The "sandbox
     * unavailable" warning carries it instead of the generic text.
     */
    sandboxUnavailableDetail?: string;
    /**
     * The category of why the review has no sandbox, when it is one the team
     * acts on: the Git host refused Kodus's network, or refused the
     * integration's credentials. Kody Rules that needed the repository name it
     * when they say why they were not judged (#2947). Absent means "no sandbox"
     * with no cause of the team's.
     */
    sandboxUnavailableCause?: RepoLookupCause;

    /**
     * Team CLIs installed and fenced in the E2B sandbox for the custom agents
     * that will run (#2172), keyed by agent id, plus the CLI_INSTALL_FAILED
     * warnings for the ones that could not be. Absent on the local sandbox,
     * where team CLIs never run.
     */
    customAgentClis?: CustomAgentCliProvisioning;

    /** Parameters used to create the sandbox — kept for renewal if it expires */
    getFreshCloneParams?: () => Promise<CreateSandboxParams>;

    correlationId?: string;

    /** Dedup telemetry captured by AgentReviewStage and exported by benchmark tooling. */
    dedupTrace?: DedupTraceSummary;

    /** When the review job's pipeline started (ms): budgets count from it. */
    pipelineStartedAt?: number;

    /** Parent (job-level) AbortSignal. Forwarded from runCodeReview use-case
     *  via the strategy payload, then plumbed into AgentReviewStage so the
     *  agent-loop's local AbortController is aborted when the router-level
     *  job timeout fires (instead of leaving an LLM call running ghost). */
    parentSignal?: AbortSignal;

    /**
     * Snapshot of the most important failure surfaced by AgentReviewStage —
     * carried in-memory through the rest of the pipeline so the end-review
     * comment stage can render a precise message without re-walking errors[].
     * The actual outcome (SUCCESS / PARTIAL_ERROR / ERROR) lives in
     * `errors[].severity` and ultimately on `automation_execution.status`;
     * this only exists to interpolate the user-facing reason.
     */
    lastReviewError?: {
        category: LlmErrorCategory;
        provider?: string;
        friendlyMessage: string;
        agentName?: string;
        occurredAt: Date;
        /** Status the provider answered with, when it answered at all. */
        httpStatus?: number;
        /** The provider's own sentence, redacted and capped by the classifier. */
        providerMessage?: string;
        /** Model id the review actually ran on — the resolved slot's, not the
         *  configured default, so a routed override is reported as what ran. */
        model?: string;
    };

    /**
     * Fidelity warnings emitted when the pipeline had to drop quality to
     * fit a small model context window. Populated by AgentReviewStage
     * from the orchestrator's deduped list. Surfaced to the user as a
     * collapsible section in the end-review PR comment (rendered by
     * commentManager) and captured in telemetry. Absent / empty when the
     * review ran at full fidelity.
     */
    reviewWarnings?: ReviewWarning[];

    /**
     * Cross-repo context (#1576): which linked repositories were consulted
     * (and their clone/ref status). Populated by AgentReviewStage after the
     * agent run. Used for end-review transparency + telemetry. Absent when
     * the feature is off.
     */
    linkedRepositoriesMetadata?: LinkedRepositoriesReviewMetadata;
}

export interface DedupTraceSuggestionSummary {
    relevantFile?: string;
    relevantLinesStart?: number;
    relevantLinesEnd?: number;
    label?: string;
    severity?: string;
    level?: string;
    oneSentenceSummary?: string;
}

export interface DedupTraceGroupSummary {
    keep: DedupTraceSuggestionSummary;
    duplicates: DedupTraceSuggestionSummary[];
}

export interface DedupTraceSummary {
    status: 'skipped' | 'success' | 'empty-keep-all' | 'failed-keep-all';
    totalClassifiedCount: number;
    kodyRulesSkippedCount: number;
    nonKodyInputCount: number;
    nonKodyOutputCount: number;
    finalOutputCount: number;
    uniqueCount: number;
    groupsCount: number;
    removedCount: number;
    errorMessage?: string;
    /** The follow-up for left-out suggestions failed; the stage kept them as they were. */
    followupError?: string;
    groups?: DedupTraceGroupSummary[];
    unique?: DedupTraceSuggestionSummary[];
}

export interface FileContextAgentResult {
    sandboxEvidences?: ContextEvidence[];
    resolvedPromptOverrides?: CodeReviewConfig['v2PromptOverrides'];
}

export interface RepositoryPackageReference {
    name: string;
    version?: string;
    ecosystem: 'npm' | 'pip' | 'maven' | 'gradle' | 'go' | 'cargo' | 'ruby';
    sourceFile: string;
}

export interface DocumentationQueryPlanByFile {
    queryTasks: DocumentationQueryTask[];
}

export interface DocumentationQueryTask {
    packageName: string;
    query: string;
}

export interface DocumentationItem {
    query: string;
    title: string;
    url: string;
    snippet: string;
    source: 'exa-search';
}

/**
 * The model the review ACTUALLY ran on.
 *
 * Read from the resolved slot rather than the configured default, so a routed
 * or per-task override is reported as what ran instead of what was configured.
 * Both failure paths that record `lastReviewError` already read `provider` off
 * this same slot; taking the model from anywhere else would let a report name a
 * provider and a model that never met.
 */
export const resolvedModel = (
    context: Pick<CodeReviewPipelineContext, 'codeReviewConfig'>,
    err?: unknown,
): string | undefined => {
    // The cascade is primary → fallback, so an error that survived both belongs
    // to the fallback. Reporting the resolved slot there names a model that did
    // not produce this failure — worse than saying nothing, because it reads as
    // fact. `runWithModelFailover` stamps the attempt it actually ran.
    const attempted = readAttemptedSlot(err)?.model;
    if (typeof attempted === 'string' && attempted.length > 0) return attempted;

    const model = context.codeReviewConfig?.resolvedModelSlot?.model;
    return typeof model === 'string' && model.length > 0 ? model : undefined;
};

/**
 * The provider that answered the failing attempt.
 *
 * Kept beside {@link resolvedModel} so the two are always read from the SAME
 * attempt: a fallback model reported next to the primary's provider is a pair
 * that never existed, which is the failure mode this helper prevents rather than
 * a detail it improves.
 */
export const resolvedProvider = (
    context: Pick<CodeReviewPipelineContext, 'codeReviewConfig'>,
    err?: unknown,
): string | undefined => {
    const attempted = readAttemptedSlot(err)?.provider;
    if (typeof attempted === 'string' && attempted.length > 0) return attempted;

    const provider = context.codeReviewConfig?.resolvedModelSlot?.provider;
    return typeof provider === 'string' && provider.length > 0
        ? provider
        : undefined;
};

/**
 * Whether an exhausted API quota is the org's to fix. True when the key that
 * failed is the org's own: a BYOK slot (only those carry a `credentialId`), or
 * on a self-hosted install the env-configured key (the installer owns it).
 * False for the Kodus-managed default (cloud without BYOK, or self-hosted with
 * no usable env key, which falls through to Kodus's funded default) and for a
 * `kodus` credential, which is routed like a BYOK slot but calls Kodus's own
 * upstream key, so running out there is ours.
 *
 * `err` is the failed call's error: after a cascade the provider that failed
 * is the stamped attempt, not the slot resolved before the run.
 */
export const usesOrgOwnedKey = (
    context: Pick<CodeReviewPipelineContext, 'codeReviewConfig'>,
    err?: unknown,
): boolean => {
    if (isPlatformFundedProvider(resolvedProvider(context, err))) {
        return false;
    }

    if (context.codeReviewConfig?.resolvedModelSlot?.credentialId) {
        return true;
    }

    return !environment.API_CLOUD_MODE && resolveEnvProvider() !== null;
};
