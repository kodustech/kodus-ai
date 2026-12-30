import { PlatformType } from '@libs/core/domain/enums/platform-type.enum';
import * as crypto from 'crypto';

import { createLogger } from '@libs/core/log/logger';
import { type EmbeddingModel } from 'ai';
import { Inject, Injectable, Optional } from '@nestjs/common';
import { parseFinderSchema } from '@libs/code-review/infrastructure/agents/engine/parse-finder-schema';
import { normalizeFinderLabels } from '@libs/code-review/infrastructure/agents/engine/normalize-finder-label';
import {
    citedFromPatch,
    enrichSuggestions,
} from '@libs/code-review/infrastructure/agents/engine/enrich-suggestions';
import { enrichDeterministic } from '@libs/code-review/infrastructure/agents/engine/enrich-deterministic';
import { CATEGORY_LABELS } from '@libs/code-review/infrastructure/agents/engine/finding-labels';
import {
    buildDedupTiebreak,
    deduplicateFindings,
    embedDedupSuggestion,
    resolveDedupMerge,
    summarizeDedupSuggestion,
    type DedupEmbedCache,
    type DedupLogMeta,
    type DedupMergeOptions,
    type DedupMergeDecision,
    type DedupTiebreak,
    type FindingDedupDeps,
} from '@libs/code-review/infrastructure/agents/engine/finding-dedup';
import {
    calculateCommentEndLine,
    calculateCommentStartLine,
    normalizeLines,
} from '@libs/common/utils/comment-builder.utils';
import {
    resolveAddedLineAnchor,
    touchesRemovedLine,
} from '@libs/common/utils/resolve-added-line-anchor';
import { buildPlatformEmbedder } from '@libs/common/utils/document';
import {
    fullSuggestionTitle,
    MAX_TITLE_CHARS,
} from '@libs/common/utils/codeManagement/suggestion-title';
import { stripReviewScaffolding } from '@libs/code-review/infrastructure/agents/engine/strip-review-scaffolding';
import { resolveWritingGuidelines } from '@libs/common/utils/writing-guidelines';
import { formatAndShapeSuggestions } from '@libs/code-review/infrastructure/agents/engine/format-and-shape-suggestions';
import {
    dedupReviewWarnings,
    buildBadFixDowngradedWarning,
    buildCallGraphFailedWarning,
    buildConfigFileKeysIgnoredWarning,
    buildSandboxUnavailableWarning,
    crossRepoUnavailableWarning,
    type ReviewWarning,
} from '@libs/code-review/infrastructure/agents/engine/review-warnings';
import {
    checkFix,
    type BadFixReason,
} from '@libs/code-review/infrastructure/agents/engine/is-usable-fix';
import { getModelName } from '@libs/llm/byok-to-vercel';
import type { NormalizedModel } from '@libs/llm/byok-config';
import { buildKodyRuleLink } from '@libs/code-review/utils/build-kody-rule-link';
import { type LangfuseTelemetryMetadata } from '@libs/core/log/langfuse';

import { BasePipelineStage } from '@libs/core/infrastructure/pipeline/abstracts/base-stage.abstract';
import { StageVisibility } from '@libs/core/infrastructure/pipeline/enums/stage-visibility.enum';
import {
    CodeSuggestion,
    FileChange,
    REJECTED_FIX_STATUS,
} from '@libs/core/infrastructure/config/types/general/codeReview.type';
import { PriorityStatus } from '@libs/platformData/domain/pullRequests/enums/priorityStatus.enum';
import {
    OrchestratorOutput,
    ReviewOrchestratorService,
} from '@libs/code-review/infrastructure/agents/review-orchestrator.service';
import { buildOrchestratorInput } from './build-orchestrator-input';
import {
    SPECIALISTS_STAGE_NAME,
    SpecialistsTimeline,
} from './specialists-timeline';
import { SPECIALISTS_CATEGORY } from '@libs/code-review/infrastructure/agents/collaborators/specialist-agents';
import type { KnowledgeCodeManagementPort } from '@libs/code-review/infrastructure/agents/knowledge/base-branch-reader';
import {
    resolveReviewKnowledge,
    type ReviewKnowledge,
} from '@libs/code-review/infrastructure/agents/knowledge/review-knowledge';
import { resolveAgentReviewSettings } from './agent-review-settings';
import { PRIMARY_REVIEW_AGENTS as CATEGORY_AGENTS } from './primary-review-agents';
import { ObservabilityService } from '@libs/core/log/observability.service';
import { FeatureGateService } from '@libs/feature-gate';
import {
    ORGANIZATION_SERVICE_TOKEN,
    IOrganizationService,
} from '@libs/organization/domain/organization/contracts/organization.service.contract';
import {
    AUTOMATION_EXECUTION_SERVICE_TOKEN,
    IAutomationExecutionService,
} from '@libs/automation/domain/automationExecution/contracts/automation-execution.service';
import { AutomationStatus } from '@libs/automation/domain/automation/enum/automation-status';
import {
    AgentProgressEvent,
    type CustomAgentCliRun,
} from '@libs/code-review/infrastructure/agents/review-agent.contract';
import { CodeManagementService } from '@libs/platform/infrastructure/adapters/services/codeManagement.service';
import {
    analyzerFindingsToSuggestions,
    isAnalyzerSuggestion,
} from '@libs/code-review/infrastructure/analyzers/analyzer-findings-to-suggestions';
import { normalizeSuggestionSeverity } from '@libs/code-review/infrastructure/agents/engine/normalize-severity';
import {
    capCustomAgentComments,
    collectSingleComments,
    customAgentSeverityVerdict,
    indexCustomAgents,
    isCustomAgentFinding,
    findingCitation,
    stripCustomAgentFixes,
    type CustomAgentsById,
} from '@libs/code-review/infrastructure/agents/custom-agents/custom-agent-presentation';
import {
    CUSTOM_AGENT_RUN_LOG_TOKEN,
    type ICustomAgentRunLog,
} from '@libs/code-review/domain/custom-agents/contracts';
import {
    summarizeCustomAgentRuns,
    toCustomAgentRunRecords,
} from '@libs/code-review/infrastructure/agents/custom-agents/custom-agent-summary';
import {
    customAgentSlug,
    ignoredFilesForCustomAgents,
    selectCustomAgents,
} from '@libs/code-review/infrastructure/agents/custom-agents/custom-agent-scope';
import type { CustomAgentConfig } from '@libs/core/infrastructure/config/types/general/codeReview.type';
import { survivesSeverityFilter } from '@libs/code-review/infrastructure/agents/engine/survives-severity-filter';
import {
    LazyLinkedRepoAccess,
    evaluateCrossRepoBoundaryGate,
    findOverrideForRepo,
    parsePrDescriptionOverrides,
    prHeadRefspecForPlatform,
    resolveLinkedRepositories,
    type CrossRepoGateMetadata,
    type LinkedRepoAccess,
    type LinkedRepositoriesReviewMetadata,
} from '@libs/ee/linked-repositories';
import {
    ILicenseService,
    LICENSE_SERVICE_TOKEN,
} from '@libs/ee/license/interfaces/license.interface';
import { isTeamsOrEnterpriseTierAllowed } from '@libs/ee/license/tier/teams-or-enterprise-tier-policy';
import { PullRequestState } from '@libs/core/domain/enums/pullRequestState.enum';

import { GraphContextService } from '@libs/code-review/infrastructure/adapters/services/graph/graph-context.service';
import {
    IRepositoryService,
    REPOSITORY_SERVICE_TOKEN,
} from '@libs/code-review/domain/contracts/RepositoryService.contract';
import { AstGraphStatus } from '@libs/code-review/infrastructure/adapters/repositories/schemas/repository.model';
import {
    IKodyRule,
    resolveKodyRuleSeverityLevel,
    SeverityLevel,
} from '@libs/kodyRules/domain/interfaces/kodyRules.interface';
import { KodyRuleSummaryService } from '@libs/kodyRules/infrastructure/adapters/services/kody-rule-summary.service';
import {
    KodyRulesReuseDecision,
    KodyRulesReuseService,
    kodyRulesCheckedCount,
    reviewedBaseRef,
    reviewedHeadSha,
} from '../services/kody-rules-reuse.service';
import {
    collectRepoInstructions,
    shouldCollectRepoInstructions,
    type RepoInstructionsContext,
} from '@libs/code-review/infrastructure/agents/collaborators/repo-instructions';
import { AGENT_INSTRUCTION_FILE_DISCOVERY_PATTERNS } from '@libs/common/utils/kody-rules/file-patterns';
import {
    CodeReviewPipelineContext,
    resolvedModel,
    resolvedProvider,
    usesOrgOwnedKey,
    DedupTraceSuggestionSummary,
    DedupTraceSummary,
} from '../context/code-review-pipeline.context';
import { DeliveryStatus } from '@libs/platformData/domain/pullRequests/enums/deliveryStatus.enum';
import {
    LlmErrorCategory,
    classifyLLMError,
    getClassification,
    llmErrorLogLevel,
} from '@libs/llm/error-classifier';
import { applyRevisionLinks } from '@libs/code-review/infrastructure/agents/engine/revision-link';
import { checkRepeats } from '@libs/code-review/infrastructure/agents/engine/repeat-check';
import { markAnsweredPoints } from '@libs/code-review/domain/dismissal/answered-points';
import { repositoryDismissalJudge } from '@libs/code-review/domain/dismissal/finding-dismissal';
import {
    mergeKodyRuleFindings,
    OTHER_LOCATIONS_HEADING,
    otherLocationsToRender,
} from '@libs/code-review/infrastructure/agents/engine/kody-rules-merge';
import {
    MAX_REPEAT_CHECK_DECISIONS,
    type PrDecisionRecord,
} from '@libs/code-review/domain/contracts/pr-decision-store.contract';
import { BuildPreviousReviewDecisionsUseCase } from '@libs/code-review/application/use-cases/previousReviewDecisions/build-previous-review-decisions.use-case';
import { CacheService } from '@libs/core/cache/cache.service';
import {
    executeUltraReview,
    type UltraReviewHost,
} from '@libs/ee/ultra-review/ultra-review.executor';
import type { UltraModel } from '@libs/code-review/domain/ultra-review-state';

/**
 * Extract valid line ranges from a unified diff patch.
 * Returns an array of [start, end] tuples representing lines on the RIGHT side
 * that GitHub allows for inline comments.
 *
 * For each hunk, we track which RIGHT-side lines exist (context + added).
 * GitHub only allows comments on lines that appear in the diff.
 */
export function extractValidDiffLines(patch?: string): Array<[number, number]> {
    if (!patch) {
        return [];
    }

    const ranges: Array<[number, number]> = [];
    const lines = patch.split('\n');
    let rightLine = 0;
    let hunkStart = 0;

    for (const line of lines) {
        // Parse hunk header: @@ -oldStart,oldCount +newStart,newCount @@
        const hunkMatch = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/);
        if (hunkMatch) {
            // Save previous hunk
            if (hunkStart > 0 && rightLine > hunkStart) {
                ranges.push([hunkStart, rightLine - 1]);
            }
            rightLine = parseInt(hunkMatch[1], 10);
            hunkStart = rightLine;
            continue;
        }

        if (hunkStart === 0) continue; // before first hunk

        if (line.startsWith('-')) {
            // Deleted line — only exists on LEFT side, skip
            continue;
        }

        if (line.startsWith('\\')) {
            // "No newline at end of file" — skip
            continue;
        }

        // Context line (space prefix) or added line (+) — exists on RIGHT
        rightLine++;
    }

    // Save last hunk
    if (hunkStart > 0 && rightLine > hunkStart) {
        ranges.push([hunkStart, rightLine - 1]);
    }

    return ranges;
}

/**
 * Which out-of-hunk findings survive the snap as file-anchored PR comments.
 *
 * Rules that declared they need more than the diff (issue #1826). Only such a
 * rule has earned the right to point at a line this PR did not change: "this
 * function is too long" is true of the whole function, most of which is
 * unchanged. Every other out-of-hunk finding is dropped — nothing else in the
 * pipeline can tell the two apart. Exported so the kody-rules eval scores what
 * this stage publishes, not the agent's raw output.
 */
export function fileAnchoredFindingPredicate(
    rules: Array<Partial<IKodyRule>>,
): (s: Partial<CodeSuggestion>) => boolean {
    const contextNeedingRuleUuids = new Set(
        rules
            .filter(
                (rule) =>
                    !!rule.uuid &&
                    !!rule.contextNeed?.need &&
                    rule.contextNeed.need !== 'diff-only',
            )
            .map((rule) => rule.uuid!),
    );
    return (s) =>
        s.label === 'kody_rules' &&
        (s.brokenKodyRulesIds ?? []).some((uuid) =>
            contextNeedingRuleUuids.has(uuid),
        );
}

/**
 * Snap suggestion line numbers to the closest valid diff range.
 *
 * Returns the suggestion clamped to the overlapping hunk when its lines
 * (partially) overlap a changed range. Returns `null` when the suggestion
 * cites concrete lines that do NOT overlap ANY changed hunk — i.e. the
 * finding is about code this PR did not touch. Such findings used to be
 * clamped onto the nearest hunk, which silently re-anchored a comment about
 * unchanged code onto a changed line (false positive on unchanged code).
 * Dropping them keeps the review honest: "only suggest changes on lines
 * present in the diff".
 */
export function snapLinesToDiff(
    suggestion: Partial<CodeSuggestion>,
    validRanges: Array<[number, number]>,
): Partial<CodeSuggestion> | null {
    if (validRanges.length === 0) return suggestion;

    // A model sometimes writes the range backwards (30-19). Both ends are
    // real lines, only their order is not: measured as given, a reversed
    // range overlaps no hunk and the finding was dropped as out of diff.
    const [start, end] =
        (suggestion.relevantLinesStart ?? 0) >
        (suggestion.relevantLinesEnd ?? 0)
            ? [suggestion.relevantLinesEnd, suggestion.relevantLinesStart]
            : [suggestion.relevantLinesStart, suggestion.relevantLinesEnd];

    if (!start || !end) {
        // No lines specified — use the first valid range
        const [rs, re] = validRanges[0];
        return {
            ...suggestion,
            relevantLinesStart: rs,
            relevantLinesEnd: Math.min(re, rs + 5),
        };
    }

    // Find all overlapping ranges and pick the best one (largest overlap).
    // Overlap is measured inclusively (overlapEnd - overlapStart + 1) so a
    // single shared line counts as overlap size 1 — otherwise a finding that
    // sits exactly on one changed line (start === end) would score 0 and be
    // treated as "no overlap" and dropped.
    let bestOverlap: [number, number] | null = null;
    let bestOverlapSize = 0;

    for (const [rs, re] of validRanges) {
        if (start <= re && end >= rs) {
            const overlapStart = Math.max(start, rs);
            const overlapEnd = Math.min(end, re);
            const overlapSize = overlapEnd - overlapStart + 1;
            if (overlapSize > bestOverlapSize) {
                bestOverlapSize = overlapSize;
                bestOverlap = [overlapStart, overlapEnd];
            }
        }
    }

    if (bestOverlap) {
        return {
            ...suggestion,
            relevantLinesStart: bestOverlap[0],
            relevantLinesEnd: bestOverlap[1],
        };
    }

    // No overlap with any changed hunk — the finding is about code this PR
    // did not modify. Drop it instead of re-anchoring it onto an unrelated
    // changed line (which produced false positives on unchanged code).
    return null;
}

/**
 * Pipeline stage that runs the agent-based code review.
 *
 * Agent-based code review:
 * - Passes all changed files + sandbox to the ReviewOrchestrator
 * - Orchestrator dispatches specialized agents (bug, security, performance) in parallel
 * - Agents investigate the codebase using sandbox tools before suggesting
 * - Results are stored in context.fileAnalysisResults for downstream stages
 */
const INSTRUCTION_INDEX_TTL_MS = 60 * 60 * 1000;

/** A suggestion the generalist finder wrote: not a Kody Rule, analyzer or
 *  custom agent finding. Only these take the parse schema, the strip and the
 *  enrichment (#1821). */
function isFinderSuggestion(s: Partial<CodeSuggestion>): boolean {
    return (
        s.label !== 'kody_rules' &&
        !isAnalyzerSuggestion(s) &&
        !isCustomAgentFinding(s)
    );
}

function isGithubDotCom(cloneUrl: string | undefined): boolean {
    try {
        return new URL(cloneUrl ?? '').hostname.toLowerCase() === 'github.com';
    } catch {
        return false;
    }
}

/** What a review pass hands over instead of publishing (Ultra review). */
export interface ReviewPassCollected {
    findings: Partial<CodeSuggestion>[];
    discarded: Partial<CodeSuggestion>[];
    customAgentRuns?: OrchestratorOutput['customAgentRuns'];
    mergedInDedup: Partial<CodeSuggestion>[];
    dedupTrace?: DedupTraceSummary;
    /** Whether the category agents finished: an Ultra model's completion. */
    completion: { completed: boolean; failureReason?: string };
}

/** How a review pass runs; the defaults are the whole review, published. */
export interface ReviewPass {
    scope?: 'all' | 'native' | 'auxiliary';
    /** The model forced on the pass's agents and later steps. */
    model?: UltraModel;
    /** Tells this pass's entries apart on the Pull Requests timeline. */
    timelineTag?: AgentTimelineTag;
    /** Takes the pass's findings; the pass then publishes nothing. */
    collect?: (collected: ReviewPassCollected) => void;
    /** The agents' loop ended; the later steps (dedup, severity...) follow. */
    onLoopEnd?: () => void;
    /**
     * Fires when the caller gave up on the pass (an Ultra run left behind):
     * the later steps stop before their next model call.
     */
    abandoned?: AbortSignal;
    /**
     * What an Ultra review's passes build once between them: they share the
     * PR's checkout, so a second build would overwrite `.kodus-graph/*` and
     * re-clone `_linked/<slug>` under a pass already reading them.
     */
    shared?: ReviewPassShared;
}

/** Filled by the first pass that needs each; the others await the same build. */
export interface ReviewPassShared {
    callGraph?: Promise<CallGraphBuild>;
    linkedRepos?: Promise<LinkedRepoGate>;
}

interface CallGraphBuild {
    callGraph: string;
    /** Nodes/edges of the changed files, read from graph.json for ranking. */
    callGraphJson?: { nodes: any[]; edges: any[] };
    failed: boolean;
}

interface LinkedRepoGate {
    linkedRepoAccess: LinkedRepoAccess | undefined;
    gateMetadata: CrossRepoGateMetadata | undefined;
}

/** A pass its caller left behind stops at the next step. */
class PassAbandonedError extends Error {}
const throwIfPassAbandoned = (pass: ReviewPass) => {
    if (pass.abandoned?.aborted) throw new PassAbandonedError('abandoned');
};

/**
 * A run's failure reason with no friendly message: it reaches the PR notice of
 * an Ultra review, so the provider's raw text stays in the logs.
 */
const ULTRA_RUN_GENERIC_FAILURE = 'The review stopped on an error.';

/** A run's suffix on its timeline entries: the stage key and the label. */
export interface AgentTimelineTag {
    key: string;
    label: string;
}

/**
 * Whether the category agents of a review finished: none failed, ran out of
 * time or steps, or left findings unverified. A failed lens does not count.
 */
export function categoryAgentsCompletion(
    result: Pick<OrchestratorOutput, 'failures' | 'incomplete' | 'unverified'>,
    describeError: (error: Error) => string,
): ReviewPassCollected['completion'] {
    const failure = (result.failures ?? []).find((f) =>
        CATEGORY_AGENTS.has(f.agentName),
    );
    if (failure) {
        return {
            completed: false,
            failureReason: describeError(failure.error),
        };
    }
    const cut = (result.incomplete ?? []).find((c) =>
        CATEGORY_AGENTS.has(c.agentName),
    );
    if (cut) {
        return {
            completed: false,
            failureReason:
                cut.finishReason === 'truncated'
                    ? 'The model provider cut its answer short.'
                    : cut.finishReason === 'no-result'
                      ? 'The model ended without submitting a result.'
                      : 'The review ran out of time or steps.',
        };
    }
    const gap = (result.unverified ?? []).find((g) =>
        CATEGORY_AGENTS.has(g.agentName),
    );
    if (gap) {
        return {
            completed: false,
            failureReason: `${gap.unverifiedCount} finding(s) could not be verified.`,
        };
    }
    return { completed: true };
}

@Injectable()
export class AgentReviewStage extends BasePipelineStage<CodeReviewPipelineContext> {
    readonly stageName = 'AgentReviewStage';
    readonly label = 'Agent-Based Code Review';
    readonly visibility = StageVisibility.PRIMARY;

    private readonly logger = createLogger(AgentReviewStage.name);

    private summarizeDedupSuggestion(
        suggestion?: Partial<CodeSuggestion>,
    ): DedupTraceSuggestionSummary {
        return summarizeDedupSuggestion(suggestion);
    }

    private normalizeSeverity(severity?: string): string {
        return normalizeSuggestionSeverity(severity);
    }

    constructor(
        @Inject(AUTOMATION_EXECUTION_SERVICE_TOKEN)
        private readonly automationExecutionService: IAutomationExecutionService,
        @Inject(REPOSITORY_SERVICE_TOKEN)
        private readonly repositoryService: IRepositoryService,
        private readonly reviewOrchestrator: ReviewOrchestratorService,
        observabilityService: ObservabilityService,
        private readonly graphContext: GraphContextService,
        featureGate: FeatureGateService,
        @Inject(ORGANIZATION_SERVICE_TOKEN)
        organizationService: IOrganizationService,
        private readonly codeManagementService: CodeManagementService,
        // Optional: specs construct the stage manually; when absent the
        // review simply runs on the full rule texts.
        @Optional()
        private readonly kodyRuleSummaryService?: KodyRuleSummaryService,
        // Optional so unit tests that don't care about plan tier still compile.
        // Production always wires LicenseService; missing service ⇒ linked
        // repos stay off (fail-closed for the paid feature).
        @Optional()
        @Inject(LICENSE_SERVICE_TOKEN)
        private readonly licenseService?: ILicenseService,
        // Optional so specs that construct the stage manually still compile;
        // without it the repeat check uses the history loaded for the prompts.
        @Optional()
        private readonly buildPreviousReviewDecisionsUseCase?: BuildPreviousReviewDecisionsUseCase,
        // Optional so specs that construct the stage manually still compile;
        // without it the instruction index is listed on every review.
        @Optional()
        private readonly cacheService?: CacheService,
        // Optional so specs that construct the stage manually still compile;
        // without it the agent page cannot say an agent is failing.
        @Optional()
        @Inject(CUSTOM_AGENT_RUN_LOG_TOKEN)
        private readonly customAgentRunLog?: ICustomAgentRunLog,
        // Optional so specs that construct the stage manually still compile;
        // without it a retry always runs the Kody Rules.
        @Optional()
        private readonly kodyRulesReuse?: KodyRulesReuseService,
    ) {
        super();
    }

    /** What an Ultra review (libs/ee/ultra-review) runs through. */
    private ultraReviewHost(): UltraReviewHost {
        return {
            reviewPass: (context, pass) => this.reviewPass(context, pass),
            runContext: (context, model, sandbox, signal) =>
                this.updateContext(context, (draft) => {
                    draft.parentSignal = signal;
                    draft.sandboxHandle = sandbox;
                    // Every later step of the run (dedup, severity,
                    // enrichment, formatter) calls the run's model.
                    draft.codeReviewConfig.byokConfig = model.slot;
                    draft.codeReviewConfig.resolvedModelSlot = model.slot;
                    draft.heavy = true;
                    draft.analyzerFindings = [];
                    draft.errors = [];
                    draft.lastReviewError = undefined;
                }),
            update: (context, recipe) => this.updateContext(context, recipe),
            mergeFindings: (findings, prNumber, slot, context, signal) =>
                this.deduplicateSuggestions(
                    findings,
                    prNumber,
                    slot,
                    {
                        organizationId:
                            context.organizationAndTeamData?.organizationId,
                        teamId: context.organizationAndTeamData?.teamId,
                        pullRequestId: prNumber,
                        repositoryId: context.repository?.id,
                    },
                    signal,
                ),
            crossDedupStreams: (
                nonRules,
                kodyRules,
                prNumber,
                context,
                signal,
            ) =>
                this.crossDedupStreams(
                    nonRules,
                    kodyRules,
                    prNumber,
                    context,
                    {
                        organizationId:
                            context.organizationAndTeamData?.organizationId,
                        teamId: context.organizationAndTeamData?.teamId,
                        pullRequestId: prNumber,
                        repositoryId: context.repository?.id,
                    },
                    signal,
                ),
            customAgentsById: async (context) =>
                indexCustomAgents(await this.resolveCustomAgents(context)),
            publishFindings: (context, input) =>
                this.publishFindings(context, input),
            recordTimeline: async (context, entry) => {
                const executionUuid =
                    context.pipelineMetadata?.lastExecution?.uuid;
                const filter = executionUuid
                    ? { uuid: executionUuid }
                    : {
                          pullRequestNumber: context.pullRequest?.number,
                          repositoryId: context.repository?.id,
                      };
                const metadata = {
                    visibility: 'secondary',
                    label: entry.label,
                    ...entry.metadata,
                };
                try {
                    // Created in progress, then finished on the entry alone:
                    // the execution's own status stays the pipeline's.
                    const created =
                        await this.automationExecutionService.updateCodeReview(
                            filter,
                            { status: AutomationStatus.IN_PROGRESS },
                            entry.label,
                            entry.stageName,
                            metadata,
                        );
                    const uuid = created?.stageLog?.uuid;
                    if (uuid) {
                        await this.automationExecutionService.updateStageLog(
                            uuid,
                            {
                                status: entry.status,
                                message: entry.label,
                                metadata,
                                finishedAt: new Date(),
                            },
                        );
                    }
                } catch (error) {
                    this.logger.warn({
                        message: `[ULTRA] Could not write the ${entry.stageName} timeline entry`,
                        context: this.stageName,
                        error,
                        metadata: {
                            organizationId:
                                context.organizationAndTeamData?.organizationId,
                            teamId: context.organizationAndTeamData?.teamId,
                            prNumber: context.pullRequest?.number,
                        },
                    });
                }
            },
        };
    }

    /**
     * The repository's coding-agent instructions (CLAUDE.md, AGENTS.md,
     * .cursor/rules, ...) that govern the changed files, read from the PR's
     * target branch when the repository opted in (`repoInstructionsEnabled`). Never fails
     * the review: a git host error just means the review runs without them.
     */
    private async resolveRepoInstructions(
        context: CodeReviewPipelineContext,
        changedFiles: Array<{ filename: string }>,
        adaptiveProfile: { kind?: string; dropCallGraph?: boolean },
        prNumber: number,
    ): Promise<RepoInstructionsContext | undefined> {
        const enabled =
            context.codeReviewConfig?.repoInstructionsEnabled === true;
        const logMetadata = {
            organizationId: context.organizationAndTeamData?.organizationId,
            teamId: context.organizationAndTeamData?.teamId,
            repositoryId: context.repository?.id,
            prNumber,
        };

        if (
            !shouldCollectRepoInstructions(
                context.codeReviewConfig,
                adaptiveProfile,
            )
        ) {
            if (enabled) {
                this.logger.log({
                    message: `[repo-instructions] skipped for PR#${prNumber}: adaptive-fit profile ${adaptiveProfile.kind} drops optional context`,
                    context: this.stageName,
                    metadata: { ...logMetadata, profile: adaptiveProfile.kind },
                });
            }
            return undefined;
        }

        // Deep mode dispatches only the category agents, which never render
        // the instructions block.
        if (context.codeReviewConfig?.reviewMode === 'deep') {
            this.logger.log({
                message: `[repo-instructions] skipped for PR#${prNumber}: deep review mode does not read them`,
                context: this.stageName,
                metadata: logMetadata,
            });
            return undefined;
        }

        // The generalist reads them, and runs only when at least one of these
        // categories is on; a custom agent's quote gate checks rules quoted
        // from them, so an enabled custom agent needs them too.
        const options = context.codeReviewConfig?.reviewOptions;
        const customAgentRuns = this.customAgentsToRun(context).length > 0;
        if (
            options?.bug === false &&
            options?.security === false &&
            options?.performance === false &&
            !customAgentRuns
        ) {
            this.logger.warn({
                message: `[repo-instructions] skipped for PR#${prNumber}: bug, security and performance are all off and no custom agent runs, so no agent reads them`,
                context: this.stageName,
                metadata: logMetadata,
            });
            return undefined;
        }

        const organizationAndTeamData = context.organizationAndTeamData;
        const repository = {
            id: String(context.repository?.id ?? ''),
            name: context.repository?.name,
        };
        // The target branch, never the head: what a PR is checked against is
        // what the team merged, not text the PR itself adds or edits.
        const ref = context.pullRequest?.base?.ref;
        if (!ref) {
            this.logger.warn({
                message: `[repo-instructions] skipped for PR#${prNumber}: target branch unknown`,
                context: this.stageName,
                metadata: logMetadata,
            });
            return undefined;
        }
        const startedAt = Date.now();
        // The index is the same for every review against one target-branch
        // commit, and listing it can take many paged calls (GitLab,
        // Bitbucket); without the commit it is listed each time.
        let baseSha: string | undefined = context.pullRequest?.base?.sha;
        let indexCached = false;

        const result = await collectRepoInstructions({
            changedFiles: changedFiles.map((f) => f.filename),
            listFiles: async () => {
                // GitLab's merge request and note payloads carry no
                // target-branch commit; one PR lookup costs less than the
                // paged listing it saves.
                if (!baseSha && this.cacheService) {
                    baseSha = await this.codeManagementService
                        .getPullRequest(
                            { organizationAndTeamData, repository, prNumber },
                            context.platformType,
                        )
                        .then((pr) => pr?.base?.sha || undefined)
                        .catch((error) => {
                            this.logger.warn({
                                message: `[repo-instructions] PR#${prNumber}: target-branch commit lookup failed, listing without the index cache`,
                                context: this.stageName,
                                error,
                                metadata: logMetadata,
                            });
                            return undefined;
                        });
                }
                const indexKey = baseSha
                    ? `repo-instructions-index:${organizationAndTeamData?.organizationId}:${repository.id}:${ref}:${baseSha}`
                    : undefined;
                if (indexKey && this.cacheService) {
                    const cached =
                        await this.cacheService.getFromCache<string[]>(
                            indexKey,
                        );
                    if (cached) {
                        indexCached = true;
                        return cached;
                    }
                }
                const files =
                    (await this.codeManagementService.getRepositoryAllFiles({
                        organizationAndTeamData,
                        repository,
                        filters: {
                            branch: ref,
                            filePatterns: [
                                ...AGENT_INSTRUCTION_FILE_DISCOVERY_PATTERNS,
                            ],
                        },
                        throwOnError: true,
                    })) ?? [];
                const paths = files.map((f: { path: string }) => f.path);
                if (indexKey && this.cacheService) {
                    await this.cacheService.addToCache(
                        indexKey,
                        paths,
                        INSTRUCTION_INDEX_TTL_MS,
                    );
                }
                return paths;
            },
            readFile: async (path) => {
                const response =
                    await this.codeManagementService.getRepositoryContentFile({
                        organizationAndTeamData,
                        repository,
                        file: { filename: path },
                        pullRequest: { head: { ref }, base: { ref } },
                    });
                // Forgejo returns the file flat and already decoded; the
                // other providers wrap it in `data`.
                const file = response?.data ?? response;
                const raw = file?.content;
                if (typeof raw !== 'string' || !raw) return null;
                return file?.encoding === 'base64'
                    ? Buffer.from(raw, 'base64').toString('utf-8')
                    : raw;
            },
        });

        const bytes = result.files.reduce(
            (sum, f) => sum + Buffer.byteLength(f.content),
            0,
        );
        const unreadable = result.unreadable ?? [];
        this.logger[result.error || unreadable.length ? 'warn' : 'log']({
            message: `[repo-instructions] PR#${prNumber}: indexed=${result.indexedCount} listed=${result.files.length} dropped=${result.dropped.length} unreadable=${unreadable.length} bytes=${bytes} truncated=${result.truncated}${result.error ? ` error=${result.error}` : ''}`,
            context: this.stageName,
            metadata: {
                ...logMetadata,
                ref,
                baseSha,
                indexCached,
                durationMs: Date.now() - startedAt,
                indexed: result.indexedCount,
                listed: result.files.map((f) => f.path),
                dropped: result.dropped,
                unreadable,
                bytes,
                truncated: result.truncated,
                error: result.error,
            },
        });

        return result.files.length ? result : undefined;
    }

    /**
     * Review-ready kody rules: lazy-backfill summaries for long rules that
     * lack a valid one (covers rules created before the summary feature), then
     * swap each long rule's text for its summary (sourceHash-guarded — see
     * KodyRuleSummaryService). Any failure falls back to the raw config rules:
     * the review never blocks on summarization. The frozen context is never
     * mutated — callers pass the result via OrchestratorInputComputed.
     */
    /**
     * Whether this run reuses the Kody Rules a failed attempt on the same
     * commit already checked (#2412). Undefined when there are no rules to
     * reuse or the service is absent; a failed lookup runs the rules.
     */
    private async decideKodyRulesReuse(
        context: CodeReviewPipelineContext,
    ): Promise<KodyRulesReuseDecision | undefined> {
        if (
            !this.kodyRulesReuse ||
            context.onlyCustomAgent ||
            !context.codeReviewConfig?.kodyRules?.length
        ) {
            return undefined;
        }
        try {
            return await this.kodyRulesReuse.decide(context);
        } catch (error) {
            this.logger.warn({
                message: `[kody-rules-reuse] decision failed for PR#${context.pullRequest?.number}; running the rules`,
                context: this.stageName,
                error,
                metadata: {
                    organizationId:
                        context.organizationAndTeamData?.organizationId,
                    teamId: context.organizationAndTeamData?.teamId,
                    prNumber: context.pullRequest?.number,
                    executionUuid:
                        context.pipelineMetadata?.lastExecution?.uuid,
                },
            });
            return { reused: false, reason: 'lookup_failed' };
        }
    }

    private async prepareKodyRulesForReview(
        context: CodeReviewPipelineContext,
    ): Promise<Partial<IKodyRule>[] | undefined> {
        const rules = context.codeReviewConfig?.kodyRules;
        if (!rules?.length || !this.kodyRuleSummaryService) {
            return rules;
        }
        try {
            // Judgment units: atoms > summary > full text (see
            // KodyRuleSummaryService.prepareForReview). Long rules are lazily
            // decomposed into atomic requirements carrying the parent uuid.
            return await this.kodyRuleSummaryService.prepareForReview(
                rules,
                context.organizationAndTeamData,
            );
        } catch (error) {
            this.logger.warn({
                message:
                    '[kody-rule-summary] prepare failed — reviewing with full rule texts',
                context: AgentReviewStage.name,
                metadata: {
                    organizationId:
                        context.organizationAndTeamData?.organizationId,
                    error:
                        error instanceof Error ? error.message : String(error),
                },
            });
            return rules;
        }
    }

    /**
     * The custom agents this review may dispatch (#2172): the enabled ones,
     * or the one `@kody -v` names even when it is off.
     */
    async resolveCustomAgents(
        context: CodeReviewPipelineContext,
    ): Promise<CustomAgentConfig[]> {
        return this.customAgentsToRun(context);
    }

    private customAgentsToRun(
        context: CodeReviewPipelineContext,
    ): CustomAgentConfig[] {
        const configured = context.codeReviewConfig?.customAgents ?? [];
        return context.onlyCustomAgent
            ? configured
            : configured.filter((agent) => agent?.enabled);
    }

    /**
     * One line per review with what each custom agent did (#2172): ran or
     * why not, findings kept, merged into another comment by the dedup, and
     * what the checks and filters set aside, by reason. Counts, ids and the
     * checks' reasons, never a finding's text. Disabled agents are listed so
     * "my agent did not comment" is answered from the logs.
     */
    private logCustomAgentOutcome(
        context: CodeReviewPipelineContext,
        runs: ReturnType<typeof summarizeCustomAgentRuns>,
        discarded: Array<Partial<CodeSuggestion>>,
        mergedInDedup: Array<Partial<CodeSuggestion>>,
    ): void {
        const configured = context.codeReviewConfig?.customAgents ?? [];
        if (!configured.length) return;
        const disabled = context.onlyCustomAgent
            ? []
            : configured.filter((a) => !a?.enabled).map((a) => a.id);
        this.logger.log({
            message: `[AGENT] Custom agents outcome for PR#${context.pullRequest?.number}`,
            context: this.stageName,
            metadata: {
                organizationId: context.organizationAndTeamData?.organizationId,
                teamId: context.organizationAndTeamData?.teamId,
                repositoryId: context.repository?.id,
                repositoryName: context.repository?.name,
                prNumber: context.pullRequest?.number,
                onlyCustomAgent: context.onlyCustomAgent,
                disabled,
                agents: runs.map((run) => ({
                    id: run.id,
                    slug: run.slug,
                    status: run.status,
                    reason: run.reason,
                    kept: run.posted,
                    droppedByChecks: run.droppedByVerify,
                    mergedInDedup: mergedInDedup.filter(
                        (s) => s.customAgent?.id === run.id,
                    ).length,
                    // Where and why the checks refuted each finding; the
                    // finding's own text stays out.
                    checkDrops: discarded
                        .filter(
                            (s) =>
                                s.customAgent?.id === run.id &&
                                CHECK_DROPS.has(s.priorityStatus),
                        )
                        .map((s) => ({
                            at: `${s.relevantFile}:${s.relevantLinesStart}`,
                            reason:
                                s.priorityStatus ===
                                PriorityStatus.DISCARDED_BY_VERIFY_ERROR
                                    ? 'the check could not run'
                                    : (s.discardReason ?? 'refuted').slice(
                                          0,
                                          300,
                                      ),
                        })),
                    discarded: discarded
                        .filter((s) => s.customAgent?.id === run.id)
                        .reduce<Record<string, number>>((counts, s) => {
                            const why = String(s.priorityStatus ?? 'unknown');
                            counts[why] = (counts[why] ?? 0) + 1;
                            return counts;
                        }, {}),
                })),
            },
        });
    }

    /**
     * Keeps how each agent that ran ended (ran, failed, incomplete, and why)
     * so its page can say it is failing. Never blocks or fails the review.
     */
    private recordCustomAgentRuns(
        context: CodeReviewPipelineContext,
        runs: ReturnType<typeof summarizeCustomAgentRuns>,
    ): void {
        const organizationId = context.organizationAndTeamData?.organizationId;
        const repositoryId = context.repository?.id;
        const prNumber = context.pullRequest?.number;
        if (!this.customAgentRunLog || !organizationId || !repositoryId) return;
        if (typeof prNumber !== 'number') return;
        const records = toCustomAgentRunRecords({
            organizationId,
            repositoryId: String(repositoryId),
            prNumber,
            runs,
            at: new Date(),
        });
        if (!records.length) return;
        void this.customAgentRunLog.record(records).catch((error) =>
            this.logger.warn({
                message: `[AGENT] Could not record custom agent runs for PR#${prNumber}`,
                context: this.stageName,
                error,
                metadata: { organizationId, repositoryId, prNumber },
            }),
        );
    }

    /**
     * Skills and docs linked to the main review and to each custom agent,
     * read from the PR's target branch (#2172). See resolveReviewKnowledge.
     */
    private async resolveReviewKnowledge(
        context: CodeReviewPipelineContext,
        customAgents: CustomAgentConfig[],
        changedFiles: Array<{ filename?: string }>,
    ): Promise<ReviewKnowledge> {
        return resolveReviewKnowledge({
            items: context.codeReviewConfig?.knowledge,
            customAgents: selectCustomAgents(
                customAgents,
                context.onlyCustomAgent,
                context.riskAssessment,
                context.pullRequest,
            ),
            changedFiles,
            baseBranch:
                context.pullRequest?.base?.ref ||
                context.sandboxHandle?.baseBranch ||
                context.repository?.defaultBranch,
            sandbox: context.sandboxHandle,
            codeManagement: this
                .codeManagementService as unknown as KnowledgeCodeManagementPort,
            organizationAndTeamData: context.organizationAndTeamData,
            repository: context.repository,
            logContext: this.stageName,
            prNumber: context.pullRequest?.number,
        });
    }

    /**
     * Give the review's sandbox lease back once the orchestrator returns: it
     * is the review's last reader of the checkout, and everything after it
     * reads the diff the platform returned (#2628). Another holder of the
     * PR's sandbox, such as a `@kody` reply, keeps it running. Not awaited by
     * the stage: on the local provider the release deletes the clone, and the
     * comments must not wait for it; the observer awaits the same release at
     * pipeline end.
     */
    private async releaseSandbox(
        context: CodeReviewPipelineContext,
    ): Promise<void> {
        try {
            await context.sandboxHandle?.cleanup?.();
        } catch (error) {
            this.logger.warn({
                message: `[AGENT] Could not release the sandbox for PR#${context.pullRequest?.number}; the lease TTL reaper frees it`,
                context: this.stageName,
                error,
                metadata: {
                    organizationId:
                        context.organizationAndTeamData?.organizationId,
                    prNumber: context.pullRequest?.number,
                },
            });
        }
    }

    protected async executeStage(
        context: CodeReviewPipelineContext,
    ): Promise<CodeReviewPipelineContext> {
        // `@kody -v <slug>` asks one custom agent for one more opinion: the
        // models' review already ran, so it runs alone as always.
        if (context.ultra && !context.onlyCustomAgent) {
            return executeUltraReview(context, this.ultraReviewHost());
        }
        return this.reviewPass(context);
    }

    /**
     * One review of the PR: the agents, then every step up to the comments.
     * With no `pass` it is the whole review and publishes; an Ultra review
     * runs it once per model (`native`, with that model forced, on the PR's
     * sandbox) and once for Kody Rules and the custom agents (`auxiliary`),
     * each handing its findings to `collect` instead of publishing.
     */
    private async reviewPass(
        context: CodeReviewPipelineContext,
        pass: ReviewPass = {},
    ): Promise<CodeReviewPipelineContext> {
        const scope = pass.scope ?? 'all';
        const prNumber = context.pullRequest?.number;
        const changedFiles = context.changedFiles ?? [];
        // The ignored files a custom agent names explicitly (#2172), with the
        // content and line numbers FetchChangedFilesStage gave them; they are
        // a review of their own when every changed file is ignored.
        const ignoredChangedFiles =
            scope === 'native'
                ? []
                : ignoredFilesForCustomAgents(
                      context,
                      context.ignoredFileChanges,
                  );

        if (!changedFiles.length && !ignoredChangedFiles.length) {
            return context;
        }
        // What each custom agent's CLIs reported, cited by its findings.
        const cliRuns: CustomAgentCliRun[] = [];

        // When no sandbox is available (e.g. trial mode, or sandbox provider
        // unavailable), run the agent in "self-contained" mode: no tools,
        // single-shot analysis on the diff content inlined in the user
        // prompt. The orchestrator/agent-loop detect the empty tools case
        // and switch to a self-contained system/user prompt variant.
        //const hasSandbox = !!context.sandboxHandle?.remoteCommands;

        if (!context.sandboxHandle?.remoteCommands) {
            this.logger.log({
                message: `[AGENT] Running self-contained agent review for PR#${prNumber} (no sandbox available)`,
                context: this.stageName,
                metadata: {
                    prNumber,
                    organizationAndTeamData: context.organizationAndTeamData,
                    reason: 'no_sandbox',
                },
            });
        }

        // Categories and the adaptive-fit profile for the resolved model
        // (agent-review-settings.ts, also run by the finder eval).
        const {
            reviewOptions,
            effectiveModelName,
            effectiveContextWindow,
            adaptiveProfile,
        } = resolveAgentReviewSettings(context.codeReviewConfig);
        const stageWarnings: ReviewWarning[] = [];
        const emitStageWarning = (
            kind: ReviewWarning['kind'],
            detail?: string,
        ) => {
            stageWarnings.push({
                kind,
                reason: 'small_context_window',
                contextWindowTokens: effectiveContextWindow,
                modelName: effectiveModelName || 'unknown',
                detail,
            });
        };
        // customAgents/knowledge written in kodus-config.yml were dropped by
        // the file loader; the review still runs, and says so on the PR.
        const configFileWarning = buildConfigFileKeysIgnoredWarning(
            context.codeReviewConfig?.kodusConfigFileDroppedKeys,
        );
        if (configFileWarning) stageWarnings.push(configFileWarning);

        if (adaptiveProfile.kind !== 'full') {
            this.logger.log({
                message: `[AGENT] adaptive-fit profile=${adaptiveProfile.kind} window=${effectiveContextWindow} model=${effectiveModelName}`,
                context: this.stageName,
                metadata: {
                    prNumber,
                    profile: adaptiveProfile.kind,
                    contextWindow: effectiveContextWindow,
                    modelName: effectiveModelName,
                    flags: {
                        dropCallGraph: adaptiveProfile.dropCallGraph,
                        skipHeavyPasses: adaptiveProfile.skipHeavyPasses,
                        compactPrompt: adaptiveProfile.compactPrompt,
                        allOptional: adaptiveProfile.allOptional,
                        maxDiffChars: adaptiveProfile.maxDiffChars,
                        lowSignalFilterUnconditional:
                            adaptiveProfile.lowSignalFilterUnconditional,
                    },
                },
            });
        }

        const startTime = Date.now();

        this.logger.debug({
            message: `[AGENT] Starting agent review for PR#${prNumber} with ${changedFiles.length} files`,
            context: this.stageName,
            metadata: {
                prNumber,
                filesCount: changedFiles.length,
                reviewOptions,
                organizationId: context.organizationAndTeamData?.organizationId,
                teamId: context.organizationAndTeamData?.teamId,
            },
        });

        // Observability for the `@kody review <directive>` steering feature:
        // emit a marker when a directive reached the finder, so it's visible in
        // logs (and assertable in E2E) that the review was actually focused.
        if (context.reviewDirective) {
            this.logger.log({
                message: `[AGENT][review-focus] steering PR#${prNumber} by directive: "${context.reviewDirective}"`,
                context: this.stageName,
                metadata: {
                    prNumber,
                    reviewDirective: context.reviewDirective,
                    organizationId:
                        context.organizationAndTeamData?.organizationId,
                },
            });
        }

        try {
            // Build progress callback for real-time agent traces in PR timeline.
            // `context.correlationId` is a `corr_<random>_<timestamp>` tracing
            // id (id-generator.ts), never a real UUID — it must NOT be used
            // here as a fallback. `writeAgentTrace` already falls back to a
            // {pullRequestNumber, repositoryId} filter when this is undefined
            // (prod incident, 2026-09-14: "invalid input syntax for type
            // uuid" writing automation_execution whenever lastExecution.uuid
            // was absent and the old `||` fallback poisoned the query).
            const executionUuid = context.pipelineMetadata?.lastExecution?.uuid;
            const repositoryId = context.repository?.id;

            // Shared telemetry metadata for all Langfuse-traced calls in this pipeline run
            const telemetryMeta: LangfuseTelemetryMetadata = {
                organizationId: context.organizationAndTeamData?.organizationId,
                teamId: context.organizationAndTeamData?.teamId,
                pullRequestId: prNumber,
                repositoryId,
            };

            const onAgentProgress = this.createAgentProgressCallback(
                executionUuid,
                prNumber,
                repositoryId,
                new Map(
                    (context.codeReviewConfig?.customAgents ?? []).map(
                        (agent) => [customAgentSlug(agent.name), agent.name],
                    ),
                ),
                pass.timelineTag,
            );

            // Generate call graph context from AST graph in DB (via kodus-graph in E2B sandbox)
            let callGraph = '';
            // Adaptive fit: a 1–3K-token callGraph fragment is the cheapest
            // thing to drop when the model's window can't hold the full
            // prompt. `light+` profiles always skip it. The agent still has
            // grep/readFile to investigate cross-file relationships on demand.
            const shouldBuildCallGraph = !adaptiveProfile.dropCallGraph;

            if (!shouldBuildCallGraph) {
                this.logger.log({
                    message: `[AGENT] adaptive-fit (${adaptiveProfile.kind}): skipping callGraph build to fit context window`,
                    context: this.stageName,
                });
                emitStageWarning('CALLGRAPH_DROPPED');
            }

            // The null sandbox (no provider, or no clone params) carries
            // remoteCommands that only throw, so the checkout is told by its
            // type, as null-sandbox.service.ts asks callers to.
            const hasCheckout =
                !!context.sandboxHandle?.remoteCommands &&
                context.sandboxHandle.type !== 'null';
            if (!hasCheckout && !context.sandboxSuperseded) {
                stageWarnings.push(
                    buildSandboxUnavailableWarning({
                        modelName: effectiveModelName || 'unknown',
                        reason: context.sandboxUnavailableReason,
                        cause: context.sandboxUnavailableDetail,
                    }),
                );
            }

            if (shouldBuildCallGraph) {
                const built = await (pass.shared
                    ? (pass.shared.callGraph ??= this.buildCallGraph(context))
                    : this.buildCallGraph(context));
                callGraph = built.callGraph;
                if (built.callGraphJson) {
                    context = this.updateContext(context, (draft) => {
                        draft.callGraphJson = built.callGraphJson;
                    });
                }
                // Without a checkout the graph cannot build; that loss is
                // already SANDBOX_UNAVAILABLE.
                if (built.failed && hasCheckout) {
                    stageWarnings.push(
                        buildCallGraphFailedWarning({
                            modelName: effectiveModelName || 'unknown',
                        }),
                    );
                }
            }

            // Single place that maps context → agent input, extracted to a
            // PURE helper (build-orchestrator-input) so the wiring — notably
            // reviewDirective, an optional field no typecheck would catch if
            // dropped — is unit-testable and can't drift from a second inline
            // copy. A committed merge conflict once kept an inline builder that
            // silently dropped reviewDirective; this is the single source now.
            // Deterministic boundary gate (#1576): only arm linked-repo tools
            // + prompt when the diff touches boundary surface. Config alone is
            // not enough — pure internal refactors stay single-repo.
            const { linkedRepoAccess, gateMetadata } = await (pass.shared
                ? (pass.shared.linkedRepos ??=
                      this.resolveLinkedRepoAccessWithGate(
                          context,
                          changedFiles,
                      ))
                : this.resolveLinkedRepoAccessWithGate(context, changedFiles));
            const crossRepoLost = crossRepoUnavailableWarning({
                configured:
                    context.codeReviewConfig?.linkedRepositories?.length ?? 0,
                gateActive: !!gateMetadata?.activate,
                hasAccess: !!linkedRepoAccess,
                hasCheckout,
                modelName: effectiveModelName || 'unknown',
            });
            if (crossRepoLost) stageWarnings.push(crossRepoLost);

            const repoInstructions = await this.resolveRepoInstructions(
                context,
                changedFiles,
                adaptiveProfile,
                prNumber,
            );

            const customAgents =
                scope === 'native'
                    ? []
                    : await this.resolveCustomAgents(context);
            const customAgentsById: CustomAgentsById =
                indexCustomAgents(customAgents);
            const reviewKnowledge = await this.resolveReviewKnowledge(
                context,
                customAgents,
                changedFiles,
            );
            stageWarnings.push(...reviewKnowledge.warnings);
            const kodyRulesReuse =
                scope === 'native'
                    ? undefined
                    : await this.decideKodyRulesReuse(context);
            if (kodyRulesReuse?.reused) {
                const reusedFrom = kodyRulesReuse.mark.reusedFrom;
                context = this.updateContext(context, (draft) => {
                    draft.kodyRulesReusedFrom = reusedFrom;
                });
                // Written now, so a further retry reuses them even if this
                // one fails before its end.
                await this.kodyRulesReuse!.writeMark(
                    context,
                    kodyRulesReuse.mark,
                );
            }
            let result: OrchestratorOutput;
            try {
                result = await this.reviewOrchestrator.execute({
                    ...buildOrchestratorInput(context, {
                        changedFiles,
                        prNumber,
                        repositoryId,
                        reviewOptions,
                        onAgentProgress,
                        gitHubToken: await this.resolveGitHubToken(context),
                        callGraph,
                        adaptiveProfile,
                        // A reuse leaves codeReviewConfig.kodyRules alone:
                        // severity, anchoring and the repeat check read it.
                        kodyRules:
                            scope === 'native' || kodyRulesReuse?.reused
                                ? []
                                : await this.prepareKodyRulesForReview(context),
                        linkedRepoAccess,
                        repoInstructions,
                    }),
                    ...(pass.model && {
                        forcedModel: pass.model.slot,
                        // Each model runs the heavy review: the lenses on.
                        heavy: true,
                    }),
                    ...(scope === 'native' && { analyzerFindings: [] }),
                    agentScope: scope,
                    customAgents,
                    onlyCustomAgent: context.onlyCustomAgent,
                    pullRequest: context.pullRequest,
                    ignoredChangedFiles,
                    knowledgeByTarget: reviewKnowledge.byTarget,
                    knowledgeReader: reviewKnowledge.reader,
                    customAgentTooling: {
                        sandbox: context.sandboxHandle,
                        installedClis: context.customAgentClis?.byAgentId,
                        onCliRun: (run) => cliRuns.push(run),
                    },
                });
            } finally {
                // An Ultra run shares the PR's sandbox with the other runs:
                // the executor releases it after the last one.
                if (scope === 'all') void this.releaseSandbox(context);
            }
            pass.onLoopEnd?.();

            if (kodyRulesReuse && !kodyRulesReuse.reused) {
                const ruleFindings = kodyRulesCheckedCount(result);
                const headSha = reviewedHeadSha(context);
                const baseRef = reviewedBaseRef(context);
                if (ruleFindings !== undefined && headSha && baseRef) {
                    await this.kodyRulesReuse!.writeMark(context, {
                        headSha,
                        baseRef,
                        ruleFindings,
                    });
                }
            }

            // Snapshot linked-repo metadata after the review so clone status
            // (ready/failed) reflects what the agent actually used. When the
            // gate skips the pass we still record the decision for telemetry.
            if (linkedRepoAccess || gateMetadata) {
                const metadata: LinkedRepositoriesReviewMetadata =
                    linkedRepoAccess?.getMetadata() ?? {
                        configured:
                            context.codeReviewConfig?.linkedRepositories
                                ?.length ?? 0,
                        resolved: 0,
                        cloned: 0,
                        failed: 0,
                        warnings: [],
                        gate: gateMetadata,
                        repositories: [],
                    };
                context = this.updateContext(context, (draft) => {
                    draft.linkedRepositoriesMetadata = metadata;
                });
            }

            // Emit profile-driven warnings up here at the stage so they
            // surface even when the agent's overhead preflight throws
            // before its own emission points. These are decided
            // purely by the resolved profile — no PR-specific condition
            // needed. The agent will re-emit some of them when it runs;
            // dedupReviewWarnings folds the duplicates so the user sees
            // each kind once. Without this, a preflight-failed run only
            // shows 2 warnings (CALLGRAPH_DROPPED + HEAVY_PASSES_SKIPPED)
            // while a successful run on the same profile shows 4–5 —
            // confusing UX where the failure looks "less degraded" than
            // the success.
            //
            // The agent-only warnings (LOW_SIGNAL_FILES_DROPPED with
            // file count, DIFF_TRUNCATED with file names) are conditional
            // on real PR state and intentionally NOT emitted here — we
            // don't know yet whether the conditions apply.
            if (adaptiveProfile.skipHeavyPasses) {
                emitStageWarning('HEAVY_PASSES_SKIPPED');
            }
            if (adaptiveProfile.compactPrompt) {
                emitStageWarning('PROMPT_COMPACTED');
            }

            const durationMs = Date.now() - startTime;

            this.logger.debug({
                message: `[TIMING] AgentReviewStage completed for PR#${prNumber}: ${result.suggestions.length} suggestions in ${durationMs}ms`,
                context: this.stageName,
                metadata: {
                    prNumber,
                    suggestionsCount: result.suggestions.length,
                    agentResults: (result.agentResults ?? []).map((r) => ({
                        agent: r.agentName,
                        category: r.agentCategory,
                        replicaIndex: r.agentReplicaIndex,
                        replicaTotal: r.agentReplicaTotal,
                        suggestions: r.suggestions.length,
                        turns: r.turnsUsed,
                        durationMs: r.durationMs,
                    })),
                    durationMs,
                },
            });

            // Core agents supply the main review. Failures in Kody Rules
            // and custom agents are always partial.
            const CRITICAL_AGENTS = CATEGORY_AGENTS;
            const generalistCompletion = categoryAgentsCompletion(
                result,
                (error) =>
                    (
                        getClassification(error) ??
                        classifyLLMError(
                            error,
                            resolvedProvider(context, error),
                        )
                    ).friendlyMessage || ULTRA_RUN_GENERIC_FAILURE,
            );

            const failures = result.failures ?? [];
            const criticalFailures: typeof failures = [];

            // Classify against the provider that ANSWERED, not the one
            // resolved before the run. The friendly sentence names the
            // provider inline ("the key (openai) appears invalid"), so
            // classifying with the pre-run slot after a cascade puts one
            // provider in the prose and another in the facts line — the
            // same never-co-occurred pair, split across two fields.
            // A classification already attached by byok-model-wrapper is
            // anchored to the attempt that raised it, so it is preferred.
            const classifyFailure = (f: (typeof failures)[number]) =>
                getClassification(f.error) ??
                classifyLLMError(f.error, resolvedProvider(context, f.error));

            // Fulfilled tasks include auxiliary agents and reviewers that
            // stopped early or lost findings during verification.
            const completedPrimaryAgents = (result.agentResults ?? []).filter(
                (agent) =>
                    CRITICAL_AGENTS.has(agent.agentCategory) &&
                    agent.finishReason === 'stop' &&
                    !agent.hitHardLimit &&
                    !agent.discardedByVerifyError?.length,
            );

            for (const failure of failures) {
                const errorCategory = classifyFailure(failure).category;
                const orgOwnedKey = usesOrgOwnedKey(context, failure.error);
                // A sibling's review still counts when the org's credits run out.
                const partialQuotaFailure =
                    errorCategory === LlmErrorCategory.QUOTA_EXCEEDED &&
                    orgOwnedKey &&
                    completedPrimaryAgents.some(
                        (agent) => agent.agentCategory !== failure.agentName,
                    );
                const severity =
                    CRITICAL_AGENTS.has(failure.agentName) &&
                    !partialQuotaFailure
                        ? 'critical'
                        : 'partial';
                if (severity === 'critical') {
                    criticalFailures.push(failure);
                }

                context = this.updateContext(context, (draft) => {
                    if (!draft.errors) {
                        draft.errors = [];
                    }
                    draft.errors.push({
                        pipelineId: context.pipelineMetadata?.pipelineId,
                        stage: this.stageName,
                        substage: `agent:${failure.agentName}`,
                        error: failure.error,
                        severity,
                        metadata: {
                            agentName: failure.agentName,
                            category: failure.category,
                            errorCategory,
                            orgOwnedKey,
                            prNumber,
                        },
                    });
                });
            }

            // An agent that ran out of time or steps did NOT clear the code —
            // it stopped looking. Record it as 'partial' so auto-approve is
            // held back and the check lands on NEUTRAL: degraded, not clean.
            // 'partial' rather than 'critical' because the agent may still have
            // produced real findings before the ceiling; what we can't claim is
            // completeness. Core agents only — kody-rules is auxiliary and its
            // truncation shouldn't gate the whole review.
            for (const cut of result.incomplete || []) {
                if (!CRITICAL_AGENTS.has(cut.agentName) && !cut.customAgent) {
                    continue;
                }

                context = this.updateContext(context, (draft) => {
                    if (!draft.errors) {
                        draft.errors = [];
                    }
                    draft.errors.push({
                        pipelineId: context.pipelineMetadata?.pipelineId,
                        stage: this.stageName,
                        substage: `agent:${cut.agentName}`,
                        error: new Error(
                            cut.finishReason === 'truncated'
                                ? `Agent "${cut.agentName}" had its turn truncated by the model provider after ${cut.durationMs}ms — the review did not complete`
                                : cut.finishReason === 'no-result'
                                  ? `Agent "${cut.agentName}" ended after ${cut.durationMs}ms without submitting a result — the review did not complete`
                                  : `Agent "${cut.agentName}" ran out of steps after ${cut.durationMs}ms — the review did not complete`,
                        ),
                        severity: 'partial',
                        metadata: {
                            agentName: cut.agentName,
                            category: cut.category,
                            finishReason: cut.finishReason,
                            suggestionsFound: cut.suggestionsFound,
                            prNumber,
                        },
                    });
                });
            }

            // An agent whose verify call failed left findings nobody judged.
            // They were not published, so the review did not check everything
            // it found: 'partial', same as a cut-short agent (#2171).
            for (const gap of result.unverified || []) {
                if (!CRITICAL_AGENTS.has(gap.agentName) && !gap.customAgent) {
                    continue;
                }

                context = this.updateContext(context, (draft) => {
                    if (!draft.errors) {
                        draft.errors = [];
                    }
                    draft.errors.push({
                        pipelineId: context.pipelineMetadata?.pipelineId,
                        stage: this.stageName,
                        substage: `agent:${gap.agentName}`,
                        error: new Error(
                            `Agent "${gap.agentName}" could not verify ${gap.unverifiedCount} finding(s) — they were not posted and the review did not complete`,
                        ),
                        severity: 'partial',
                        metadata: {
                            agentName: gap.agentName,
                            category: gap.category,
                            unverifiedCount: gap.unverifiedCount,
                            prNumber,
                        },
                    });
                });
            }

            // Pick the best failure to surface to the user (used by the
            // end-review comment to interpolate the reason). Severity-based
            // bookkeeping already happened in the loop above — this only
            // chooses *which* failure's classification gets attached to the
            // context for the message. A critical agent with a mapped (non-
            // UNKNOWN) classification wins; fall back to any critical, then
            // any failure.
            if (failures.length > 0) {
                const ranked = (
                    criticalFailures.length > 0 ? criticalFailures : failures
                ).slice();
                ranked.sort((a, b) => {
                    // A partial run has no critical failure; the primary
                    // reviewer that did not run is the one the notice names,
                    // not an auxiliary agent (Kody Rules, a custom agent).
                    const aPrimary = CRITICAL_AGENTS.has(a.agentName);
                    const bPrimary = CRITICAL_AGENTS.has(b.agentName);
                    if (aPrimary !== bPrimary) return aPrimary ? -1 : 1;
                    const aMapped =
                        classifyFailure(a).category !==
                        LlmErrorCategory.UNKNOWN;
                    const bMapped =
                        classifyFailure(b).category !==
                        LlmErrorCategory.UNKNOWN;
                    if (aMapped === bMapped) return 0;
                    return aMapped ? -1 : 1;
                });
                const chosen = ranked[0];
                const classification = classifyFailure(chosen);

                context = this.updateContext(context, (draft) => {
                    draft.lastReviewError = {
                        category: classification.category,
                        provider:
                            classification.provider ??
                            resolvedProvider(context, chosen.error),
                        friendlyMessage: classification.friendlyMessage,
                        httpStatus: classification.httpStatus,
                        providerMessage: classification.providerMessage,
                        model: resolvedModel(context, chosen.error),
                        agentName: chosen.agentName,
                        occurredAt: new Date(),
                    };
                });

                this.logger.debug({
                    message: `[AGENT] Review failures: ${failures.length} (critical=${criticalFailures.length}, category=${classification.category})`,
                    context: this.stageName,
                    metadata: {
                        prNumber,
                        errorCategory: classification.category,
                        provider: classification.provider,
                        agentName: chosen.agentName,
                        failureCount: failures.length,
                        criticalCount: criticalFailures.length,
                    },
                });
            }

            // Surface adaptive-fit fidelity warnings (stage-level +
            // orchestrator-deduped per-agent) so the end-review PR comment
            // can render a collapsible "review fidelity reduced" section,
            // and so telemetry can roll up "how often does each kind fire".
            // Stage-level warnings (CALLGRAPH_DROPPED, HEAVY_PASSES_SKIPPED)
            // come from this stage's own decisions; orchestrator's
            // result.warnings come from the per-agent loops.
            // Dedup at the merge point — a stage-level CALLGRAPH_DROPPED
            // and an agent-level one for the same (model, window) fold
            // into a single bullet in the user-facing notice.
            const allWarnings = dedupReviewWarnings([
                // Recorded by earlier stages (e.g. a diff cut at the patch
                // line limit in FetchChangedFilesStage).
                ...(context.reviewWarnings ?? []),
                ...(context.customAgentClis?.warnings ?? []),
                ...stageWarnings,
                ...(result.warnings ?? []),
            ]);
            if (allWarnings.length > 0) {
                context = this.updateContext(context, (draft) => {
                    draft.reviewWarnings = allWarnings;
                });
                this.logger.log({
                    message: `[AGENT] Review fidelity warnings: ${allWarnings
                        .map((w) => w.kind)
                        .join(', ')}`,
                    context: this.stageName,
                    metadata: {
                        prNumber,
                        warningKinds: allWarnings.map((w) => w.kind),
                        warningCount: allWarnings.length,
                    },
                });
            }

            // Collect suggestions discarded by severity filter and verify
            const allDiscarded: Partial<CodeSuggestion>[] = [];
            for (const agentResult of result.agentResults ?? []) {
                if (agentResult.discardedBySeverity?.length) {
                    for (const s of agentResult.discardedBySeverity) {
                        allDiscarded.push({
                            ...s,
                            priorityStatus:
                                PriorityStatus.DISCARDED_BY_SEVERITY,
                            deliveryStatus: DeliveryStatus.NOT_SENT,
                        });
                    }
                }
                if (agentResult.discardedByVerify?.length) {
                    for (const s of agentResult.discardedByVerify) {
                        allDiscarded.push({
                            ...s,
                            priorityStatus:
                                PriorityStatus.DISCARDED_BY_SAFEGUARD,
                            deliveryStatus: DeliveryStatus.NOT_SENT,
                        });
                    }
                }
                if (agentResult.discardedByVerifyError?.length) {
                    for (const s of agentResult.discardedByVerifyError) {
                        allDiscarded.push({
                            ...s,
                            priorityStatus:
                                PriorityStatus.DISCARDED_BY_VERIFY_ERROR,
                            deliveryStatus: DeliveryStatus.NOT_SENT,
                        });
                    }
                }
            }

            // After the finder, in order: parse schema, anchoring, label
            // normalization (#1821). Then the dedup and the rest.
            const logIds = {
                organizationId: context.organizationAndTeamData?.organizationId,
                teamId: context.organizationAndTeamData?.teamId,
                prNumber,
            };
            const parsedSuggestions = this.discardUnparsedFindings(
                result.suggestions,
                allDiscarded,
                logIds,
            );

            const changedFilesByName = new Map(
                changedFiles.map((f) => [f.filename, f]),
            );
            // A custom agent's findings on an ignored file it names are held
            // to that file's hunks like any other.
            const anchoredSuggestions = this.anchorSuggestionsToDiff(
                parsedSuggestions,
                [...changedFiles, ...ignoredChangedFiles],
                context.codeReviewConfig?.kodyRules ?? [],
                allDiscarded,
                logIds,
                new Set(changedFiles.map((f) => f.filename)),
            );

            const validatedSuggestions = this.normalizeSuggestionLabels(
                anchoredSuggestions,
                reviewOptions,
                !!repoInstructions?.files?.length,
                allDiscarded,
                logIds,
            );

            // Verify/Discover removed — was hurting recall across all models.
            // Benchmark showed F1 drops of -5.7pp to -18.3pp with verify enabled.
            const reflectedSuggestions = validatedSuggestions;

            const {
                kodyRulesById,
                kodyRulesWithSeverity,
                severityNormalizedNonRules,
            } = this.normalizeSuggestionSeverities(
                reflectedSuggestions,
                context.codeReviewConfig?.kodyRules ?? [],
            );

            // Rule-pack findings join the non-rule stream so they dedupe
            // against the model's findings instead of arriving as a parallel
            // set of comments on the same lines. Their severity is already on
            // the v2 scale, so they skip normalizeSeverity.
            const analyzerSuggestions =
                scope === 'native'
                    ? []
                    : analyzerFindingsToSuggestions(
                          context.analyzerFindings ?? [],
                      );

            // #2097: what an earlier comment on this PR already raised is not
            // posted again. Runs on each occurrence, before the dedups below
            // fold several occurrences into one representative: judged after
            // them, a group was kept or dropped whole by whichever occurrence
            // had the longest text. Also before the severity and formatter
            // passes, so a repeat costs no further model call.
            throwIfPassAbandoned(pass);
            const repeatCheck = await this.dropRepeatsOnCitedCode(
                context,
                severityNormalizedNonRules,
                [...analyzerSuggestions, ...kodyRulesWithSeverity],
                [...changedFiles, ...ignoredChangedFiles],
                kodyRulesById,
                allDiscarded,
                telemetryMeta,
            );
            let severityNormalized = repeatCheck.kept;
            // A line-less rule finding is posted PR-level, with or without a
            // file, and its text is cited and linked below: the record keeps
            // the claim as the next round's repeat check will compare it.
            for (const s of severityNormalized) {
                if (
                    s.label === 'kody_rules' &&
                    !s.relevantLinesStart &&
                    s.suggestionContent
                ) {
                    s.repeatClaim = s.suggestionContent;
                }
            }

            // A custom agent's own severity floor and comment limit apply
            // whatever the team's filter is (#2172), and also before dedup:
            // a finding dropped after it had absorbed a native one would take
            // the native comment with it.
            if (customAgentsById.size > 0) {
                const belowAgentFloor = severityNormalized.filter(
                    (s) =>
                        customAgentSeverityVerdict(s, customAgentsById) ===
                        false,
                );
                if (belowAgentFloor.length) {
                    severityNormalized = severityNormalized.filter(
                        (s) => !belowAgentFloor.includes(s),
                    );
                    for (const s of belowAgentFloor) {
                        allDiscarded.push({
                            ...s,
                            priorityStatus:
                                PriorityStatus.DISCARDED_BY_SEVERITY,
                            deliveryStatus: DeliveryStatus.NOT_SENT,
                        });
                    }
                }
                const capped = capCustomAgentComments(
                    severityNormalized,
                    customAgentsById,
                );
                severityNormalized = capped.kept;
                allDiscarded.push(...capped.overflow);
            }

            throwIfPassAbandoned(pass);
            const dedup = await this.dedupSuggestionStreams(
                severityNormalized,
                prNumber,
                context,
                telemetryMeta,
            );
            let deduped = dedup.deduped;
            const dedupTrace = dedup.dedupTrace;
            // A custom agent's findings the dedup merged into another
            // comment, which posts in their place: neither posted as the
            // agent's nor dropped, so the outcome log counts them apart.
            const keptByDedup = new Set(deduped);
            const mergedInDedup = severityNormalized.filter(
                (s) => isCustomAgentFinding(s) && !keptByDedup.has(s),
            );

            // NOTE: Kody Rule link enrichment happens AFTER the content
            // formatter (see block further below). Doing it before would
            // let the formatter LLM strip or reword the link when it
            // collapses WHAT/WHY/HOW into natural prose.

            throwIfPassAbandoned(pass);
            deduped = await this.reclassifyAndFilterSeverity(
                deduped,
                context,
                allDiscarded,
                customAgentsById,
            );

            // Enrichment (#1821): the title, cited code and fix of each finder
            // suggestion still standing. After the severity step, so only what
            // reaches the team is enriched; before the title and the formatter,
            // which read what it writes.
            throwIfPassAbandoned(pass);
            deduped = await this.enrichFinderSuggestions(
                deduped,
                context,
                [...changedFiles, ...ignoredChangedFiles],
                telemetryMeta,
            );

            // The agent's fix policy (its floor and limit applied before dedup).
            if (customAgentsById.size > 0) {
                stripCustomAgentFixes(deduped, customAgentsById);
            }

            // The formatter shortens the body for people reading the PR; the
            // whole explanation is kept for the agent prompt and agent surfaces.
            for (const s of deduped) {
                s.fullExplanation = stripReviewScaffolding(
                    s.suggestionContent || '',
                );
            }

            // Every finding renders under a title: the model's summary, or the
            // first sentence of the body when the model left it out. Resolved
            // before formatting and shaping, so neither repeats it as the
            // body's opening. Not bounded yet: the formatter rewrites a title
            // over the ceiling, and formatAndShapeSuggestions bounds the rest.
            const titleCounts = {
                fromSummary: 0,
                fromBody: 0,
                overCeiling: 0,
                empty: 0,
            };
            for (const s of deduped) {
                const hadSummary = !!s.oneSentenceSummary?.trim();
                s.oneSentenceSummary = fullSuggestionTitle({
                    summary: s.oneSentenceSummary,
                    body: (
                        s.fullExplanation ||
                        s.suggestionContent ||
                        ''
                    ).replace(/```[\s\S]*?```/g, ' '),
                });
                if (!s.oneSentenceSummary) titleCounts.empty++;
                else if (hadSummary) titleCounts.fromSummary++;
                else titleCounts.fromBody++;
                if (s.oneSentenceSummary.length > MAX_TITLE_CHARS) {
                    titleCounts.overCeiling++;
                }
            }
            this.logger.log({
                message: `[AGENT] Titled ${deduped.length} suggestions (from summary ${titleCounts.fromSummary}, from body ${titleCounts.fromBody}, over the ceiling ${titleCounts.overCeiling}, empty ${titleCounts.empty})`,
                context: this.stageName,
                metadata: {
                    organizationAndTeamData: context.organizationAndTeamData,
                    prNumber: context.pullRequest?.number,
                    ...titleCounts,
                },
            });

            const savedGenerationMain =
                context.codeReviewConfig?.v2PromptOverrides?.generation?.main;
            const writingGuidelines =
                resolveWritingGuidelines(savedGenerationMain);

            // Clean up suggestion text: remove WHAT/WHY/HOW labels, merge into
            // natural prose, then give each comment the shape it needs
            // (format-and-shape-suggestions.ts, also run by evals/format).
            throwIfPassAbandoned(pass);
            const { formatted, formatTargets, formatError, shapeCounts } =
                await formatAndShapeSuggestions(deduped, {
                    writingGuidelines,
                    byokConfig: context.codeReviewConfig?.byokConfig,
                    languageResultPrompt:
                        context.codeReviewConfig?.languageResultPrompt,
                    organizationId:
                        context.organizationAndTeamData?.organizationId,
                    customAgentsById,
                });
            const formatLogMetadata = {
                organizationAndTeamData: context.organizationAndTeamData,
                prNumber: context.pullRequest?.number,
                formatted,
                formatTargets,
            };
            if (formatError !== undefined) {
                this.logger.warn({
                    message: `[AGENT] Content formatting failed, keeping original text: ${formatError instanceof Error ? formatError.message : String(formatError)}`,
                    context: this.stageName,
                    metadata: formatLogMetadata,
                });
            } else {
                this.logger.log({
                    message: `[AGENT] Formatted ${formatted}/${formatTargets} suggestion contents`,
                    context: this.stageName,
                    metadata: formatLogMetadata,
                });
            }
            this.logger.log({
                message: `[AGENT] Shaped ${shapeCounts.shaped} suggestion bodies (fences removed ${shapeCounts.removedFences}, title repeat dropped ${shapeCounts.droppedTitleRepeat}, capped ${shapeCounts.capped}, titles rewritten ${shapeCounts.titleRewritten}, titles cut ${shapeCounts.titleCut})`,
                context: this.stageName,
                metadata: {
                    organizationAndTeamData: context.organizationAndTeamData,
                    prNumber: context.pullRequest?.number,
                    ...shapeCounts,
                    writingGuidelines: writingGuidelines.isCustom
                        ? 'custom'
                        : savedGenerationMain
                          ? 'saved-default'
                          : 'default',
                },
            });

            // Publication gate (issue #1833): four weeks of production
            // thumbs-down showed 38% had no usable fix — empty, identical to
            // existingCode, or syntactically truncated. A correct diagnosis
            // with a broken "fix" reads as OUR mistake, not a miss. (Prose-
            // only detection was tried and removed — see is-usable-fix.ts's
            // header: no regex reliably tells English apart from code.)
            // Rather than dropping the whole finding, strip the unusable
            // improvedCode and publish as a plain comment: the renderer
            // already omits the code block when improvedCode is empty
            // (github.service.ts's `codeBlock = improvedCode ? ... : ''`),
            // the same path PR-level Kody Rule findings with no existingCode
            // already use. Runs AFTER the content formatter (which never
            // touches improvedCode, only suggestionContent/llmPrompt) and
            // BEFORE the Kody Rule link enrichment.
            {
                const badFixCounts: Partial<Record<BadFixReason, number>> = {};
                for (const s of deduped) {
                    // The enrichment chose no code: not an unusable fix.
                    if (s.fixStatus && s.fixStatus !== 'local') {
                        continue;
                    }
                    // Its enrichment call failed: no fix was proposed, and
                    // the finding posts as a plain comment.
                    if (!s.fixStatus && isFinderSuggestion(s)) {
                        continue;
                    }
                    const reason = checkFix(
                        s.existingCode,
                        s.improvedCode,
                        s.language,
                    );
                    if (!reason) {
                        continue;
                    }
                    badFixCounts[reason] = (badFixCounts[reason] ?? 0) + 1;
                    s.improvedCode = '';
                    if (s.fixStatus === 'local') {
                        s.fixStatus = REJECTED_FIX_STATUS;
                    }
                }
                const totalBadFix = Object.values(badFixCounts).reduce(
                    (sum: number, n) => sum + (n ?? 0),
                    0,
                );
                if (totalBadFix > 0) {
                    this.logger.log({
                        message: `[AGENT] Downgraded ${totalBadFix} suggestion(s) with unusable improvedCode to plain comments`,
                        context: this.stageName,
                        metadata: {
                            prNumber,
                            organizationId:
                                context.organizationAndTeamData?.organizationId,
                            ...badFixCounts,
                        },
                    });
                    context = this.updateContext(context, (draft) => {
                        draft.reviewWarnings = dedupReviewWarnings([
                            ...(draft.reviewWarnings ?? []),
                            buildBadFixDowngradedWarning({
                                count: totalBadFix,
                                modelName: getModelName(
                                    context.codeReviewConfig?.byokConfig,
                                ),
                                agentName: 'agent-review',
                            }),
                        ]);
                    });
                }
            }

            // The CLI output that names a custom agent finding's file and the
            // team rule it applies, after formatting so the rewrite cannot
            // paraphrase or drop them (#2172).
            const knowledgeSources = reviewKnowledge.sources;
            const ruleSources = knowledgeSources?.length
                ? {
                      sources: knowledgeSources,
                      platform: context.platformType,
                      // Unknown visibility counts as public.
                      reviewedIsPublic:
                          reviewKnowledge.reviewedRepository?.visibility !==
                          'private',
                  }
                : undefined;
            for (const s of deduped) {
                const citation = findingCitation(s, cliRuns, ruleSources);
                if (!citation) continue;
                s.suggestionContent = `${s.suggestionContent || ''}${citation}`;
                s.fullExplanation = `${s.fullExplanation || ''}${citation}`;
            }

            // Render merged locations after formatting so rewrites cannot drop them.
            for (const s of deduped) {
                const otherLocations = otherLocationsToRender(s);
                if (!otherLocations?.length) {
                    continue;
                }
                const locationsList = otherLocations
                    .map((loc) => `- \`${loc}\``)
                    .join('\n');
                const otherLocationsSection = `\n\n${OTHER_LOCATIONS_HEADING}\n${locationsList}`;
                s.suggestionContent = `${s.suggestionContent}${otherLocationsSection}`;
                // llmPrompt is built from fullExplanation below; without the
                // list an agent working from the prompt fixes only the kept
                // location.
                s.fullExplanation = `${s.fullExplanation || ''}${otherLocationsSection}`;
                this.logger.log({
                    message: '[AGENT] Rendered merged finding locations',
                    context: this.stageName,
                    metadata: {
                        prNumber,
                        organizationId:
                            context.organizationAndTeamData?.organizationId,
                        locationCount: otherLocations.length,
                        isKodyRule: s.label === 'kody_rules',
                    },
                });
            }

            // Enrich kody_rules suggestions with markdown links to the rule
            // page. Runs AFTER the content formatter so the formatter LLM
            // cannot drop the "Kody rule violation: ..." appendix while
            // rewriting prose (observed with gemini-3-flash-preview on
            // short PR-level findings).
            const baseUrl = process.env.API_USER_INVITE_BASE_URL || '';
            for (const s of deduped) {
                if (s.label !== 'kody_rules' || !s.brokenKodyRulesIds?.[0]) {
                    continue;
                }
                const ruleId = s.brokenKodyRulesIds[0];
                const rule = kodyRulesById.get(ruleId);
                if (!rule?.title) {
                    continue;
                }

                const ruleLink = buildKodyRuleLink(
                    baseUrl,
                    ruleId,
                    rule,
                    context.organizationAndTeamData,
                );
                const escapedTitle = rule.title.replace(
                    /([[\]\\`*_{}()#+\-.!])/g,
                    '\\$1',
                );
                const markdownLink = `[${escapedTitle}](${ruleLink})`;

                // The same link goes in the body and in the full explanation,
                // which the prompt and the agent surfaces read. Each text links
                // the rule title where it names it, or gains a link line.
                const withRuleLink = (text: string): string => {
                    if (text.includes(ruleLink)) return text;
                    return text.includes(rule.title)
                        ? text.replace(rule.title, markdownLink)
                        : `${text}\n\nKody rule violation: ${markdownLink}`;
                };
                s.suggestionContent = withRuleLink(s.suggestionContent || '');
                if (s.fullExplanation) {
                    s.fullExplanation = withRuleLink(s.fullExplanation);
                }
            }

            // llmPrompt feeds the "Prompt for LLM" block, the consolidated
            // @agentPrompt and validate-suggestions' fixer instruction, so it
            // carries the title and the whole explanation, not the short body.
            for (const s of deduped) {
                if (s.fullExplanation) {
                    s.llmPrompt = s.oneSentenceSummary
                        ? `${s.oneSentenceSummary}\n\n${s.fullExplanation}`
                        : s.fullExplanation;
                }
            }

            // #2039/#2020: a finding that revises, reverses or exists because
            // of an earlier Kody suggestion on this PR says so, in a line the
            // formatter never sees (same reason as the rule link above).
            applyRevisionLinks(deduped, repeatCheck.history);

            if (pass.collect) {
                pass.collect({
                    findings: deduped,
                    discarded: allDiscarded,
                    customAgentRuns: result.customAgentRuns,
                    mergedInDedup,
                    dedupTrace,
                    completion: generalistCompletion,
                });
                return context;
            }

            const reviewed = this.updateContext(context, (draft) => {
                draft.mainReviewCompleted =
                    scope === 'all' &&
                    generalistCompletion.completed &&
                    completedPrimaryAgents.length > 0 &&
                    !result.incomplete?.length &&
                    !result.unverified?.length &&
                    !result.failures?.length;
            });
            return this.publishFindings(reviewed, {
                deduped,
                allDiscarded,
                customAgentsById,
                customAgentRuns: result.customAgentRuns,
                mergedInDedup,
                dedupTrace,
                changedFiles,
                prNumber,
            });
        } catch (error) {
            // Left behind by its caller: nothing it would report is read.
            if (error instanceof PassAbandonedError) return context;
            const durationMs = Date.now() - startTime;
            // Terminal BYOK (suspended key / no credit) → warn: user's provider
            // config, not a Kodus fault. Real fault stays error.
            this.logger[llmErrorLogLevel(error)]({
                message: `[AGENT] Agent review failed for PR#${prNumber} after ${durationMs}ms, continuing with empty results`,
                context: this.stageName,
                error,
                metadata: {
                    prNumber,
                    durationMs,
                    organizationAndTeamData: context.organizationAndTeamData,
                },
            });

            const stageError =
                error instanceof Error ? error : new Error(String(error));
            const classification =
                getClassification(stageError) ??
                classifyLLMError(
                    stageError,
                    resolvedProvider(context, stageError),
                );
            pass.collect?.({
                findings: [],
                discarded: [],
                mergedInDedup: [],
                completion: {
                    completed: false,
                    failureReason:
                        classification.friendlyMessage ||
                        ULTRA_RUN_GENERIC_FAILURE,
                },
            });

            // Keep going so the end-review comment still gets posted and the
            // check still finalizes — but record the failure as CRITICAL. This
            // catch used to return empty results silently, which downstream
            // read as "the agent found nothing", auto-approving the PR and
            // reporting SUCCESS on a review that never happened (#1568). The
            // per-agent failures the orchestrator reports are recorded above;
            // this covers everything that throws before or after that point.
            return this.updateContext(context, (draft) => {
                draft.fileAnalysisResults = [];
                if (!draft.errors) {
                    draft.errors = [];
                }
                draft.errors.push({
                    pipelineId: context.pipelineMetadata?.pipelineId,
                    stage: this.stageName,
                    error: stageError,
                    // An Ultra review's Kody Rules and custom agents failing
                    // leave the models' review standing.
                    severity: scope === 'auxiliary' ? 'partial' : 'critical',
                    metadata: {
                        prNumber,
                        durationMs,
                        errorCategory: classification.category,
                        orgOwnedKey: usesOrgOwnedKey(context, stageError),
                    },
                });

                if (!draft.lastReviewError) {
                    draft.lastReviewError = {
                        category: classification.category,
                        provider:
                            classification.provider ??
                            resolvedProvider(context, stageError),
                        friendlyMessage: classification.friendlyMessage,
                        httpStatus: classification.httpStatus,
                        providerMessage: classification.providerMessage,
                        model: resolvedModel(context, stageError),
                        occurredAt: new Date(),
                    };
                }
            });
        }
    }

    /**
     * GitLab discards a finding whose comment span holds no added line, and a
     * removal-only hunk has none, so a finding about the lines a change
     * removed was lost without a trace. Those findings are delivered as an MR
     * comment citing file:line instead (#2941). A finding on unchanged code
     * with no removal next to it is still discarded.
     */
    private findingsRoutedByRemoval(
        context: CodeReviewPipelineContext,
        findings: Partial<CodeSuggestion>[],
        changedFilesByName: Map<string, FileChange>,
        prNumber: number,
    ): Set<Partial<CodeSuggestion>> {
        const routed = new Set<Partial<CodeSuggestion>>();
        if (context.platformType !== PlatformType.GITLAB) {
            return routed;
        }

        for (const s of findings) {
            const patch = s.relevantFile
                ? changedFilesByName.get(s.relevantFile)?.patch
                : undefined;
            if (!patch || !(s.relevantLinesStart > 0)) continue;

            // Same reduced span CreateFileCommentsStage resolves, so both
            // stages agree on what would be discarded.
            const spanStart = calculateCommentStartLine(s);
            const spanEnd = calculateCommentEndLine(s);
            if (typeof spanEnd !== 'number') continue;
            if (
                resolveAddedLineAnchor(patch, s.relevantFile, {
                    startLine: spanStart,
                    line: spanEnd,
                })
            ) {
                continue;
            }

            const { start, end } = normalizeLines(s);
            if (typeof start !== 'number' || typeof end !== 'number') continue;
            if (!touchesRemovedLine(patch, { start, end })) continue;

            routed.add(s);
            this.logger.log({
                message: `[AGENT] Finding for ${s.relevantFile}: comment span ${spanStart ?? spanEnd}-${spanEnd} holds no added line and lines ${start}-${end} touch removed lines — delivering it as a PR-level comment (GitLab)`,
                context: this.stageName,
                metadata: {
                    organizationId:
                        context.organizationAndTeamData?.organizationId,
                    teamId: context.organizationAndTeamData?.teamId,
                    prNumber,
                    relevantFile: s.relevantFile,
                    commentSpan: [spanStart ?? spanEnd, spanEnd],
                    findingLines: [start, end],
                },
            });
        }

        return routed;
    }

    /**
     * Posts the review's findings: a PR-level comment for what has no line in
     * the diff, a line comment for the rest, and every discarded finding kept
     * for the record. The last step of a review pass, and of an Ultra review
     * once its models' findings are merged.
     */
    private publishFindings(
        context: CodeReviewPipelineContext,
        input: {
            deduped: Partial<CodeSuggestion>[];
            allDiscarded: Partial<CodeSuggestion>[];
            customAgentsById: CustomAgentsById;
            customAgentRuns: OrchestratorOutput['customAgentRuns'];
            mergedInDedup: Partial<CodeSuggestion>[];
            dedupTrace: DedupTraceSummary;
            changedFiles: FileChange[];
            prNumber: number;
        },
    ): CodeReviewPipelineContext {
        const {
            allDiscarded,
            customAgentsById,
            customAgentRuns,
            mergedInDedup,
            dedupTrace,
            changedFiles,
            prNumber,
        } = input;
        let deduped = input.deduped;
        const changedFilesByName = new Map(
            changedFiles.map((f) => [f.filename, f]),
        );
        // Separate PR-level kody rules (no anchor) from file-level suggestions.
        // PR-level suggestions go to validSuggestionsByPR → CreatePrLevelCommentsStage.
        // A file-anchored finding takes the same route: it is about the
        // file, so there is no line in the diff to hang it on.
        // A missing relevantFile alone already means it can't be anchored
        // to a diff position — a lone relevantLinesStart with no
        // relevantFile used to fall through to file-level grouping keyed
        // on '', which never matches a real changed file and silently
        // dropped the finding as DISCARDED_BY_CODE_DIFF.
        //
        // A relevantFile that names a file THIS PR TOUCHES but carries no
        // line also can't be anchored: calculateCommentStartLine (in
        // comment-builder.utils.ts) returns undefined for a missing
        // relevantLinesStart, and create-file-comments.stage.ts posts the
        // comment anyway with start_line/line both undefined — a broken
        // inline comment, not a discard. Route it PR-level instead, same
        // as the no-file case.
        //
        // A relevantFile naming a file OUTSIDE this PR must NOT take this
        // branch even with no line citation: it still needs to go through
        // the file-level branch below so the `changedFiles` guard discards
        // it (KRC-20) instead of leaking out as an unanchored PR-level
        // comment. `changedFilesByName` (built above for the diff-snap
        // step) tells the two cases apart.
        //
        // A file the PR carries without a patch has no hunk to anchor a
        // line comment to, and GitHub answers 422 on every attempt. Two
        // shapes reach this. A diff the host withheld ("diff is too
        // large") is the first: the analyzers read such a file from a hunk
        // they recovered, so a lockfile advisory would never reach the PR.
        // A file moved without a content change is the second: a 100%
        // similarity rename has no hunks at all, and the host rejects the
        // comment with "could not be resolved". A patch can also be there
        // and still hold no hunk: GitLab sends "Binary files ... differ"
        // for a binary rename, and a mode-only change comes as `modified`
        // with an empty patch (the GitHub adapter turns GitHub's missing
        // patch on a file with no changed line into an empty one).
        // Route those PR-level, citing file:line, whoever found it. A plain
        // edit with no patch at all is only withheld (analyzers alone).
        const allChanges = [
            ...changedFiles,
            ...(context.ignoredFileChanges ?? []),
        ];
        const withheldDiffs = new Set(
            allChanges
                .filter((f) => f.filename && !f.patch)
                .map((f) => f.filename),
        );
        const withoutHunks = new Set(
            allChanges
                .filter((f) =>
                    !f.filename
                        ? false
                        : typeof f.patch === 'string'
                          ? !/^@@ /m.test(f.patch)
                          : ['renamed', 'copied', 'changed'].includes(f.status),
                )
                .map((f) => f.filename),
        );
        const isPrLevelSuggestion = (s: Partial<CodeSuggestion>): boolean =>
            removalRouted.has(s) ||
            (!!s.relevantFile &&
                (withoutHunks.has(s.relevantFile) ||
                    (isAnalyzerSuggestion(s) &&
                        withheldDiffs.has(s.relevantFile)))) ||
            (s.label === 'kody_rules' &&
                (!s.relevantFile ||
                    s.fileAnchored === true ||
                    (!s.relevantLinesStart &&
                        changedFilesByName.has(s.relevantFile))));
        // Agents set to `single-comment` publish one PR-level comment
        // gathering their findings instead of inline comments (#2172).
        const singleComments = collectSingleComments(deduped, customAgentsById);
        deduped = singleComments.inline;
        const removalRouted = this.findingsRoutedByRemoval(
            context,
            deduped,
            changedFilesByName,
            prNumber,
        );
        const customAgentSummaries = summarizeCustomAgentRuns(
            customAgentRuns,
            [...deduped, ...singleComments.grouped],
            {
                agents: context.codeReviewConfig?.customAgents ?? [],
                ignoredFiles: context.ignoredFiles ?? [],
                // Deleted files sit in ignoredFiles too; the ignored
                // changes hold only the files the ignore paths matched.
                removedFiles: (context.ignoredFiles ?? []).filter(
                    (f) =>
                        !(context.ignoredFileChanges ?? []).some(
                            (c) => c.filename === f,
                        ),
                ),
            },
        );
        this.logCustomAgentOutcome(
            context,
            customAgentSummaries,
            allDiscarded,
            mergedInDedup,
        );
        this.recordCustomAgentRuns(context, customAgentSummaries);
        const prLevelSuggestions = deduped.filter(isPrLevelSuggestion);
        const fileLevelSuggestions = deduped.filter(
            (s) => !isPrLevelSuggestion(s),
        );

        // Sort file-level suggestions: kody_rules first, then by severity
        // (critical > high > medium > low).
        const severityOrder: Record<string, number> = {
            critical: 0,
            high: 1,
            medium: 2,
            low: 3,
        };
        fileLevelSuggestions.sort((a, b) => {
            // kody_rules always first within the same file
            const aIsRule = a.label === 'kody_rules' ? 0 : 1;
            const bIsRule = b.label === 'kody_rules' ? 0 : 1;
            if (aIsRule !== bIsRule) {
                return aIsRule - bIsRule;
            }
            // Then by severity
            const aSeverity = severityOrder[this.normalizeSeverity(a.severity)];
            const bSeverity = severityOrder[this.normalizeSeverity(b.severity)];
            return aSeverity - bSeverity;
        });

        return this.updateContext(context, (draft) => {
            const byFile = new Map<string, Partial<CodeSuggestion>[]>();
            for (const s of fileLevelSuggestions) {
                const file = s.relevantFile || '';
                if (!byFile.has(file)) {
                    byFile.set(file, []);
                }
                byFile.get(file)!.push(s);
            }

            // Build the full set of files we need to emit into
            // `fileAnalysisResults` — one entry per file that has
            // EITHER a valid suggestion OR a discarded-by-safeguard
            // suggestion. Previously we only iterated `byFile`, which
            // meant files where every suggestion was discarded never
            // reached `CreateFileCommentsStage` and the fallback
            // comments for those files silently disappeared from the
            // review.
            const discardedByFile = new Map<
                string,
                Partial<CodeSuggestion>[]
            >();
            for (const s of allDiscarded) {
                const file = s.relevantFile || '';
                if (!file) continue;
                if (!discardedByFile.has(file)) {
                    discardedByFile.set(file, []);
                }
                discardedByFile.get(file)!.push(s);
            }

            const allAffectedFiles = new Set<string>([
                ...byFile.keys(),
                ...discardedByFile.keys(),
            ]);

            // Keyed once rather than scanned per file: this loop runs over
            // every affected file and both lists can be large on a wide PR.
            const changedByName = new Map(
                changedFiles.map((f) => [f.filename, f]),
            );
            const ignoredByName = new Map(
                (context.ignoredFileChanges ?? []).map((f) => [f.filename, f]),
            );

            draft.fileAnalysisResults = [];
            for (const filename of allAffectedFiles) {
                const suggestions = byFile.get(filename) ?? [];
                // Analyzer findings legitimately land on files the review
                // itself ignores — a lockfile is the common case, since
                // ignorePaths hides it from the reviewer while the
                // dependency scan still has to report what it introduces.
                // Resolving only against changedFiles discarded those.
                const file =
                    changedByName.get(filename) ?? ignoredByName.get(filename);
                if (file) {
                    draft.fileAnalysisResults.push({
                        validSuggestionsToAnalyze: suggestions,
                        discardedSuggestionsBySafeGuard:
                            discardedByFile.get(filename) ?? [],
                        file,
                    });
                } else if (suggestions.length > 0) {
                    // Silent drop guard: the agent produced a finding
                    // for a file that isn't in changedFiles (path
                    // mismatch, filtered-out test/doc, rename, etc.).
                    // Previously these disappeared with no trace —
                    // now we track them as DISCARDED_BY_CODE_DIFF so
                    // the suggestion still reaches Mongo and can be
                    // reconciled later.
                    this.logger.warn({
                        message: `[AGENT] ${suggestions.length} suggestion(s) dropped — relevantFile "${filename}" not found in changedFiles`,
                        context: this.stageName,
                        metadata: {
                            prNumber,
                            filename,
                            suggestionsCount: suggestions.length,
                            availableFilesSample: changedFiles
                                .slice(0, 10)
                                .map((f) => f.filename),
                        },
                    });
                    for (const s of suggestions) {
                        allDiscarded.push({
                            ...s,
                            priorityStatus:
                                PriorityStatus.DISCARDED_BY_CODE_DIFF,
                            deliveryStatus: DeliveryStatus.NOT_SENT,
                        });
                    }
                }
                // Files with only discarded suggestions AND no match in
                // changedFiles are silently ignored — they can't
                // produce a valid comment anchor either way.
            }

            // PR-level kody rules go to validSuggestionsByPR for CreatePrLevelCommentsStage
            if (prLevelSuggestions.length > 0) {
                if (!draft.validSuggestionsByPR) {
                    draft.validSuggestionsByPR = [];
                }
                // An analyzer body opens with its own title, which the
                // PR-level comment already shows as its heading, and
                // continues with a list that cannot follow a dash.
                const withoutTitle = (text: string, title?: string) =>
                    title && text.startsWith(title)
                        ? text.slice(title.length).replace(/^[.:]?\s*/, '')
                        : text;
                const cite = (
                    s: Partial<CodeSuggestion>,
                    text: string,
                ): string => {
                    // A negative line is a model's "no line", not a place.
                    const where =
                        s.relevantLinesStart > 0
                            ? `\`${s.relevantFile}:${s.relevantLinesStart}\``
                            : `\`${s.relevantFile}\``;
                    return isAnalyzerSuggestion(s)
                        ? `${where}\n\n${withoutTitle(text, s.oneSentenceSummary)}`
                        : `${where} — ${text}`;
                };
                draft.validSuggestionsByPR.push(
                    ...prLevelSuggestions.map((s) => ({
                        id: crypto.randomUUID(),
                        // Kept on the record, not only in the text: the
                        // repeat check of the next round compares a finding
                        // with the comments on the same file (#2420).
                        ...(s.relevantFile && { relevantFile: s.relevantFile }),
                        ...(s.repeatClaim && { repeatClaim: s.repeatClaim }),
                        ...(s.repeatClaims && {
                            repeatClaims: s.repeatClaims,
                        }),
                        // Any finding that named a file has to say WHERE,
                        // since a PR-level comment carries no anchor of
                        // its own — true whether it's fileAnchored
                        // (explicitly out-of-hunk) or just missing a
                        // line. Cite a line only when one is real
                        // (`!s.relevantLinesStart`, same falsy check
                        // `isPrLevelSuggestion` uses above): fabricating
                        // `:1` for a finding that has no line — the
                        // empty/unparseable-patch case — would point at
                        // a line that need not exist in the diff at all.
                        suggestionContent: s.relevantFile
                            ? cite(s, s.suggestionContent || '')
                            : s.suggestionContent || '',
                        oneSentenceSummary: s.oneSentenceSummary || '',
                        fullExplanation: s.relevantFile
                            ? cite(
                                  s,
                                  s.fullExplanation ||
                                      s.suggestionContent ||
                                      '',
                              )
                            : s.fullExplanation,
                        label: (s.label as any) || 'kody_rules',
                        severity: this.normalizeSeverity(
                            s.severity,
                        ) as SeverityLevel,
                        brokenKodyRulesIds: s.brokenKodyRulesIds,
                        // A custom agent's finding keeps its agent: the
                        // comment's tag, the agent's status line and its
                        // decision history all read it from here.
                        ...(s.customAgent && { customAgent: s.customAgent }),
                        deliveryStatus: DeliveryStatus.NOT_SENT,
                    })),
                );
            }

            if (singleComments.prLevel.length > 0) {
                if (!draft.validSuggestionsByPR) {
                    draft.validSuggestionsByPR = [];
                }
                draft.validSuggestionsByPR.push(...singleComments.prLevel);
                draft.singleCommentFindings = singleComments.grouped;
            }

            draft.dedupTrace = dedupTrace;
            // File-level only: CreateFileCommentsStage posts every entry as
            // a line comment, and the PR-level ones are already delivered
            // through validSuggestionsByPR above.
            draft.validSuggestions = fileLevelSuggestions;
            draft.discardedSuggestions = allDiscarded;
        });
    }

    /**
     * Deduplicate Kody Rules findings by ruleUuid.
     *
     * For each rule:
     *   - If it's PR-level (no relevantFile): keep a single finding — a
     *     PR-level rule is either violated or not, multiple comments on
     *     the same PR-level rule are always duplicates.
     *   - If it's file-level: keep the most detailed finding (longest
     *     suggestionContent) and append an "Also found in:" list with
     *     the other `file:lineStart-lineEnd` locations, mirroring the
     *     merge style used by deduplicateSuggestions for non-kody
     *     findings. The team sees one comment per rule, but still knows
     *     every place the rule was violated.
     *
     * Findings without a ruleUuid are passed through unchanged (they
     * should have been filtered earlier by the base agent guard, but we
     * stay defensive).
     */
    /**
     * The agents' findings placed on the diff: lines snapped to a changed hunk,
     * a file-anchored Kody Rule finding outside every hunk kept for a PR-level
     * comment, any other finding outside every hunk dropped into `allDiscarded`.
     * Called by executeStage; the anchoring evals call it too.
     */
    private anchorSuggestionsToDiff(
        suggestions: Partial<CodeSuggestion>[],
        changedFiles: FileChange[],
        kodyRules: Partial<IKodyRule>[],
        allDiscarded: Partial<CodeSuggestion>[],
        /** The review's ids, on every log line. */
        logMeta: {
            organizationId?: string;
            teamId?: string;
            prNumber?: number;
        } = {},
        /**
         * Files this PR changes, without the ignored ones. Only these reach the
         * PR-level routing below, so only these may skip the diff snap.
         */
        prChangedFileNames: ReadonlySet<string> = new Set(),
    ): Partial<CodeSuggestion>[] {
        // Snap suggestion line numbers to valid diff ranges before passing downstream.
        // GitHub rejects inline comments on lines that aren't part of the diff.
        // A finding whose cited lines don't overlap ANY changed hunk is dropped
        // (snapLinesToDiff returns null) rather than clamped onto an unrelated
        // changed line — clamping was re-anchoring comments about UNCHANGED code
        // onto the diff and shipping them as false positives.
        const changedFilesByName = new Map(
            changedFiles.map((f) => [f.filename, f]),
        );
        const isFileAnchored = fileAnchoredFindingPredicate(kodyRules);
        const validatedSuggestions = suggestions
            .map((s) => {
                const file = changedFilesByName.get(s.relevantFile);
                // A finding on a file this PR does not change has no hunk to
                // overlap; the delivery guard would drop it after the dedup and
                // the severity calls, so it goes now. Kody Rules keep their own
                // routing (PR-level and file-anchored comments).
                if (!file && s.label !== 'kody_rules') {
                    this.logger.log({
                        message: `[AGENT] Dropped suggestion for ${s.relevantFile}: the file is not changed by this PR`,
                        context: this.stageName,
                        metadata: { ...logMeta, relevantFile: s.relevantFile },
                    });
                    allDiscarded.push({
                        ...s,
                        priorityStatus: PriorityStatus.DISCARDED_BY_CODE_DIFF,
                        deliveryStatus: DeliveryStatus.NOT_SENT,
                    });
                    return null;
                }
                if (!file) return s;

                // A Kody Rule finding that names a file this PR changes without
                // citing lines is a PR-level finding by intent — see
                // `isPrLevelSuggestion` below. Snapping it to the file's first
                // hunk here turned a rule about the PR itself into an inline
                // comment on an unrelated changed line (#2420). The snap is
                // kept for ignored files: they never reach that routing map,
                // so leaving them line-less would produce a broken inline
                // comment instead of a PR-level one.
                if (
                    s.label === 'kody_rules' &&
                    !s.relevantLinesStart &&
                    prChangedFileNames.has(s.relevantFile)
                ) {
                    return s;
                }

                const validRanges = extractValidDiffLines(file.patch);
                const snapped = snapLinesToDiff(s, validRanges);
                if (snapped === null) {
                    if (isFileAnchored(s)) {
                        this.logger.log({
                            message: `[AGENT] File-anchored finding for ${s.relevantFile}: lines ${s.relevantLinesStart}-${s.relevantLinesEnd} sit outside every hunk, but the rule declared it needs context beyond the diff — delivering it as a PR-level comment`,
                            context: this.stageName,
                            metadata: {
                                ...logMeta,
                                relevantFile: s.relevantFile,
                            },
                        });
                        return { ...s, fileAnchored: true };
                    }
                    this.logger.log({
                        message: `[AGENT] Dropped out-of-diff suggestion for ${s.relevantFile}: lines ${s.relevantLinesStart}-${s.relevantLinesEnd} do not overlap any changed hunk`,
                        context: this.stageName,
                        metadata: { ...logMeta, relevantFile: s.relevantFile },
                    });
                    allDiscarded.push({
                        ...s,
                        priorityStatus: PriorityStatus.DISCARDED_BY_CODE_DIFF,
                        deliveryStatus: DeliveryStatus.NOT_SENT,
                    });
                    return null;
                }
                if (
                    snapped.relevantLinesStart !== s.relevantLinesStart ||
                    snapped.relevantLinesEnd !== s.relevantLinesEnd
                ) {
                    this.logger.log({
                        message: `[AGENT] Snapped lines for ${s.relevantFile}: ${s.relevantLinesStart}-${s.relevantLinesEnd} → ${snapped.relevantLinesStart}-${snapped.relevantLinesEnd}`,
                        context: this.stageName,
                        metadata: { ...logMeta, relevantFile: s.relevantFile },
                    });
                }
                return snapped;
            })
            .filter((s): s is Partial<CodeSuggestion> => s !== null);
        return validatedSuggestions;
    }

    /**
     * Parse schema (#1821): a finder suggestion without the five lean fields
     * is discarded into `allDiscarded`, before anchoring, so every suggestion
     * anchored has a file and lines. The mapper already gave it the lean shape
     * (finding-mapper.ts, leanOutput). Custom agents write the full finding and
     * keep main's anchoring: one without lines snaps to the first hunk.
     * Returns what goes on to anchoring, Kody Rules last.
     */
    private discardUnparsedFindings(
        suggestions: Partial<CodeSuggestion>[],
        allDiscarded: Partial<CodeSuggestion>[],
        /** The review's ids, on every log line. */
        logMeta: {
            organizationId?: string;
            teamId?: string;
            prNumber?: number;
        },
    ): Partial<CodeSuggestion>[] {
        const finderSuggestions = suggestions.filter(isFinderSuggestion);
        const parsed = parseFinderSchema(
            finderSuggestions as Array<Record<string, unknown>>,
        );
        const parseDiscarded = new Set(parsed.discarded.map((d) => d.index));
        for (const d of parsed.discarded) {
            allDiscarded.push({
                ...finderSuggestions[d.index],
                priorityStatus: PriorityStatus.DISCARDED_BY_SCHEMA,
                deliveryStatus: DeliveryStatus.NOT_SENT,
            });
        }
        if (parsed.discarded.length > 0) {
            this.logger.warn({
                message: `[PARSE-SCHEMA] PR#${logMeta.prNumber}: discarded ${parsed.discarded.length} finder suggestions missing lean fields`,
                context: this.stageName,
                metadata: { ...logMeta, discarded: parsed.discarded },
            });
        }
        const discardedByParse = new Set(
            finderSuggestions.filter((_, i) => parseDiscarded.has(i)),
        );
        return [
            ...suggestions.filter(
                (s) => s.label !== 'kody_rules' && !discardedByParse.has(s),
            ),
            ...suggestions.filter((s) => s.label === 'kody_rules'),
        ];
    }

    /**
     * Label normalization (#1821): a label off the list becomes `bug`, and a
     * label the team turned off is discarded into `allDiscarded`, never moved
     * to one that is on. Kody Rules and custom agents answer to their own
     * config.
     */
    private normalizeSuggestionLabels(
        suggestions: Partial<CodeSuggestion>[],
        reviewOptions: ReturnType<
            typeof resolveAgentReviewSettings
        >['reviewOptions'],
        hasRepoInstructions: boolean,
        allDiscarded: Partial<CodeSuggestion>[],
        /** The review's ids, on every log line. */
        logMeta: {
            organizationId?: string;
            teamId?: string;
            prNumber?: number;
        },
    ): Partial<CodeSuggestion>[] {
        const labeled = normalizeFinderLabels(suggestions, {
            allowed: new Set<string>([
                ...CATEGORY_LABELS.filter((c) => reviewOptions?.[c] !== false),
                ...(hasRepoInstructions ? ['repo_instruction'] : []),
            ]),
            exempt: (s) => s.label === 'kody_rules' || isCustomAgentFinding(s),
        });
        for (const s of labeled.discarded) {
            allDiscarded.push({
                ...s,
                priorityStatus: PriorityStatus.DISCARDED_BY_CATEGORY,
                deliveryStatus: DeliveryStatus.NOT_SENT,
            });
        }
        if (labeled.discarded.length > 0) {
            const byLabel: Record<string, number> = {};
            for (const s of labeled.discarded) {
                byLabel[s.label] = (byLabel[s.label] || 0) + 1;
            }
            this.logger.log({
                message: `[LABEL-NORMALIZE] PR#${logMeta.prNumber}: discarded ${labeled.discarded.length} suggestions in categories the team turned off`,
                context: this.stageName,
                metadata: { ...logMeta, byLabel },
            });
        }
        if (Object.keys(labeled.replaced).length > 0) {
            this.logger.warn({
                message: `[LABEL-NORMALIZE] PR#${logMeta.prNumber}: replaced the label of ${Object.values(labeled.replaced).reduce((a, b) => a + b, 0)} suggestions with bug`,
                context: this.stageName,
                metadata: { ...logMeta, replaced: labeled.replaced },
            });
        }
        return labeled.suggestions;
    }

    /**
     * The repeat check (#2097) on findings that carry their cited code. The
     * finder's suggestions carry no code: the cited lines, read from the PR
     * head as the enrichment reads them, let the check match an earlier
     * comment on the same code in another file. The code goes on a copy the
     * check reads; the suggestion itself stays lean, and the enrichment reads
     * the code again. Repeats go to `allDiscarded`; returns what was kept and
     * the history read, so the revision links resolve against it.
     */
    private async dropRepeatsOnCitedCode(
        context: CodeReviewPipelineContext,
        nonRuleSuggestions: Partial<CodeSuggestion>[],
        otherSuggestions: Partial<CodeSuggestion>[],
        headFileList: FileChange[],
        kodyRulesById: ReadonlyMap<string, Partial<IKodyRule>>,
        allDiscarded: Partial<CodeSuggestion>[],
        telemetryMeta?: LangfuseTelemetryMetadata,
    ): Promise<{
        kept: Partial<CodeSuggestion>[];
        history: readonly PrDecisionRecord[] | undefined;
    }> {
        const headFiles = new Map(headFileList.map((f) => [f.filename, f]));
        const originalOf = new Map<
            Partial<CodeSuggestion>,
            Partial<CodeSuggestion>
        >();
        const withCitedCode = nonRuleSuggestions.map((s) => {
            if (s.existingCode || isCustomAgentFinding(s)) return s;
            const file = headFiles.get(s.relevantFile);
            // A review sent as a diff (the CLI's) has no file content:
            // the cited lines come from the diff's new side.
            const existingCode =
                file?.fileContent == null && file?.patch
                    ? citedFromPatch(
                          file.patch,
                          s.relevantLinesStart ?? 1,
                          s.relevantLinesEnd ?? s.relevantLinesStart ?? 1,
                      )
                    : enrichDeterministic(s, file?.fileContent ?? null)
                          .existingCode;
            if (!existingCode) return s;
            const copy = { ...s, existingCode };
            originalOf.set(copy, s);
            return copy;
        });
        const repeatCheck = await this.dropRepeats(
            context,
            [...withCitedCode, ...otherSuggestions],
            kodyRulesById,
            telemetryMeta,
        );
        for (const s of repeatCheck.repeats) {
            allDiscarded.push({
                ...s,
                priorityStatus: PriorityStatus.DISCARDED_BY_REPEAT,
                deliveryStatus: DeliveryStatus.NOT_SENT,
            });
        }
        for (const s of repeatCheck.reversals) {
            allDiscarded.push({
                ...s,
                priorityStatus: PriorityStatus.DISCARDED_BY_REVERSAL,
                deliveryStatus: DeliveryStatus.NOT_SENT,
            });
        }
        for (const s of repeatCheck.withheld) {
            allDiscarded.push({
                ...s,
                priorityStatus: PriorityStatus.WITHHELD_BY_REPEAT_CHECK,
                deliveryStatus: DeliveryStatus.NOT_SENT,
            });
        }
        const kept = repeatCheck.kept.map((s) => {
            const original = originalOf.get(s);
            if (!original) return s;
            // The check links a kept finding to the earlier comment it
            // revises on the copy; the link goes back with it.
            return s.revisesSuggestionId
                ? { ...original, revisesSuggestionId: s.revisesSuggestionId }
                : original;
        });
        return { kept, history: repeatCheck.history };
    }

    /**
     * Severities on the v2 scale: a Kody Rule finding takes its rule's severity
     * (the rule matched by the UUID the agent returned), any other finding its
     * own, normalized. Called by executeStage; the funnel evals call it too.
     */
    private normalizeSuggestionSeverities(
        suggestions: Partial<CodeSuggestion>[],
        kodyRules: Partial<IKodyRule>[],
    ) {
        const kodyRulesSuggestions = suggestions.filter(
            (s) => s.label === 'kody_rules',
        );
        const nonKodyRulesSuggestions = suggestions.filter(
            (s) => s.label !== 'kody_rules',
        );

        // Normalize Kody Rules legacy severity (critical/issue/warning) into the
        // v2 severity scale (critical/high/medium/low). The agent returns the rule
        // UUID in brokenKodyRulesIds — use it for exact matching.
        const kodyRulesById = new Map(
            kodyRules.filter((r) => r.uuid).map((r) => [r.uuid!, r]),
        );
        const kodyRulesWithSeverity: Partial<CodeSuggestion>[] =
            kodyRulesSuggestions.map((s) => {
                const ruleUuid = s.brokenKodyRulesIds?.[0];
                const matchedRule = ruleUuid
                    ? kodyRulesById.get(ruleUuid)
                    : undefined;
                const legacySeverity = matchedRule
                    ? resolveKodyRuleSeverityLevel(matchedRule)
                    : SeverityLevel.HIGH;

                return {
                    ...s,
                    severity: this.normalizeSeverity(legacySeverity),
                };
            });

        const severityNormalizedNonRules: Partial<CodeSuggestion>[] =
            nonKodyRulesSuggestions.map((suggestion) => ({
                ...suggestion,
                severity: this.normalizeSeverity(suggestion.severity),
            }));
        return {
            kodyRulesById,
            kodyRulesWithSeverity,
            severityNormalizedNonRules,
        };
    }

    /**
     * One comment per issue: Kody Rule findings merged by rule, the other
     * findings by the dedup model (behind its merge guard), then a finding
     * absorbed into a Kody Rule finding that describes the same issue. A
     * failed pass keeps every finding. Called by executeStage; the dedup evals
     * call it too.
     */
    private async dedupSuggestionStreams(
        severityNormalized: Partial<CodeSuggestion>[],
        prNumber: number,
        context: CodeReviewPipelineContext,
        telemetryMeta: LangfuseTelemetryMetadata | undefined,
    ): Promise<{
        deduped: Partial<CodeSuggestion>[];
        dedupTrace: DedupTraceSummary;
    }> {
        // Deduplicate Kody Rules deterministically by ruleUuid.
        // No LLM call needed — the ruleUuid unambiguously identifies
        // which rule each finding belongs to, so same-rule findings
        // can be merged without asking a model to decide.
        //
        // Merge strategy per rule group:
        //   - PR-level (no relevantFile): keep 1 finding only. A PR-
        //     level rule can only be violated once per PR (e.g. "PR
        //     description required" — either the body is weak or it
        //     isn't). Drop the rest.
        //   - File-level: keep the most detailed finding as the
        //     representative and append "Also found in: <file>:<line>"
        //     for the other occurrences, same pattern used by the
        //     LLM-based dedup on non-kody suggestions. One comment
        //     covers every occurrence of the same rule.
        const allKodyRules = severityNormalized.filter(
            (s) => s.label === 'kody_rules',
        );
        const kodyRulesForDedup = this.dedupKodyRulesByRuleUuid(
            allKodyRules,
            prNumber,
        );
        const nonKodyRulesForDedup = severityNormalized.filter(
            (s) => s.label !== 'kody_rules',
        );

        let dedupedNonRules = nonKodyRulesForDedup;
        let dedupTrace: DedupTraceSummary = {
            status: nonKodyRulesForDedup.length <= 1 ? 'skipped' : 'success',
            totalClassifiedCount: severityNormalized.length,
            kodyRulesSkippedCount: kodyRulesForDedup.length,
            nonKodyInputCount: nonKodyRulesForDedup.length,
            nonKodyOutputCount: nonKodyRulesForDedup.length,
            finalOutputCount: severityNormalized.length,
            uniqueCount: nonKodyRulesForDedup.length,
            groupsCount: 0,
            removedCount: 0,
            unique: nonKodyRulesForDedup.map((suggestion) =>
                this.summarizeDedupSuggestion(suggestion),
            ),
        };
        try {
            const dedupResult = await this.deduplicateSuggestions(
                nonKodyRulesForDedup,
                prNumber,
                context.codeReviewConfig?.resolvedModelSlot,
                telemetryMeta,
            );
            dedupedNonRules = dedupResult.suggestions;
            dedupTrace = {
                ...dedupResult.trace,
                totalClassifiedCount: severityNormalized.length,
                kodyRulesSkippedCount: kodyRulesForDedup.length,
                nonKodyInputCount: nonKodyRulesForDedup.length,
                nonKodyOutputCount: dedupResult.suggestions.length,
                finalOutputCount:
                    dedupResult.suggestions.length + kodyRulesForDedup.length,
            };
        } catch (dedupError) {
            this.logger.warn({
                message: `[DEDUP] Failed for PR#${prNumber}, keeping all suggestions`,
                context: this.stageName,
                error: dedupError,
            });
            dedupTrace = {
                ...dedupTrace,
                status: 'failed-keep-all',
                errorMessage:
                    dedupError instanceof Error
                        ? dedupError.message
                        : String(dedupError),
            };
        }

        return {
            deduped: await this.crossDedupStreams(
                dedupedNonRules,
                kodyRulesForDedup,
                prNumber,
                context,
                telemetryMeta,
            ),
            dedupTrace,
        };
    }

    /**
     * The non-rule findings against the Kody Rule findings: a native finding
     * a rule finding describes yields to the rule, and a rule finding a custom
     * agent's describes yields to the agent's. Run after each stream's own
     * dedup; an Ultra review runs it again once its models are merged.
     */
    async crossDedupStreams(
        nonRules: Partial<CodeSuggestion>[],
        kodyRulesForDedup: Partial<CodeSuggestion>[],
        prNumber: number,
        context: CodeReviewPipelineContext,
        telemetryMeta: LangfuseTelemetryMetadata | undefined,
        /** Once it fires, no further model call starts. */
        signal?: AbortSignal,
    ): Promise<Partial<CodeSuggestion>[]> {
        let dedupedNonRules = nonRules;
        // Cross-stream dedup (PR #1527 follow-up): a file-scope Kody Rule and
        // an AI suggestion can flag the same issue on the same file. They are
        // deduped in separate streams above, so both survive. Absorb the
        // suggestion into the Kody Rule when they describe the same bug (the
        // rule wins — it's user-configured and carries the violation link).
        // Custom agent findings sit this one out: against a rule they are
        // the representative (below).
        try {
            const keptNative = new Set(
                await this.crossDedupSuggestionsAgainstKodyRules(
                    dedupedNonRules.filter((s) => !isCustomAgentFinding(s)),
                    kodyRulesForDedup,
                    prNumber,
                    context.codeReviewConfig?.byokConfig,
                    telemetryMeta,
                    signal,
                ),
            );
            dedupedNonRules = dedupedNonRules.filter(
                (s) => isCustomAgentFinding(s) || keptNative.has(s),
            );
        } catch (crossErr) {
            this.logger.warn({
                message: `[DEDUP-CROSS] PR#${prNumber}: cross-stream dedup failed, keeping all`,
                context: this.stageName,
                error: crossErr,
            });
        }

        // A custom agent's finding and a Kody Rule on the same problem:
        // the team asked that agent for it, so the agent's finding is the
        // one kept (#2172). Native findings still yield to the rule above.
        let keptKodyRules = kodyRulesForDedup;
        const customAgentFindings =
            dedupedNonRules.filter(isCustomAgentFinding);
        if (customAgentFindings.length && kodyRulesForDedup.length) {
            try {
                keptKodyRules =
                    await this.crossDedupSuggestionsAgainstKodyRules(
                        kodyRulesForDedup,
                        customAgentFindings,
                        prNumber,
                        context.codeReviewConfig?.byokConfig,
                        telemetryMeta,
                        signal,
                    );
            } catch (crossErr) {
                this.logger.warn({
                    message: `[DEDUP-CROSS] PR#${prNumber}: custom agent vs Kody Rules dedup failed, keeping all`,
                    context: this.stageName,
                    error: crossErr,
                });
            }
        }

        return [...dedupedNonRules, ...keptKodyRules];
    }

    /**
     * The enrichment step (enrich-suggestions.ts) on the finder suggestions;
     * Kody Rules, analyzer and custom agent findings keep what their own
     * steps wrote. Called by executeStage; the enrichment eval calls it too.
     */
    private async enrichFinderSuggestions(
        suggestions: Partial<CodeSuggestion>[],
        context: CodeReviewPipelineContext,
        changedFiles: FileChange[],
        telemetryMeta?: LangfuseTelemetryMetadata,
    ): Promise<Partial<CodeSuggestion>[]> {
        const prNumber = context.pullRequest?.number;
        const { suggestions: enriched, counts } = await enrichSuggestions(
            suggestions,
            changedFiles,
            {
                shouldEnrich: isFinderSuggestion,
                byokConfig: context.codeReviewConfig?.byokConfig,
                telemetryMetadata: telemetryMeta,
                organizationId: context.organizationAndTeamData?.organizationId,
                usageAttrs: {
                    prNumber,
                    ...(context.organizationAndTeamData?.teamId
                        ? { teamId: context.organizationAndTeamData.teamId }
                        : {}),
                },
            },
        );
        this.logger.log({
            message: `[ENRICH] PR#${prNumber}: enriched ${counts.enriched}, failed ${counts.failed}, skipped ${counts.skipped}`,
            context: this.stageName,
            metadata: {
                organizationId: context.organizationAndTeamData?.organizationId,
                teamId: context.organizationAndTeamData?.teamId,
                prNumber,
                ...counts,
            },
        });
        return enriched;
    }

    /**
     * The definitive severity of each finding (the severity classifier; a Kody
     * Rule finding keeps its rule's), then the team's severity threshold, the
     * findings below it moved to `allDiscarded`. Returns the findings that stay.
     * Called by executeStage; the severity evals call it too.
     */
    private async reclassifyAndFilterSeverity(
        suggestions: Partial<CodeSuggestion>[],
        context: CodeReviewPipelineContext,
        allDiscarded: Partial<CodeSuggestion>[],
        // The review's custom agents (#2172); resolved from the context when
        // the caller has none at hand, as the severity evals do.
        customAgentsById?: CustomAgentsById,
    ): Promise<Partial<CodeSuggestion>[]> {
        const agentsById =
            customAgentsById ??
            indexCustomAgents(await this.resolveCustomAgents(context));
        let deduped = suggestions;
        // Reclassify severity with the defined levels (or the team's own criteria).
        // The agent assigns rough severity during investigation; this step
        // applies the definitive criteria (default or client-custom) without
        // biasing the agent's bug-finding behavior.
        try {
            const {
                classifySeverity,
            } = require('@libs/code-review/infrastructure/agents/engine/classify-severity');
            const severityMap = await classifySeverity(
                deduped.map((s) => ({
                    relevantFile: s.relevantFile || '',
                    relevantLinesStart: s.relevantLinesStart,
                    relevantLinesEnd: s.relevantLinesEnd,
                    suggestionContent: s.suggestionContent || '',
                    oneSentenceSummary: s.oneSentenceSummary || '',
                    existingCode: s.existingCode || '',
                    improvedCode: s.improvedCode || '',
                })),
                context.codeReviewConfig?.v2PromptOverrides,
                context.codeReviewConfig?.byokConfig,
                context.organizationAndTeamData?.organizationId,
            );
            // Findings the classifier left out keep the default (medium).
            let unclassified = 0;
            for (let i = 0; i < deduped.length; i++) {
                const hasKodyRuleSeverity =
                    deduped[i].brokenKodyRulesIds?.length > 0;
                // A custom agent's severity is the team's call too: its
                // floor and comment limit were set against it, and the
                // bug-centric criteria would rank e.g. a missing test low.
                const hasCustomAgentSeverity = !!deduped[i].customAgent;
                if (hasKodyRuleSeverity || hasCustomAgentSeverity) {
                    continue;
                }
                const classified = severityMap.get(i);
                if (!classified) {
                    unclassified++;
                    continue;
                }
                deduped[i].severity = classified;
            }
            this.logger.log({
                message: `[AGENT] Reclassified severity for ${deduped.length} suggestions (${unclassified} left unclassified, default kept)`,
                context: this.stageName,
                metadata: {
                    organizationId:
                        context.organizationAndTeamData?.organizationId,
                    teamId: context.organizationAndTeamData?.teamId,
                    prNumber: context.pullRequest?.number,
                    unclassified,
                },
            });
        } catch (err) {
            this.logger.warn({
                message: `[AGENT] Severity classification failed, keeping agent-assigned severity: ${err instanceof Error ? err.message : String(err)}`,
                context: this.stageName,
                metadata: {
                    organizationId:
                        context.organizationAndTeamData?.organizationId,
                    teamId: context.organizationAndTeamData?.teamId,
                    prNumber: context.pullRequest?.number,
                    unclassified: deduped.length,
                },
            });
        }

        // Re-apply severity filter AFTER reclassification.
        // The agent loop already filters once (to save verify tokens),
        // but the SeverityClassifier can change the final severity.
        // Without this second pass, a finding the LLM initially tagged
        // as HIGH would pass the early filter, get reclassified to LOW,
        // and appear on the PR below the user's configured threshold.
        //
        // Kody Rules are exempt by default (team-defined rules always
        // surface regardless of severity). Teams can opt in to filter
        // them too via suggestionControl.applyFiltersToKodyRules=true.
        const severityFilter =
            context.codeReviewConfig?.suggestionControl?.severityLevelFilter;
        const applyFiltersToKodyRules =
            context.codeReviewConfig?.suggestionControl
                ?.applyFiltersToKodyRules === true;
        if (severityFilter && severityFilter !== 'low' && deduped.length > 0) {
            const acceptedLevels: Record<string, string[]> = {
                critical: ['critical'],
                high: ['critical', 'high'],
                medium: ['critical', 'high', 'medium'],
                low: ['critical', 'high', 'medium', 'low'],
            };
            const accepted =
                acceptedLevels[severityFilter] || acceptedLevels.low;
            const before = deduped.length;
            const keeps = (s: Partial<CodeSuggestion>) =>
                customAgentSeverityVerdict(s, agentsById) ??
                survivesSeverityFilter(s, accepted, applyFiltersToKodyRules);
            const droppedBySeverity = deduped.filter((s) => !keeps(s));
            deduped = deduped.filter(keeps);
            for (const s of droppedBySeverity) {
                allDiscarded.push({
                    ...s,
                    priorityStatus: PriorityStatus.DISCARDED_BY_SEVERITY,
                    deliveryStatus: DeliveryStatus.NOT_SENT,
                });
            }
            if (deduped.length < before) {
                this.logger.log({
                    message: `[AGENT] Post-classification severity filter: ${before - deduped.length} suggestions below ${severityFilter} threshold removed (applyFiltersToKodyRules=${applyFiltersToKodyRules})`,
                    context: this.stageName,
                });
            }
        }
        return deduped;
    }

    private dedupKodyRulesByRuleUuid(
        suggestions: Partial<CodeSuggestion>[],
        prNumber: number,
    ): Partial<CodeSuggestion>[] {
        return mergeKodyRuleFindings(suggestions, (merge) =>
            this.logger.log({
                message:
                    merge.scope === 'pr'
                        ? `[KODY-DEDUP] PR#${prNumber} rule=${merge.ruleUuid} (PR-level) collapsed ${merge.collapsed} findings → 1`
                        : `[KODY-DEDUP] PR#${prNumber} rule=${merge.ruleUuid} (file-level) collapsed ${merge.collapsed} findings → 1 with ${merge.otherLocations} extra locations`,
                context: this.stageName,
            }),
        );
    }

    /** Embed a suggestion's description once per dedup run (memoized by index).
     * Fail-soft: no platform embedding key or any error → null, so the caller
     * falls back to the pre-#1527 lexical behavior (veto) instead of crashing. */
    /**
     * Embedder for the dedup semantic tier. HARDCODED to OpenAI: text-embedding
     * models are OpenAI's, so this must NEVER go through the client's BYOK
     * provider nor inherit a forced base URL (e.g. a Moonshot/OpenAI-compatible
     * override in the env) — those don't serve text-embedding-3-small. The
     * base URL is pinned explicitly; only the platform key comes from the env.
     * (The tiebreak LLM that runs AFTER the embedding still uses BYOK.)
     */
    private dedupEmbedder: EmbeddingModel | null | undefined;
    private getDedupEmbedder(): EmbeddingModel | null {
        if (this.dedupEmbedder !== undefined) {
            return this.dedupEmbedder;
        }
        // Single platform-embedder seam (libs/common/utils/document): pinned to
        // OpenAI text-embedding, never BYOK, null when no platform key.
        this.dedupEmbedder = buildPlatformEmbedder();
        return this.dedupEmbedder;
    }

    private embedDedupSuggestion(
        suggestion: Partial<CodeSuggestion>,
        key: string,
        cache: DedupEmbedCache,
        logMeta?: DedupLogMeta,
    ): Promise<number[] | null> {
        return embedDedupSuggestion(
            {
                logger: this.logger,
                context: this.stageName,
                getEmbedder: () => this.getDedupEmbedder(),
            },
            suggestion,
            key,
            cache,
            logMeta,
        );
    }

    /** Tiered dedup guard (PR #1527), see `finding-dedup.ts#resolveDedupMerge`.
     * Embeds through `this.embedDedupSuggestion`, so specs can intercept it. */
    private resolveDedupMerge(
        dup: Partial<CodeSuggestion>,
        keep: Partial<CodeSuggestion>,
        dupKey: string,
        keepKey: string,
        embedCache: DedupEmbedCache,
        tiebreak: DedupTiebreak,
        opts?: DedupMergeOptions,
    ): Promise<DedupMergeDecision> {
        return resolveDedupMerge(
            {
                embed: (suggestion, key, cache, logMeta) =>
                    this.embedDedupSuggestion(suggestion, key, cache, logMeta),
            },
            dup,
            keep,
            dupKey,
            keepKey,
            embedCache,
            tiebreak,
            opts,
        );
    }

    /**
     * Build the pairwise "same bug?" tiebreak used by both the within-stream
     * dedup guard and the cross-stream (Kody-Rule vs suggestion) dedup. See
     * `finding-dedup.ts#buildDedupTiebreak`.
     */
    private buildDedupTiebreak(
        byokConfig: NormalizedModel | undefined,
        telemetryMeta: LangfuseTelemetryMetadata | undefined,
        prNumber: number,
    ): DedupTiebreak {
        return buildDedupTiebreak(
            { logger: this.logger, context: this.stageName },
            byokConfig,
            telemetryMeta,
            prNumber,
        );
    }

    /**
     * #2097: compares the round's findings with every comment already sent on
     * this PR (`engine/repeat-check.ts`). The history is read again here, not
     * taken from the prompts' 40 most recent: a repeat of an older comment is
     * still a repeat. Only on a PR that has history; the CLI review has none.
     * Returns the history read, so the revision links resolve against it.
     */
    private async dropRepeats(
        context: CodeReviewPipelineContext,
        findings: Partial<CodeSuggestion>[],
        kodyRulesById: ReadonlyMap<string, Partial<IKodyRule>>,
        telemetryMeta?: LangfuseTelemetryMetadata,
    ): Promise<{
        kept: Partial<CodeSuggestion>[];
        repeats: Partial<CodeSuggestion>[];
        reversals: Partial<CodeSuggestion>[];
        withheld: Partial<CodeSuggestion>[];
        history: readonly PrDecisionRecord[] | undefined;
    }> {
        const prNumber = context.pullRequest?.number;
        let history: readonly PrDecisionRecord[] | undefined =
            context.previousDecisions;
        if (!history?.length || !findings.length) {
            return {
                kept: findings,
                repeats: [],
                reversals: [],
                withheld: [],
                history,
            };
        }

        const repositoryFullName =
            context.repository?.fullName ||
            context.pullRequest?.base?.repo?.fullName;
        if (this.buildPreviousReviewDecisionsUseCase && repositoryFullName) {
            try {
                const whole =
                    await this.buildPreviousReviewDecisionsUseCase.execute({
                        organizationId:
                            context.organizationAndTeamData.organizationId,
                        prNumber,
                        repositoryFullName,
                        limit: MAX_REPEAT_CHECK_DECISIONS,
                    });
                if (whole.length) history = whole;
            } catch (error) {
                this.logger.warn({
                    message: `[REPEAT-CHECK] PR#${prNumber}: could not read the whole history, checking against the ${history.length} loaded for the prompts`,
                    context: this.stageName,
                    error,
                    metadata: {
                        organizationId:
                            context.organizationAndTeamData?.organizationId,
                        prNumber,
                    },
                });
            }
        }

        history = await this.markAnsweredThreads(context, history);

        const ruleTitleByUuid = new Map<string, string>();
        for (const [uuid, rule] of kodyRulesById) {
            if (rule.title) ruleTitleByUuid.set(uuid, rule.title);
        }
        const result = await checkRepeats(findings, history, {
            byokConfig: context.codeReviewConfig?.resolvedModelSlot,
            ruleTitleByUuid,
            teamId: context.organizationAndTeamData.teamId,
            organizationId: context.organizationAndTeamData.organizationId,
            telemetryMetadata: telemetryMeta,
            prNumber,
        });
        for (const { finding, earlier } of result.revisions) {
            if (!finding.revisesSuggestionId) {
                finding.revisesSuggestionId = earlier.suggestionId;
            }
        }

        const answeredRepeats = result.repeats.filter(
            (r) => r.earlier.answered,
        ).length;
        this.logger.log({
            message: `[REPEAT-CHECK] PR#${prNumber}: ${result.repeats.length} repeats (${answeredRepeats} of answered threads), ${result.reversals.length} reversals, ${result.withheld.length} withheld without a verdict, ${result.kept.length} kept, ${result.revisions.length} linked revisions (history ${history.length}, model ${result.model} in ${result.durationMs} ms, slowest call ${result.slowestCallMs} ms)`,
            context: this.stageName,
            metadata: {
                organizationId: context.organizationAndTeamData?.organizationId,
                prNumber,
                teamId: context.organizationAndTeamData.teamId,
                durationMs: result.durationMs,
                slowestCallMs: result.slowestCallMs,
                discarded: {
                    reversesEarlier: result.reversals.length,
                    answeredThread: answeredRepeats,
                    repeat: result.repeats.length - answeredRepeats,
                    noVerdict: result.withheld.length,
                },
                reversals: result.reversals.map((r) => ({
                    file: r.finding.relevantFile,
                    line: r.finding.relevantLinesStart,
                    label: r.finding.label,
                    earlierId: r.earlier.suggestionId,
                    earlierOutcome: r.earlier.outcome,
                })),
                withheld: result.withheld.map((finding) => ({
                    file: finding.relevantFile,
                    line: finding.relevantLinesStart,
                    ruleIds: finding.brokenKodyRulesIds,
                })),
                repeats: result.repeats.map((r) => ({
                    file: r.finding.relevantFile,
                    line: r.finding.relevantLinesStart,
                    label: r.finding.label,
                    earlierId: r.earlier.suggestionId,
                    earlierOutcome: r.earlier.outcome,
                    by: r.by,
                })),
            },
        });

        if (result.withheld.length) {
            // A spike of findings dropped unjudged means the check is failing.
            this.logger.warn({
                message: `[REPEAT-CHECK] PR#${prNumber}: ${result.withheld.length} finding(s) discarded without a verdict`,
                context: this.stageName,
                metadata: {
                    organizationId:
                        context.organizationAndTeamData?.organizationId,
                    teamId: context.organizationAndTeamData.teamId,
                    prNumber,
                    noVerdict: result.withheld.length,
                },
            });
        }

        return {
            kept: result.kept,
            repeats: result.repeats.map((r) => r.finding),
            reversals: result.reversals.map((r) => r.finding),
            withheld: result.withheld,
            history,
        };
    }

    /**
     * #2676: a comment whose thread got a reply is a point already answered.
     * Read from the host now, not stored from the reply webhook, which races
     * the next round. With a list of who may dismiss findings (#2952), only
     * their replies settle a point. Without an answer from the host the
     * history stays as loaded.
     */
    private async markAnsweredThreads(
        context: CodeReviewPipelineContext,
        history: readonly PrDecisionRecord[],
    ): Promise<readonly PrDecisionRecord[]> {
        if (!history.some((earlier) => earlier.commentId)) return history;
        const { organizationAndTeamData, repository } = context;
        const judge = repositoryDismissalJudge(
            context.codeReviewConfig,
            this.codeManagementService,
            organizationAndTeamData,
            repository,
        );
        const answered =
            await this.codeManagementService?.getAnsweredReviewThreads?.(
                {
                    organizationAndTeamData,
                    repository,
                    prNumber: context.pullRequest?.number,
                    withReplyAuthors: !!judge,
                },
                context.platformType,
            );
        if (!answered?.size) return history;
        // The host answers for file threads only: GitHub posts a PR-level
        // finding as an issue comment, with no thread, and Azure stores it by
        // its id inside the thread, 1 in every thread.
        const fileLevelOnly =
            context.platformType === PlatformType.AZURE_REPOS ||
            context.platformType === PlatformType.GITHUB;
        const marked = await markAnsweredPoints(history, answered, {
            fileLevelOnly,
            judge,
        });
        if (marked.unsettled.length) {
            this.logger.log({
                message: `[REPEAT-CHECK] PR#${context.pullRequest?.number}: ${marked.unsettled.length} replied thread(s) left open, nobody who can dismiss findings replied`,
                context: this.stageName,
                metadata: {
                    organizationId: organizationAndTeamData?.organizationId,
                    teamId: organizationAndTeamData?.teamId,
                    repositoryId: repository?.id,
                    prNumber: context.pullRequest?.number,
                    platformType: context.platformType,
                    commentIds: marked.unsettled,
                    teamChecks: judge?.teamChecks() ?? 0,
                },
            });
        }
        return marked.history;
    }

    /**
     * Cross-stream dedup (PR #1527 follow-up): a Kody Rule and an AI suggestion
     * can flag the SAME issue on the same file, but they are deduped in separate
     * streams so both survive. Here we cross-compare FILE-scope Kody Rules
     * against the already-deduped suggestions; when they describe the same bug we
     * drop the suggestion and keep the Kody Rule (it is user-configured and
     * carries the rule-violation link). PR-scope rules (no relevantFile) are
     * excluded — they are not tied to a file/line. Fail-soft: any error keeps the
     * suggestion (pre-change behavior).
     */
    private async crossDedupSuggestionsAgainstKodyRules(
        suggestions: Partial<CodeSuggestion>[],
        kodyRules: Partial<CodeSuggestion>[],
        prNumber: number,
        byokConfig?: NormalizedModel,
        telemetryMeta?: LangfuseTelemetryMetadata,
        signal?: AbortSignal,
    ): Promise<Partial<CodeSuggestion>[]> {
        const fileScopedRules = kodyRules.filter((r) => !!r.relevantFile);
        if (!suggestions.length || !fileScopedRules.length) {
            return suggestions;
        }

        const embedCache = new Map<string, number[] | null>();
        const tiebreak = this.buildDedupTiebreak(
            byokConfig,
            telemetryMeta,
            prNumber,
        );

        const kept: Partial<CodeSuggestion>[] = [];
        for (let si = 0; si < suggestions.length; si++) {
            const s = suggestions[si];
            let absorbedBy: {
                ri: number;
                reason: string;
                score: number;
            } | null = null;
            for (let ri = 0; ri < fileScopedRules.length; ri++) {
                const rule = fileScopedRules[ri];
                // A suggestion can only duplicate a rule on the SAME file.
                if (rule.relevantFile !== s.relevantFile) {
                    continue;
                }
                signal?.throwIfAborted();
                const decision = await this.resolveDedupMerge(
                    s,
                    rule,
                    `s${si}`,
                    `r${ri}`,
                    embedCache,
                    tiebreak,
                    {
                        crossStream: true,
                        // An embedding outage on this path names its org and PR.
                        logMeta: {
                            prNumber,
                            organizationId: telemetryMeta?.organizationId,
                            teamId: telemetryMeta?.teamId,
                        },
                    },
                );
                if (decision.honor) {
                    absorbedBy = {
                        ri,
                        reason: decision.reason,
                        score: decision.score,
                    };
                    break;
                }
            }
            if (absorbedBy) {
                this.logger.log({
                    message: `[DEDUP-CROSS] PR#${prNumber}: suggestion ${s.relevantFile}:${s.relevantLinesStart}-${s.relevantLinesEnd} [${s.label}] absorbed by kody rule (${absorbedBy.reason}, score=${absorbedBy.score.toFixed(3)})`,
                    context: this.stageName,
                });
            } else {
                kept.push(s);
            }
        }
        return kept;
    }

    /**
     * Deduplicate suggestions that describe the same issue using LLM
     * (`finding-dedup.ts#deduplicateFindings`). The callbacks go through this
     * stage's methods, so a spy or patch on any of them still takes effect.
     */
    private deduplicateSuggestions(
        suggestions: Partial<CodeSuggestion>[],
        prNumber: number,
        resolvedSlot?: NormalizedModel,
        telemetryMeta?: LangfuseTelemetryMetadata,
        signal?: AbortSignal,
    ): Promise<{
        suggestions: Partial<CodeSuggestion>[];
        trace: DedupTraceSummary;
    }> {
        return deduplicateFindings(
            this.findingDedupDeps(),
            suggestions,
            prNumber,
            resolvedSlot,
            telemetryMeta,
            signal,
        );
    }

    private findingDedupDeps(): FindingDedupDeps {
        return {
            logger: this.logger,
            context: this.stageName,
            summarize: (suggestion) =>
                this.summarizeDedupSuggestion(suggestion),
            resolveMerge: (
                dup,
                keep,
                dupKey,
                keepKey,
                embedCache,
                tiebreak,
                opts,
            ) =>
                this.resolveDedupMerge(
                    dup,
                    keep,
                    dupKey,
                    keepKey,
                    embedCache,
                    tiebreak,
                    opts,
                ),
            buildTiebreak: (byokConfig, telemetryMeta, prNumber) =>
                this.buildDedupTiebreak(byokConfig, telemetryMeta, prNumber),
        };
    }

    /**
     * Creates a callback that writes agent progress to the PR timeline.
     * Each agent gets its own timeline entry (visibility: secondary).
     * Tool calls are batched — updates happen every 5 steps, not every call.
     */
    private createAgentProgressCallback(
        executionUuid: string | undefined,
        prNumber: number | undefined,
        repositoryId: string | undefined,
        customAgentNames?: ReadonlyMap<string, string>,
        /** An Ultra model's run: its entries keyed and labeled apart. */
        tag?: AgentTimelineTag,
    ): (event: AgentProgressEvent) => void {
        const tagged = (label: string) =>
            tag ? `${label} · ${tag.label}` : label;
        // Track accumulated tool calls per agent for the final entry
        const agentToolCalls = new Map<
            string,
            Array<{ tool: string; args: string }>
        >();

        const filter = executionUuid
            ? { uuid: executionUuid }
            : { pullRequestNumber: prNumber, repositoryId };
        const specialists = new SpecialistsTimeline({
            create: async (label, metadata) => {
                const result =
                    await this.automationExecutionService.updateCodeReview(
                        filter,
                        { status: AutomationStatus.IN_PROGRESS },
                        tagged(label),
                        tag
                            ? `${SPECIALISTS_STAGE_NAME}::${tag.key}`
                            : SPECIALISTS_STAGE_NAME,
                        { ...metadata, label: tagged(label) },
                    );
                return result?.stageLog?.uuid;
            },
            update: (uuid, data) =>
                this.automationExecutionService.updateStageLog(uuid, {
                    ...data,
                    message: tagged(data.message),
                    metadata: {
                        ...data.metadata,
                        label: tagged(String(data.metadata?.label ?? '')),
                    },
                }),
        });

        return (event: AgentProgressEvent) => {
            if (event.agentCategory === SPECIALISTS_CATEGORY) {
                if (executionUuid || prNumber) {
                    void specialists.record(event);
                }
                return;
            }
            const stageName = tag
                ? `${this.getAgentStageName(event)}::${tag.key}`
                : this.getAgentStageName(event);
            const label = tagged(
                this.formatAgentLabel(event, customAgentNames),
            );

            // Fire-and-forget — don't block the agent loop
            this.writeAgentTrace(
                executionUuid,
                prNumber,
                repositoryId,
                stageName,
                event,
                label,
                agentToolCalls,
            );
        };
    }

    private getAgentStageName(event: AgentProgressEvent): string {
        // Custom agents share one category; keyed by it, every one of them
        // wrote to the same timeline entry.
        const customSlug = customAgentSlugOf(event);
        const baseName = customSlug
            ? `custom-agent-${customSlug}`
            : event.agentCategory ||
              event.agentName
                  .replace('kodus-', '')
                  .replace('-review-agent', '');

        if (
            event.agentReplicaTotal &&
            event.agentReplicaTotal > 1 &&
            event.agentReplicaIndex
        ) {
            return `AgentReview::${baseName}-r${event.agentReplicaIndex}`;
        }

        return `AgentReview::${baseName}`;
    }

    private formatAgentLabel(
        event: AgentProgressEvent,
        /** Custom agent names by slug, so the timeline names each one. */
        customAgentNames?: ReadonlyMap<string, string>,
    ): string {
        const name =
            event.agentCategory ||
            event.agentName.replace('kodus-', '').replace('-review-agent', '');
        const customSlug = customAgentSlugOf(event);
        const icon =
            name === 'bug'
                ? 'Bug'
                : name === 'security'
                  ? 'Security'
                  : name === 'generalist'
                    ? 'Generalist'
                    : name === 'rules'
                      ? 'Rules'
                      : name === 'kody_rules'
                        ? 'Rules'
                        : 'Performance';
        // "<icon> Agent" for the built-in agents; a custom agent by its name
        // (it fell through to "Performance Agent" before).
        const title = customSlug
            ? customAgentNames?.get(customSlug) || customSlug
            : `${icon} Agent`;
        const replicaSuffix =
            event.agentReplicaTotal &&
            event.agentReplicaTotal > 1 &&
            event.agentReplicaIndex
                ? ` #${event.agentReplicaIndex}/${event.agentReplicaTotal}`
                : '';

        const duration = event.durationMs
            ? `in ${Math.round(event.durationMs / 1000)}s`
            : '';

        // Batch suffix appears whenever the parent agent split the PR into
        // multiple token-budget batches, so the timeline shows e.g.
        // "Generalist Agent — batch 2/3 · step 5, 3 tool calls".
        const batchSuffix =
            event.batchTotal && event.batchTotal > 1 && event.batchIndex
                ? ` — batch ${event.batchIndex}/${event.batchTotal}`
                : '';

        switch (event.status) {
            case 'started':
                return `${title}${replicaSuffix} — investigating...`;
            case 'batch_started':
                return `${title}${replicaSuffix}${batchSuffix} — starting (${event.batchFiles ?? 0} files)`;
            case 'batch_completed':
                return `${title}${replicaSuffix}${batchSuffix} — ${event.findings ?? 0} findings ${duration}`;
            case 'investigating':
                return `${title}${replicaSuffix}${batchSuffix} — step ${event.step}, ${event.toolCalls?.length ?? 0} tool calls`;
            case 'completed': {
                const suffix =
                    event.source === 'second-chance'
                        ? ' (recovered via second-chance)'
                        : event.source === 'generate-object'
                          ? ' (structured by fallback)'
                          : '';
                return `${title}${replicaSuffix} — ${event.findings ?? 0} findings ${duration}${suffix}`;
            }
            case 'error': {
                if (event.finishReason === 'timeout') {
                    return `${title}${replicaSuffix}${batchSuffix} — timed out after ${duration} (${event.step ?? 0} steps)`;
                }
                if (event.finishReason === 'max-steps') {
                    return `${title}${replicaSuffix}${batchSuffix} — hit step limit (${event.step ?? 0} steps, no findings)`;
                }
                if (event.finishReason === 'no-result') {
                    return `${title}${replicaSuffix}${batchSuffix} — stopped without submitting a result (${event.step ?? 0} steps)`;
                }
                // Prefer the classified sentence ("The configured model is not
                // available on the provider…") over the raw provider string,
                // which is often a bare status phrase like "Not Found" that
                // tells the user nothing. Class name and raw text stay in the
                // stage metadata for whoever needs to debug.
                const reason =
                    event.errorFriendlyMessage ||
                    (event.errorMessage
                        ? `${event.errorName ? `${event.errorName}: ` : ''}${event.errorMessage.substring(0, 180)}${event.errorMessage.length > 180 ? '…' : ''}`
                        : '');
                const errSummary = reason ? ` — ${reason}` : '';
                return `${title}${replicaSuffix}${batchSuffix} — failed ${duration}${errSummary}`;
            }
            default:
                return `${title}${replicaSuffix}`;
        }
    }

    private async writeAgentTrace(
        executionUuid: string | undefined,
        prNumber: number | undefined,
        repositoryId: string | undefined,
        stageName: string,
        event: AgentProgressEvent,
        label: string,
        agentToolCalls: Map<string, Array<{ tool: string; args: string }>>,
    ): Promise<void> {
        if (!executionUuid && !prNumber) {
            return;
        }

        // Accumulate tool calls
        if (event.toolCalls) {
            const existing = agentToolCalls.get(event.agentName) || [];
            existing.push(...event.toolCalls);
            agentToolCalls.set(event.agentName, existing);
        }

        const status =
            event.status === 'completed'
                ? AutomationStatus.SUCCESS
                : event.status === 'error'
                  ? AutomationStatus.ERROR
                  : AutomationStatus.IN_PROGRESS;

        const metadata: Record<string, any> = {
            visibility: 'secondary',
            label,
        };

        // On completion/error, include full tool trace summary
        if (event.status === 'completed' || event.status === 'error') {
            const allCalls = agentToolCalls.get(event.agentName) || [];
            metadata.agentTrace = {
                category: event.agentCategory,
                replicaIndex: event.agentReplicaIndex,
                replicaTotal: event.agentReplicaTotal,
                steps: event.step,
                findings: event.findings,
                durationMs: event.durationMs,
                totalTokens: event.totalTokens,
                toolCalls: allCalls.slice(-30), // Keep last 30 to avoid huge payloads
                toolSummary: this.summarizeToolCalls(allCalls),
                suggestionsPreview: event.suggestionsPreview,
                coverage: event.coverage,
                verification: event.verification,
                anomalies: event.anomalies,
                ...(event.status === 'error' && {
                    error: {
                        name: event.errorName,
                        message: event.errorMessage,
                        finishReason: event.finishReason,
                    },
                }),
            };
        }

        const filter = executionUuid
            ? { uuid: executionUuid }
            : { pullRequestNumber: prNumber, repositoryId };

        try {
            // First event → create entry. Subsequent events → update existing.
            if (event.status === 'started') {
                await this.automationExecutionService.updateCodeReview(
                    filter,
                    { status },
                    label,
                    stageName,
                    metadata,
                );
            } else {
                // Find existing entry and update it (don't create duplicates)
                const existing = executionUuid
                    ? await this.automationExecutionService.findLatestStageLog(
                          executionUuid,
                          stageName,
                      )
                    : null;

                if (existing) {
                    const updateData: any = {
                        status,
                        message: label,
                        metadata: { ...existing.metadata, ...metadata },
                    };
                    if (
                        status === AutomationStatus.SUCCESS ||
                        status === AutomationStatus.ERROR
                    ) {
                        updateData.finishedAt = new Date();
                    }
                    await this.automationExecutionService.updateStageLog(
                        existing.uuid,
                        updateData,
                    );
                } else if (
                    status === AutomationStatus.SUCCESS ||
                    status === AutomationStatus.ERROR
                ) {
                    // Fallback for terminal events (completed/error) that raced
                    // ahead of 'started', or where 'started' failed to emit.
                    // Without this, the final SUCCESS/ERROR state and agentTrace
                    // metadata would be silently dropped.
                    await this.automationExecutionService.updateCodeReview(
                        filter,
                        { status },
                        label,
                        stageName,
                        metadata,
                    );
                }
                // Non-terminal events (batch_started, investigating, etc.) with
                // no existing record are silently skipped. In chunked mode,
                // batch_started fires before the recursive execute() emits
                // started — both are fire-and-forget, so batch_started's
                // findLatestStageLog may run before started creates the initial
                // record. Creating a fallback here would produce an orphaned
                // IN_PROGRESS record that never gets updated.
            }
        } catch {
            // Best effort
        }
    }

    /**
     * Resolve GitHub token for cross-repo file reading (readReference tool).
     * Uses the same token that was used to clone the repo for the sandbox,
     * and only on a GitHub review: readReference calls api.github.com.
     */
    private async resolveGitHubToken(
        context: CodeReviewPipelineContext,
    ): Promise<string | undefined> {
        if (context.platformType !== PlatformType.GITHUB) return undefined;
        try {
            if (context.getFreshCloneParams) {
                const params = await context.getFreshCloneParams();
                // readReference calls api.github.com: a GitHub Enterprise
                // Server token belongs to its own host.
                return isGithubDotCom(params?.cloneUrl)
                    ? params?.authToken
                    : undefined;
            }
        } catch {
            // Best effort — tool just won't be available
        }
        return undefined;
    }

    /**
     * Whether the org may use linked repositories (Teams / Enterprise / trial).
     * Fail-closed: missing license service or validation errors deny the feature
     * without failing the rest of the review.
     */
    private async isLinkedRepositoriesPlanAllowed(
        organizationAndTeamData: CodeReviewPipelineContext['organizationAndTeamData'],
    ): Promise<boolean> {
        if (!this.licenseService) {
            return false;
        }
        try {
            const license =
                await this.licenseService.validateOrganizationLicense(
                    organizationAndTeamData,
                );
            return isTeamsOrEnterpriseTierAllowed(license);
        } catch (error) {
            this.logger.warn({
                message:
                    'linkedRepositories plan check failed — treating as not allowed',
                context: this.stageName,
                metadata: {
                    organizationId: organizationAndTeamData?.organizationId,
                    error:
                        error instanceof Error ? error.message : String(error),
                },
            });
            return false;
        }
    }

    /** The call graph of the changed files, read from the PR's checkout. */
    private async buildCallGraph(
        context: CodeReviewPipelineContext,
    ): Promise<CallGraphBuild> {
        const changedFiles = context.changedFiles ?? [];
        try {
            if (!context.sandboxHandle?.run) {
                return { callGraph: '', failed: false };
            }
            const repo = await this.repositoryService.findForConnection({
                platform: context.platformType,
                externalId: String(context.repository?.id || ''),
                teamId: context.organizationAndTeamData?.teamId,
                integrationId: context.organizationAndTeamData?.integrationId,
            });
            const baseBranch =
                context.sandboxHandle?.baseBranch ||
                context.pullRequest?.base?.ref ||
                context.repository?.defaultBranch;
            const callGraph =
                repo?.astGraphStatus === AstGraphStatus.READY
                    ? await this.graphContext.generateContext(
                          context.sandboxHandle,
                          changedFiles,
                          repo.uuid,
                          baseBranch,
                      )
                    : await this.graphContext.generateContextLegacy(
                          context.sandboxHandle,
                          changedFiles,
                          baseBranch,
                      );
            // Ranking reads the graph.json the context build left in the
            // sandbox. Mocks of an older service omit this method.
            const callGraphJson = await this.graphContext.readGraphJson?.(
                context.sandboxHandle,
            );
            return {
                callGraph,
                ...(callGraphJson ? { callGraphJson } : {}),
                failed: false,
            };
        } catch (err) {
            this.logger.warn({
                message: `[AGENT] Call graph failed for PR#${context.pullRequest?.number}, proceeding without it`,
                context: this.stageName,
                error: err,
                metadata: {
                    sandboxType: context.sandboxHandle?.type,
                    hasSandbox: !!context.sandboxHandle?.run,
                },
            });
            return { callGraph: '', failed: true };
        }
    }

    /**
     * Run the deterministic boundary gate, then (only if it fires) build
     * lazy linked-repo access. Gate-off still returns metadata so the
     * review can record "configured but skipped".
     */
    private async resolveLinkedRepoAccessWithGate(
        context: CodeReviewPipelineContext,
        changedFiles: CodeReviewPipelineContext['changedFiles'],
    ): Promise<{
        linkedRepoAccess: LinkedRepoAccess | undefined;
        gateMetadata: CrossRepoGateMetadata | undefined;
    }> {
        const configured = context.codeReviewConfig?.linkedRepositories;
        if (!configured?.length) {
            return { linkedRepoAccess: undefined, gateMetadata: undefined };
        }

        // Teams / Enterprise (and trial) only — free / CE self-hosted never
        // arm cross-repo context even if config still has links.
        const planAllowed = await this.isLinkedRepositoriesPlanAllowed(
            context.organizationAndTeamData,
        );
        if (!planAllowed) {
            this.logger.log({
                message:
                    'linkedRepositories configured but plan is not Teams/Enterprise — cross-repo context disabled',
                context: this.stageName,
                metadata: {
                    prNumber: context.pullRequest?.number,
                    organizationId:
                        context.organizationAndTeamData?.organizationId,
                    configuredCount: configured.length,
                },
            });
            return {
                linkedRepoAccess: undefined,
                gateMetadata: {
                    activate: false,
                    reasons: ['plan_not_allowed'],
                    signalKinds: [],
                    signalCount: 0,
                },
            };
        }

        const gate = evaluateCrossRepoBoundaryGate(changedFiles);
        const gateMetadata: CrossRepoGateMetadata = {
            activate: gate.activate,
            reasons: gate.reasons,
            signalKinds: [...new Set(gate.signals.map((s) => s.kind))],
            signalCount: gate.signals.length,
        };

        if (!gate.activate) {
            this.logger.log({
                message:
                    'Cross-repo boundary gate OFF — linked repos configured but diff has no boundary surface; skipping linked-repo pass',
                context: this.stageName,
                metadata: {
                    prNumber: context.pullRequest?.number,
                    configuredCount: configured.length,
                    reasons: gate.reasons,
                },
            });
            return { linkedRepoAccess: undefined, gateMetadata };
        }

        this.logger.log({
            message: `Cross-repo boundary gate ON — ${gate.signals.length} signal(s): ${gate.reasons.join(', ')}`,
            context: this.stageName,
            metadata: {
                prNumber: context.pullRequest?.number,
                signalKinds: gateMetadata.signalKinds,
            },
        });

        const linkedRepoAccess = await this.buildLinkedRepoAccess(
            context,
            gateMetadata,
        );
        return { linkedRepoAccess, gateMetadata };
    }

    /**
     * Build lazy linked-repo access for cross-repo agent tools (#1576).
     * Returns undefined when the feature is off (no sandbox).
     * Caller must already have passed the boundary gate.
     *
     * Ref cascade (decision 1):
     *  1. PR-description override (`owner/repo#123` / URL / `@branch`)
     *  2. Config `ref` pin
     *  3. Open PR on matching head branch (prefer PR head)
     *  4. Head branch name
     *  5. Default branch (+ main/master fallbacks)
     *
     * Validation against the org's connected repos drops invalid entries
     * with warnings (never silently).
     */
    private async buildLinkedRepoAccess(
        context: CodeReviewPipelineContext,
        gateMetadata?: CrossRepoGateMetadata,
    ): Promise<LinkedRepoAccess | undefined> {
        const configured = context.codeReviewConfig?.linkedRepositories;
        if (!configured?.length) {
            return undefined;
        }
        if (!context.sandboxHandle?.run || !context.sandboxHandle?.repoDir) {
            this.logger.warn({
                message:
                    'linkedRepositories configured but no sandbox available — cross-repo context disabled for this review',
                context: this.stageName,
                metadata: {
                    prNumber: context.pullRequest?.number,
                    configuredCount: configured.length,
                },
            });
            return undefined;
        }

        try {
            const organizationAndTeamData = context.organizationAndTeamData;
            const platformType = context.platformType;
            const prHeadBranch =
                context.pullRequest?.head?.ref || context.branch;
            const prDescription = [
                context.pullRequest?.title,
                context.pullRequest?.body,
            ]
                .filter(Boolean)
                .join('\n\n');

            const connected =
                (await this.codeManagementService.getRepositories({
                    organizationAndTeamData,
                })) || [];

            const connectedMapped = connected.map((r) => ({
                id: String(r.id),
                name: r.name,
                full_name: r.full_name,
                default_branch: r.default_branch,
            }));

            // Pre-resolve description #N and open-PR-on-head-branch via API
            // so the cascade can prefer concrete heads over bare branch names.
            const descriptionOverrides =
                parsePrDescriptionOverrides(prDescription);
            const descriptionPrHeads = new Map<
                string,
                { prNumber: number; headRef: string; headSha?: string }
            >();
            const openPrOnHeadBranch = new Map<
                string,
                { prNumber: number; headRef: string; headSha?: string }
            >();

            // First pass: identify which configured repos are valid so we
            // only spend API calls on them.
            const firstPass = resolveLinkedRepositories({
                configured,
                connectedRepositories: connectedMapped,
                sandboxRepoDir: context.sandboxHandle.repoDir,
                prHeadBranch,
                prDescription,
                resolvePrHeadRefspec: (n) =>
                    prHeadRefspecForPlatform(String(platformType), n),
            });

            await Promise.all(
                firstPass.resolved.map(async (repo) => {
                    const override = findOverrideForRepo(
                        descriptionOverrides,
                        repo.fullName,
                    );

                    // Description #N / URL → resolve PR head via API
                    if (override?.kind === 'pr') {
                        try {
                            const pr =
                                await this.codeManagementService.getPullRequest(
                                    {
                                        organizationAndTeamData,
                                        repository: {
                                            id: repo.id,
                                            name: repo.name,
                                            fullName: repo.fullName,
                                        } as any,
                                        prNumber: override.prNumber,
                                    },
                                    platformType,
                                );
                            if (pr?.head?.ref || pr?.head?.sha) {
                                descriptionPrHeads.set(
                                    repo.fullName.toLowerCase(),
                                    {
                                        prNumber: override.prNumber,
                                        headRef: pr.head.ref || pr.head.sha!,
                                        headSha: pr.head.sha,
                                    },
                                );
                            }
                        } catch (err) {
                            this.logger.warn({
                                message: `Failed to resolve description PR #${override.prNumber} for linked repo ${repo.fullName}`,
                                context: this.stageName,
                                error: err,
                            });
                        }
                        return; // description override wins — skip open-PR lookup
                    }

                    if (!prHeadBranch) return;

                    try {
                        const openPrs =
                            await this.codeManagementService.getPullRequests(
                                {
                                    organizationAndTeamData,
                                    repository: {
                                        id: repo.id,
                                        name: repo.name,
                                    },
                                    filters: {
                                        state: PullRequestState.OPENED,
                                        branch: prHeadBranch,
                                    },
                                },
                                platformType,
                            );
                        const match = (openPrs || []).find((pr) => {
                            const headRef =
                                pr?.head?.ref || pr?.sourceRefName || '';
                            return (
                                headRef === prHeadBranch ||
                                headRef.endsWith(`/${prHeadBranch}`)
                            );
                        });
                        if (match) {
                            const prNumber = match.number || match.pull_number;
                            if (prNumber) {
                                openPrOnHeadBranch.set(
                                    repo.fullName.toLowerCase(),
                                    {
                                        prNumber: Number(prNumber),
                                        headRef:
                                            match.head?.ref ||
                                            match.sourceRefName ||
                                            prHeadBranch,
                                        headSha: match.head?.sha,
                                    },
                                );
                            }
                        }
                    } catch (err) {
                        this.logger.warn({
                            message: `Failed to look up open PR on ${prHeadBranch} for linked repo ${repo.fullName}`,
                            context: this.stageName,
                            error: err,
                        });
                    }
                }),
            );

            const { resolved, warnings } = resolveLinkedRepositories({
                configured,
                connectedRepositories: connectedMapped,
                sandboxRepoDir: context.sandboxHandle.repoDir,
                prHeadBranch,
                prDescription,
                descriptionPrHeads,
                openPrOnHeadBranch,
                resolvePrHeadRefspec: (n) =>
                    prHeadRefspecForPlatform(String(platformType), n),
            });

            for (const w of warnings) {
                this.logger.warn({
                    message: w,
                    context: this.stageName,
                    metadata: {
                        prNumber: context.pullRequest?.number,
                        organizationId:
                            context.organizationAndTeamData?.organizationId,
                    },
                });
            }

            if (!resolved.length) {
                return undefined;
            }

            this.logger.log({
                message: `Linked repos ready for review: ${resolved
                    .map(
                        (r) =>
                            `${r.fullName}→${r.preferredRef}(${r.refCandidates[0]?.source || '?'})`,
                    )
                    .join(', ')}`,
                context: this.stageName,
                metadata: {
                    prNumber: context.pullRequest?.number,
                    descriptionOverrideCount: descriptionOverrides.size,
                    openPrMatchCount: openPrOnHeadBranch.size,
                },
            });

            return new LazyLinkedRepoAccess({
                sandbox: context.sandboxHandle,
                resolved,
                warnings,
                gate: gateMetadata,
                getCloneParams: async (repo) => {
                    try {
                        const params =
                            await this.codeManagementService.getCloneParams(
                                {
                                    repository: {
                                        id: repo.id,
                                        name: repo.name,
                                        fullName: repo.fullName,
                                        defaultBranch: repo.defaultBranch,
                                    },
                                    organizationAndTeamData,
                                },
                                platformType,
                            );
                        if (!params?.url) return null;
                        return {
                            url: params.url,
                            authToken: params.auth?.token || '',
                            authUsername: params.auth?.username,
                            platform: platformType,
                        };
                    } catch (err) {
                        this.logger.warn({
                            message: `Failed to resolve clone params for linked repo ${repo.fullName}`,
                            context: this.stageName,
                            error: err,
                        });
                        return null;
                    }
                },
            });
        } catch (err) {
            this.logger.warn({
                message:
                    'Failed to set up linkedRepositories — continuing without cross-repo context',
                context: this.stageName,
                error: err,
                metadata: {
                    prNumber: context.pullRequest?.number,
                },
            });
            return undefined;
        }
    }

    private summarizeToolCalls(
        calls: Array<{ tool: string; args: string }>,
    ): Record<string, number> {
        const summary: Record<string, number> = {};
        for (const c of calls) {
            summary[c.tool] = (summary[c.tool] || 0) + 1;
        }
        return summary;
    }
}

/** A custom agent's run is named `kodus-custom-agent-<slug>`. */
const CUSTOM_AGENT_RUN_PREFIX = 'kodus-custom-agent-';

function customAgentSlugOf(event: AgentProgressEvent): string | undefined {
    return event.agentName?.startsWith(CUSTOM_AGENT_RUN_PREFIX)
        ? event.agentName.slice(CUSTOM_AGENT_RUN_PREFIX.length) || undefined
        : undefined;
}

/** The statuses the outcome log counts as dropped by the checks. */
const CHECK_DROPS = new Set<PriorityStatus | undefined>([
    PriorityStatus.DISCARDED_BY_SAFEGUARD,
    PriorityStatus.DISCARDED_BY_VERIFY_ERROR,
]);
