import { Inject, Injectable } from '@nestjs/common';

import { AutomationStatus } from '@libs/automation/domain/automation/enum/automation-status';
import {
    AUTOMATION_EXECUTION_SERVICE_TOKEN,
    IAutomationExecutionService,
} from '@libs/automation/domain/automationExecution/contracts/automation-execution.service';
import type { OrchestratorOutput } from '@libs/code-review/infrastructure/agents/review-orchestrator.service';
import { reviewedCommitIn } from '@libs/code-review/utils/reviewed-commit';
import { createLogger } from '@libs/core/log/logger';
import {
    IPullRequestsService,
    PULL_REQUESTS_SERVICE_TOKEN,
} from '@libs/platformData/domain/pullRequests/contracts/pullRequests.service.contracts';
import { DeliveryStatus } from '@libs/platformData/domain/pullRequests/enums/deliveryStatus.enum';
import { PriorityStatus } from '@libs/platformData/domain/pullRequests/enums/priorityStatus.enum';

import type { CodeReviewPipelineContext } from '../context/code-review-pipeline.context';

/**
 * The stage row saying an execution checked every Kody Rule on a commit
 * (#2412). Not the rules agent's own progress row, `AgentReview::kody-rules`:
 * that one reads success even when shards failed.
 */
export const KODY_RULES_REUSE_STAGE_NAME = 'AgentReview::kody-rules-reuse';

/** The rules agent as the orchestrator names it in results and failures. */
const KODY_RULES_AGENT_NAME = 'kodus-rules-review-agent';
const KODY_RULES_TASK_NAME = 'kody-rules';
const KODY_RULES_LABEL = 'kody_rules';
/** The stages that store the findings, each recording whether it did. */
const COMMENT_STAGE_NAMES = [
    'CreatePrLevelCommentsStage',
    'CreateFileCommentsStage',
] as const;

export const KODY_RULES_REUSED_LINE =
    '> Kody Rules reused from the previous attempt on this commit.';

export type KodyRulesReuseMark = {
    headSha: string;
    /** The target branch: a retarget changes the diff, not the head. */
    baseRef: string;
    /** Rule findings the agent returned. */
    ruleFindings: number;
    /** The execution whose rule findings this one stands on. */
    reusedFrom?: string;
};

export type KodyRulesReuseReason =
    | 'not_command'
    | 'mode_flag'
    | 'no_execution'
    | 'no_head'
    | 'previous_not_error'
    | 'no_mark'
    | 'head_changed'
    | 'base_changed'
    | 'undelivered_findings'
    | 'findings_not_saved'
    | 'save_unconfirmed'
    | 'lookup_failed';

/** A reuse carries the mark to write; a run, its reason. */
export type KodyRulesReuseDecision = {
    reused: boolean;
    reason?: KodyRulesReuseReason;
    mark?: KodyRulesReuseMark;
};

/** Each suggestion saved by this execution carries it; none is overwritten. */
export function stampExecution<T extends object>(
    suggestions: T[],
    executionId: string | undefined,
): T[] {
    if (!executionId) return suggestions;
    return (suggestions ?? []).map((s) => ({ ...s, executionId }));
}

/** The branch the PR targets as this run read it. */
export function reviewedBaseRef(
    context: Pick<CodeReviewPipelineContext, 'pullRequest'>,
): string | undefined {
    return context.pullRequest?.base?.ref || undefined;
}

/** The commit the run reviews, as later stored in `lastAnalyzedCommit`. */
export function reviewedHeadSha(
    context: Pick<CodeReviewPipelineContext, 'prAllCommits' | 'pullRequest'>,
): string | undefined {
    const commits = context.prAllCommits ?? [];
    const head = context.pullRequest?.head?.sha;
    return (
        reviewedCommitIn(commits, head)?.sha ??
        commits[commits.length - 1]?.sha ??
        (head || undefined)
    );
}

/** A rule dropped before judging, or a candidate whose check failed. */
const UNCHECKED_RULE_WARNINGS: ReadonlySet<string> = new Set([
    'RULE_CONTEXT_UNAVAILABLE',
    'KODY_RULES_PARTIAL',
]);

/**
 * The rule findings count when the rules agent ran and every judge call
 * answered; undefined when any rule may have gone unchecked.
 */
export function kodyRulesCheckedCount(
    result: Pick<
        OrchestratorOutput,
        'agentResults' | 'failures' | 'incomplete'
    >,
): number | undefined {
    if (
        (result.failures ?? []).some(
            (f) => f.agentName === KODY_RULES_TASK_NAME,
        ) ||
        (result.incomplete ?? []).some(
            (i) => i.agentName === KODY_RULES_TASK_NAME,
        )
    ) {
        return undefined;
    }
    const rules = (result.agentResults ?? []).find(
        (r) => r.agentName === KODY_RULES_AGENT_NAME,
    );
    if (
        !rules ||
        rules.hitHardLimit ||
        rules.shardsErrored !== 0 ||
        (rules.evidenceSkipped ?? 0) > 0 ||
        (rules.warnings ?? []).some((w) => UNCHECKED_RULE_WARNINGS.has(w?.kind))
    ) {
        return undefined;
    }
    return rules.suggestions.length;
}

function parseMark(metadata: unknown): KodyRulesReuseMark | undefined {
    const m = metadata as Partial<KodyRulesReuseMark> | undefined;
    if (
        !m ||
        typeof m.headSha !== 'string' ||
        !m.headSha ||
        typeof m.baseRef !== 'string' ||
        !m.baseRef ||
        typeof m.ruleFindings !== 'number'
    ) {
        return undefined;
    }
    return {
        headSha: m.headSha,
        baseRef: m.baseRef,
        ruleFindings: m.ruleFindings,
        ...(typeof m.reusedFrom === 'string' &&
            m.reusedFrom && { reusedFrom: m.reusedFrom }),
    };
}

const UNSENT_PRIORITIES: ReadonlySet<string> = new Set([
    PriorityStatus.PRIORITIZED,
    PriorityStatus.PRIORITIZED_BY_CLUSTERING,
]);

/** A check that never returned a verdict on the finding. */
const UNJUDGED_PRIORITIES: ReadonlySet<string> = new Set([
    PriorityStatus.WITHHELD_BY_REPEAT_CHECK,
    PriorityStatus.DISCARDED_BY_VERIFY_ERROR,
]);

/** Inline findings are saved without a priority; their delivery tells. */
const FAILED_DELIVERIES: ReadonlySet<string> = new Set([
    DeliveryStatus.FAILED,
    DeliveryStatus.FAILED_LINES_MISMATCH,
]);

function needsAnotherRun(finding: {
    priorityStatus?: string;
    deliveryStatus?: string;
}): boolean {
    return (
        UNJUDGED_PRIORITIES.has(finding.priorityStatus) ||
        FAILED_DELIVERIES.has(finding.deliveryStatus) ||
        (UNSENT_PRIORITIES.has(finding.priorityStatus) &&
            finding.deliveryStatus !== DeliveryStatus.SENT)
    );
}

/**
 * Whether a plain `@kody review` retry of a failed review can skip the Kody
 * Rules the failed attempt already checked on the same commit (#2412).
 */
@Injectable()
export class KodyRulesReuseService {
    private readonly logger = createLogger(KodyRulesReuseService.name);

    constructor(
        @Inject(AUTOMATION_EXECUTION_SERVICE_TOKEN)
        private readonly automationExecutionService: IAutomationExecutionService,
        @Inject(PULL_REQUESTS_SERVICE_TOKEN)
        private readonly pullRequestsService: IPullRequestsService,
    ) {}

    async decide(
        context: CodeReviewPipelineContext,
    ): Promise<KodyRulesReuseDecision> {
        let previousExecutionUuid: string | undefined;
        const decision = await this.evaluate(context, (uuid) => {
            previousExecutionUuid = uuid;
        });
        this.logger.log({
            message: `[kody-rules-reuse] decision for PR#${context.pullRequest?.number}: ${decision.reused ? 'reused' : `ran (${decision.reason})`}`,
            context: KodyRulesReuseService.name,
            metadata: {
                ...this.logMeta(context),
                decision: decision.reused ? 'reused' : 'ran',
                ...(!decision.reused && { reason: decision.reason }),
                previousExecutionUuid,
                ...(decision.reused && {
                    reusedFrom: decision.mark.reusedFrom,
                    ruleFindings: decision.mark.ruleFindings,
                }),
            },
        });
        return decision;
    }

    /**
     * Writes the mark on the current execution: created in progress, then
     * finished on the row alone, so the execution's status stays the
     * pipeline's. Never fails the review.
     */
    async writeMark(
        context: CodeReviewPipelineContext,
        mark: KodyRulesReuseMark,
    ): Promise<void> {
        const executionUuid = context.pipelineMetadata?.lastExecution?.uuid;
        if (!executionUuid) return;
        const label = mark.reusedFrom
            ? 'Kody Rules reused from the previous attempt on this commit'
            : 'Kody Rules checked; a retry of this commit reuses them';
        const metadata = { visibility: 'secondary', label, ...mark };
        try {
            const created =
                await this.automationExecutionService.updateCodeReview(
                    { uuid: executionUuid },
                    { status: AutomationStatus.IN_PROGRESS },
                    label,
                    KODY_RULES_REUSE_STAGE_NAME,
                    metadata,
                );
            const stageLogUuid = created?.stageLog?.uuid;
            if (!stageLogUuid) {
                throw new Error('the stage row was not created');
            }
            await this.automationExecutionService.updateStageLog(stageLogUuid, {
                status: AutomationStatus.SUCCESS,
                message: label,
                metadata,
                finishedAt: new Date(),
            });
            this.logger.log({
                message: `[kody-rules-reuse] mark written for PR#${context.pullRequest?.number}`,
                context: KodyRulesReuseService.name,
                metadata: { ...this.logMeta(context), ...mark },
            });
        } catch (error) {
            this.logger.warn({
                message: `[kody-rules-reuse] could not write the mark for PR#${context.pullRequest?.number}; a retry runs the rules`,
                context: KodyRulesReuseService.name,
                error,
                metadata: { ...this.logMeta(context), ...mark },
            });
        }
    }

    private async evaluate(
        context: CodeReviewPipelineContext,
        onPrevious: (uuid: string) => void,
    ): Promise<KodyRulesReuseDecision> {
        const ran = (reason: KodyRulesReuseReason): KodyRulesReuseDecision => ({
            reused: false,
            reason,
        });

        // `--force` and a mode flag review the whole PR again.
        if (context.origin !== 'command') return ran('not_command');
        if (context.requestedReviewMode) return ran('mode_flag');

        const current = context.pipelineMetadata?.lastExecution;
        if (!current?.uuid) return ran('no_execution');
        const headSha = reviewedHeadSha(context);
        if (!headSha) return ran('no_head');
        const baseRef = reviewedBaseRef(context);

        try {
            const previous =
                await this.automationExecutionService.findPreviousPullRequestExecution(
                    {
                        teamAutomationId: context.teamAutomationId,
                        repositoryId: String(context.repository?.id),
                        pullRequestNumber: context.pullRequest?.number,
                        excludeUuid: current.uuid,
                        ...(current.createdAt && {
                            before: new Date(current.createdAt),
                        }),
                    },
                );
            if (!previous || previous.status !== AutomationStatus.ERROR) {
                return ran('previous_not_error');
            }
            onPrevious(previous.uuid);

            const rows =
                await this.automationExecutionService.findSuccessfulStageLogs(
                    previous.uuid,
                    KODY_RULES_REUSE_STAGE_NAME,
                );
            const mark = parseMark(rows?.[0]?.metadata);
            if (!mark) return ran('no_mark');
            if (mark.headSha !== headSha) return ran('head_changed');
            if (!baseRef || mark.baseRef !== baseRef) {
                return ran('base_changed');
            }

            const source = mark.reusedFrom ?? previous.uuid;
            // Both comment stages must have stored their findings: a stage
            // reads success even when its save was skipped or failed, and a
            // run stopped between them left only the PR-level ones.
            for (const stageName of COMMENT_STAGE_NAMES) {
                if (!(await this.savedFindings(source, stageName))) {
                    return ran('save_unconfirmed');
                }
            }

            const findings = await this.ruleFindingsOf(context, source);
            if (findings.some(needsAnotherRun)) {
                return ran('undelivered_findings');
            }
            // Findings the agent returned and nothing saved: the save was
            // skipped (too many files) or failed.
            if (mark.ruleFindings > 0 && findings.length === 0) {
                return ran('findings_not_saved');
            }

            return {
                reused: true,
                mark: {
                    headSha,
                    baseRef,
                    ruleFindings: mark.ruleFindings,
                    reusedFrom: source,
                },
            };
        } catch (error) {
            this.logger.warn({
                message: `[kody-rules-reuse] lookup failed for PR#${context.pullRequest?.number}; running the rules`,
                context: KodyRulesReuseService.name,
                error,
                metadata: this.logMeta(context),
            });
            return ran('lookup_failed');
        }
    }

    private async savedFindings(
        executionId: string,
        stageName: string,
    ): Promise<boolean> {
        const rows =
            await this.automationExecutionService.findSuccessfulStageLogs(
                executionId,
                stageName,
            );
        return rows?.[0]?.metadata?.suggestionsSaved === true;
    }

    /** The saved Kody Rules findings of one execution, statuses only. */
    private async ruleFindingsOf(
        context: CodeReviewPipelineContext,
        executionId: string,
    ): Promise<Array<{ priorityStatus?: string; deliveryStatus?: string }>> {
        const pr = await this.pullRequestsService.findByNumberAndRepositoryId(
            context.pullRequest?.number,
            String(context.repository?.id),
            context.organizationAndTeamData,
            {
                'files.suggestions.label': 1,
                'files.suggestions.executionId': 1,
                'files.suggestions.priorityStatus': 1,
                'files.suggestions.deliveryStatus': 1,
                'prLevelSuggestions.label': 1,
                'prLevelSuggestions.executionId': 1,
                'prLevelSuggestions.priorityStatus': 1,
                'prLevelSuggestions.deliveryStatus': 1,
            },
        );
        const all = [
            ...(pr?.files ?? []).flatMap((f) => f?.suggestions ?? []),
            ...(pr?.prLevelSuggestions ?? []),
        ];
        return all.filter(
            (s) =>
                s?.label === KODY_RULES_LABEL && s.executionId === executionId,
        );
    }

    private logMeta(context: CodeReviewPipelineContext) {
        return {
            organizationId: context.organizationAndTeamData?.organizationId,
            teamId: context.organizationAndTeamData?.teamId,
            prNumber: context.pullRequest?.number,
            repositoryId: context.repository?.id,
            executionUuid: context.pipelineMetadata?.lastExecution?.uuid,
        };
    }
}
