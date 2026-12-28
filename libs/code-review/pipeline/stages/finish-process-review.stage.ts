import { humanReviewCandidate } from '@libs/code-review/domain/approval/ready-for-human-review';
import {
    REVIEW_FINDINGS_UNVERIFIED,
    deliveredReviewFindingsHoldReason,
} from '@libs/code-review/domain/approval/verify-delivered-review-findings';
import { PullRequestState } from '@libs/core/domain/enums/pullRequestState.enum';
import {
    PULL_REQUESTS_SERVICE_TOKEN,
    IPullRequestsService,
} from '@libs/platformData/domain/pullRequests/contracts/pullRequests.service.contracts';
import { ImplementationStatus } from '@libs/platformData/domain/pullRequests/enums/implementationStatus.enum';
import { PlatformType } from '@libs/core/domain/enums/platform-type.enum';
import { usesNamedApprovalPolicies } from '@libs/code-review/domain/approval/migrate-review-settings';
import { BasePipelineStage } from '@libs/core/infrastructure/pipeline/abstracts/base-stage.abstract';
import { StageVisibility } from '@libs/core/infrastructure/pipeline/enums/stage-visibility.enum';
import { Injectable, Optional } from '@nestjs/common';
import {
    AUTOMATION_EXECUTION_SERVICE_TOKEN,
    IAutomationExecutionService,
} from '@libs/automation/domain/automationExecution/contracts/automation-execution.service';
import { AutomationType } from '@libs/automation/domain/automation/enum/automation-type';
import { CodeManagementService } from '@libs/platform/infrastructure/adapters/services/codeManagement.service';
import { createLogger } from '@libs/core/log/logger';
import { OrganizationAndTeamData } from '@libs/core/infrastructure/config/types/general/organizationAndTeamData';
import { CommentResult } from '@libs/core/infrastructure/config/types/general/codeReview.type';
import { DeliveryStatus } from '@libs/platformData/domain/pullRequests/enums/deliveryStatus.enum';
import { PullRequestReviewState } from '@libs/platform/domain/platformIntegrations/types/codeManagement/pullRequests.type';
import { NotificationService } from '@libs/notifications/application/notification.service';
import { PrAuthorRecipientResolver } from '@libs/notifications/application/pr-author-recipient.resolver';
import { NotificationEvent } from '@libs/notifications/domain/catalog/events';
import type { NotificationRecipient } from '@libs/notifications/domain/recipient';
import { approvalPrMetadataKey } from '@libs/code-review/domain/approval/approval-pr-metadata';
// SeverityLevel no longer used — request changes is driven by level classification
import { CodeReviewPipelineContext } from '../context/code-review-pipeline.context';
import { reviewErrorsBlockApproval } from '@libs/code-review/domain/approval/review-approval-errors';
import type { ApprovalDecision } from '@libs/code-review/domain/approval/approval-decision';
import { isCriticalFinding } from '@libs/code-review/domain/approval/own-change-request';
import { OwnChangeRequestService } from '../services/own-change-request.service';
import { reviewsOnlyIgnoredFiles } from '@libs/code-review/infrastructure/agents/custom-agents/custom-agent-scope';
import {
    approvalPolicyForPlatform,
    approvalPolicyFromConfig,
    UNCONFIRMED_APPROVAL_REASON,
    type UnconfirmedApproval,
} from '@libs/code-review/domain/approval/approval-decision';
import {
    COMMENT_MANAGER_SERVICE_TOKEN,
    ICommentManagerService,
} from '@libs/code-review/domain/contracts/CommentManagerService.contract';
import {
    currentApprovalDecision,
    isDecidedRun,
    newestDecidedRun,
} from '@libs/code-review/domain/approval/pr-decision-view';
import { reviewedHeadSha } from '../services/kody-rules-reuse.service';
import { Inject } from '@nestjs/common';

type ApprovalAttempt = {
    approved: boolean;
    unconfirmed?: Exclude<UnconfirmedApproval, 'unknown'>;
};

/** Critical problems a notification names; the rest are counted. */
const PROBLEMS_NAMED = 3;

@Injectable()
export class RequestChangesOrApproveStage extends BasePipelineStage<CodeReviewPipelineContext> {
    readonly stageName = 'RequestChangesOrApproveStage';
    readonly label = 'Finalizing Review';
    readonly visibility = StageVisibility.PRIMARY;
    readonly errorSeverity = 'partial' as const;

    private readonly logger = createLogger(RequestChangesOrApproveStage.name);

    constructor(
        private readonly codeManagementService: CodeManagementService,
        private readonly notificationService: NotificationService,
        private readonly prAuthorRecipientResolver: PrAuthorRecipientResolver,
        @Inject(COMMENT_MANAGER_SERVICE_TOKEN)
        private readonly commentManagerService: ICommentManagerService,
        private readonly ownChangeRequest: OwnChangeRequestService,
        @Inject(PULL_REQUESTS_SERVICE_TOKEN)
        private readonly pullRequests?: IPullRequestsService,
        @Optional()
        @Inject(AUTOMATION_EXECUTION_SERVICE_TOKEN)
        private readonly executions?: IAutomationExecutionService,
    ) {
        super();
    }

    /** The PR's ten newest code review runs, newest first. */
    private async recentRuns(context: CodeReviewPipelineContext) {
        const { data } =
            await this.executions!.findPullRequestExecutionsByOrganizationAndTeam(
                {
                    organizationAndTeamData: {
                        organizationId:
                            context.organizationAndTeamData.organizationId,
                        teamId: context.organizationAndTeamData.teamId,
                    },
                    repositoryIds: [context.repository.id],
                    automationType: AutomationType.AUTOMATION_CODE_REVIEW,
                    pullRequestNumber: context.pullRequest.number,
                    order: 'DESC',
                    skip: 0,
                    take: 10,
                },
            );
        return data;
    }

    /**
     * Kody's own earlier decision on this PR was an approval, so its comment
     * says approved and the approval on the PR is the one it made. An approval
     * that a person gave, or that outlived a later hold note, is not Kody's to
     * claim.
     *
     * `'standing'`: the newest decision was an out-of-scope run that left
     * Kody's approval on the PR (`approvalStands`). The approval is still
     * Kody's, but the comment now says "held", so the caller brings it back.
     *
     * The decision is the newest finished run's that recorded one, whatever its
     * status: a partial run approves and edits the note too, while
     * `lastExecution` is only the newest SUCCESS. A skipped run with no decision
     * is passed over. Falls back to `lastExecution` when the lookup fails.
     */
    private async previousApproval(
        context: CodeReviewPipelineContext,
    ): Promise<'approved' | 'standing' | undefined> {
        const kindOf = (data: Record<string, any> | null | undefined) => {
            const decision = currentApprovalDecision(data);
            if (decision?.approvalStands === true) return 'standing' as const;
            return decision?.kind === 'approve'
                ? ('approved' as const)
                : undefined;
        };
        const fromLastExecution = () =>
            kindOf(context.pipelineMetadata?.lastExecution);
        if (!this.executions) return fromLastExecution();
        try {
            const data = await this.recentRuns(context);
            const previous = newestDecidedRun(data);
            return previous
                ? kindOf(previous.dataExecution)
                : fromLastExecution();
        } catch (error) {
            this.logger.warn({
                message:
                    'Could not read the previous approval decision; using the last successful run',
                context: this.stageName,
                error,
            });
            return fromLastExecution();
        }
    }

    /**
     * Whether Kody's approval on the PR was given on the commits this run
     * reviewed. The approving run is the newest one that decided, passing
     * over the out-of-scope runs that left its approval in place.
     *
     * Only a known approval of the same head and base counts: with no
     * approving run on record, or when the runs cannot be read, the answer is
     * no, and the caller withdraws whatever approval of Kody's is there.
     */
    private async approvalIsOfReviewedCommits(
        context: CodeReviewPipelineContext,
    ): Promise<boolean> {
        const head =
            context.approvalDecision?.reviewedHeadSha ??
            reviewedHeadSha(context);
        const base =
            context.approvalDecision?.reviewedBaseSha ??
            context.pullRequest?.base?.sha;
        if (!head) return false;

        let decided: Array<Record<string, any> | null | undefined>;
        if (!this.executions) {
            decided = [context.pipelineMetadata?.lastExecution];
        } else {
            try {
                const data = await this.recentRuns(context);
                decided = data
                    .filter(isDecidedRun)
                    .map((run) => run.dataExecution);
            } catch (error) {
                this.logger.warn({
                    message:
                        'Could not read which commits Kody approved; treating its approval as given on other commits',
                    context: this.stageName,
                    error,
                });
                return false;
            }
        }

        for (const data of decided) {
            const decision = currentApprovalDecision(data);
            if (decision?.approvalStands === true) continue;
            return (
                decision?.kind === 'approve' &&
                decision.reviewedHeadSha === head &&
                (!base ||
                    !decision.reviewedBaseSha ||
                    decision.reviewedBaseSha === base)
            );
        }
        return false;
    }

    /**
     * An out-of-scope run under named policies does not dismiss an approval
     * of the commits it reviewed (a policy was edited, the PR is the same).
     * When that approval is Kody's (the run before approved or kept
     * it), the decision says so, so a later review that finds the approval
     * still there knows it is Kody's and not a person's.
     */
    private async markStandingApproval(
        context: CodeReviewPipelineContext,
    ): Promise<CodeReviewPipelineContext> {
        try {
            if (!(await this.previousApproval(context))) return context;
            const status =
                await this.codeManagementService.getReviewStatusByPullRequest({
                    organizationAndTeamData: context.organizationAndTeamData,
                    repository: context.repository,
                    prNumber: context.pullRequest.number,
                });
            if (status !== PullRequestReviewState.APPROVED) return context;
            return this.updateContext(context, (draft) => {
                draft.approvalDecision = {
                    ...context.approvalDecision!,
                    approvalStands: true as const,
                };
            });
        } catch (error) {
            this.logger.warn({
                message:
                    'Could not tell whether Kody’s approval still stands; leaving the decision as it is',
                context: this.stageName,
                error,
            });
            return context;
        }
    }

    protected async executeStage(
        context: CodeReviewPipelineContext,
    ): Promise<CodeReviewPipelineContext> {
        const {
            lineComments,
            pullRequest,
            organizationAndTeamData,
            repository,
            codeReviewConfig,
        } = context;
        const prNumber = pullRequest.number;
        const approvalMetadata = {
            organizationId: organizationAndTeamData.organizationId,
            teamId: organizationAndTeamData.teamId,
            repositoryId: repository.id,
            prNumber,
        };

        // This run judged only its own findings; earlier reviews of the PR
        // may have left threads open. A policy approval becomes a hold, which
        // the branch below dismisses and explains; plain approval just skips.
        const findingsHold = this.approvalWouldBeAttempted(context)
            ? await this.earlierFindingsHoldReason(context, approvalMetadata)
            : undefined;
        if (findingsHold && context.approvalDecision) {
            const decision = context.approvalDecision;
            context = this.updateContext(context, (draft) => {
                draft.approvalDecision = {
                    ...decision,
                    kind: 'hold',
                    reason: findingsHold,
                };
            });
        }

        if (
            codeReviewConfig?.pullRequestApprovalActive &&
            (context.approvalDecision?.kind === 'hold' ||
                context.approvalDecision?.kind === 'out-of-scope')
        ) {
            try {
                // Under named policies a PR that matches none keeps Kody's
                // approval only while it is the PR that was approved: a
                // policy edit does not withdraw it, commits pushed since do.
                const policyNoMatch =
                    usesNamedApprovalPolicies(codeReviewConfig) &&
                    context.approvalDecision.kind === 'out-of-scope' &&
                    (await this.approvalIsOfReviewedCommits(context));
                const dismissed = policyNoMatch
                    ? 0
                    : await this.codeManagementService.dismissOwnPullRequestApprovals(
                          {
                              organizationAndTeamData,
                              repository,
                              prNumber,
                              reason: context.approvalDecision.reason,
                          },
                      );
                if (context.approvalDecision.kind === 'hold') {
                    await this.commentManagerService.postApprovalReason(
                        organizationAndTeamData,
                        prNumber,
                        repository,
                        context.approvalDecision.reason,
                        'hold',
                    );
                }
                // Out of scope: a PR Kody approved says why it no longer is;
                // one that never had a reason note keeps not getting one, but
                // an earlier note (an old hold reason) is brought up to date.
                if (context.approvalDecision.kind === 'out-of-scope') {
                    if (policyNoMatch) {
                        context = await this.markStandingApproval(context);
                    }
                    try {
                        await this.commentManagerService.postApprovalReason(
                            organizationAndTeamData,
                            prNumber,
                            repository,
                            context.approvalDecision.reason,
                            'hold',
                            {
                                onlyIfPresent:
                                    !usesNamedApprovalPolicies(
                                        codeReviewConfig,
                                    ) && dismissed === 0,
                            },
                        );
                    } catch (error) {
                        this.logger.warn({
                            message: `Could not update Kody's approval status for PR#${prNumber}`,
                            context: this.stageName,
                            error,
                            metadata: approvalMetadata,
                        });
                        // Refreshing an old note on a PR with nothing to
                        // dismiss is cosmetic: it must not mark the review
                        // as completed with issues.
                        if (dismissed > 0) {
                            context = this.updateContext(context, (draft) => {
                                draft.errors ??= [];
                                draft.errors.push({
                                    stage: this.stageName,
                                    substage: 'approval-reason-publication',
                                    severity: 'partial',
                                    error,
                                });
                            });
                        }
                    }
                }
            } catch (error) {
                this.logger.error({
                    message: `Could not dismiss Kody's earlier approval for PR#${prNumber}`,
                    context: this.stageName,
                    error,
                    metadata: approvalMetadata,
                });
                context = this.updateContext(context, (draft) => {
                    draft.errors ??= [];
                    draft.errors.push({
                        stage: this.stageName,
                        substage: 'dismiss-prior-approval',
                        severity: 'partial',
                        error,
                    });
                });
            }
        }

        if (!lineComments) {
            this.logger.warn({
                message: `No line comments available for PR#${pullRequest.number}, skipping request changes/approve`,
                context: this.stageName,
            });
            return context;
        }

        // Solicitar mudanças se houver comentários críticos
        await this.requestChangesIfCritical(
            codeReviewConfig.isRequestChangesActive,
            pullRequest.number,
            organizationAndTeamData,
            repository,
            lineComments,
        );
        await this.notifyCriticalProblems(context, lineComments);

        // Any non-empty severity blocks auto-approve so we never signal
        // "all good" on a degraded run. The user-facing message tells
        // them which auxiliary checks failed and where to look for the
        // details; here we just refuse to approve.
        //
        // Exception: SUMMARY_GENERATION_FAILED_REASON (#1844). By the time
        // this stage runs, the pipeline has already posted the actual review
        // output — PR-level + line comments — in createPrLevelCommentsStage /
        // createFileCommentsStage, several stages before this one. A failure
        // to generate the PR-summary narrative afterward says nothing about
        // whether that already-posted review is trustworthy; it only means a
        // decorative recap is missing. Blocking approve on it penalized a
        // fully-delivered, zero-finding review for an unrelated cosmetic step
        // — proved with a regression test before this fix (a clean PR with
        // ONLY that error never called approvePullRequest). Every OTHER
        // partial/critical error still blocks, unchanged.
        const reviewHasFailures = reviewErrorsBlockApproval(context.errors);

        // `@kody -v <agent>` runs one custom agent and none of the built-in
        // ones (#2172): finding nothing there says nothing about the PR as a
        // whole, so it never approves.
        const requiresConditionalDecision =
            this.requiresConditionalDecision(context);
        const approvalAttemptAt = new Date().toISOString();
        const { approved, unconfirmed } = findingsHold
            ? { approved: false, unconfirmed: undefined }
            : await this.approvePullRequest(
                  codeReviewConfig.pullRequestApprovalActive &&
                      !context.onlyCustomAgent &&
                      !reviewsOnlyIgnoredFiles(context),
                  lineComments.length +
                      (requiresConditionalDecision
                          ? (context.prLevelCommentResults?.length ?? 0)
                          : 0),
                  organizationAndTeamData,
                  pullRequest.number,
                  repository,
                  reviewHasFailures,
                  context.approvalDecision,
                  requiresConditionalDecision,
              );

        if (approved) {
            const headSha =
                context.approvalDecision?.reviewedHeadSha ??
                pullRequest.head?.sha;
            const baseSha =
                context.approvalDecision?.reviewedBaseSha ??
                pullRequest.base?.sha;
            if (headSha && baseSha) {
                context = this.updateContext(context, (draft) => {
                    draft.kodyApproved = { headSha, baseSha };
                });
            }
            if (
                requiresConditionalDecision &&
                context.approvalDecision?.kind === 'approve'
            ) {
                try {
                    await this.commentManagerService.postApprovalReason(
                        organizationAndTeamData,
                        pullRequest.number,
                        repository,
                        context.approvalDecision.reason,
                        'approve',
                        context.approvalDecision.reviewedHeadSha &&
                            context.approvalDecision.reviewedBaseSha
                            ? {
                                  confirmedApproval: {
                                      occurredAt: approvalAttemptAt,
                                      headSha:
                                          context.approvalDecision
                                              .reviewedHeadSha,
                                      baseSha:
                                          context.approvalDecision
                                              .reviewedBaseSha,
                                  },
                              }
                            : undefined,
                    );
                } catch (error) {
                    this.logger.warn({
                        message: 'Could not post automatic approval reason',
                        context: this.stageName,
                        error,
                        metadata: approvalMetadata,
                    });
                    context = this.updateContext(context, (draft) => {
                        draft.errors ??= [];
                        draft.errors.push({
                            stage: this.stageName,
                            substage: 'approval-reason-publication',
                            severity: 'partial',
                            error,
                        });
                    });
                }
            }
            await this.notifyAutoApproved(context);
        }

        if (!approved && context.approvalDecision?.kind === 'approve') {
            const reason =
                UNCONFIRMED_APPROVAL_REASON[unconfirmed ?? 'unknown'];
            const previous =
                unconfirmed === 'already-approved'
                    ? await this.previousApproval(context)
                    : undefined;
            const alreadyApproved = previous !== undefined;
            const approveReason = context.approvalDecision.reason;
            context = this.updateContext(context, (draft) => {
                draft.approvalDecision = {
                    ...context.approvalDecision,
                    kind: 'hold',
                    reason,
                    ...(alreadyApproved && { alreadyApproved: true as const }),
                };
            });
            try {
                const status =
                    await this.codeManagementService.getReviewStatusByPullRequest(
                        { organizationAndTeamData, repository, prNumber },
                    );
                // An existing host approval is not a submission by this run.
                // Preserve its note while recording that this run did not approve.
                if (status !== PullRequestReviewState.APPROVED)
                    await this.commentManagerService.postApprovalReason(
                        organizationAndTeamData,
                        prNumber,
                        repository,
                        reason,
                        'hold',
                    );
                // The last run left the approval and said "held": the PR is
                // approved again for the policies, so the comment says so too.
                else if (previous === 'standing')
                    await this.commentManagerService.postApprovalReason(
                        organizationAndTeamData,
                        prNumber,
                        repository,
                        approveReason,
                        'approve',
                    );
            } catch (error) {
                context = this.updateContext(context, (draft) => {
                    draft.errors ??= [];
                    draft.errors.push({
                        stage: this.stageName,
                        substage: 'approval-reason-publication',
                        severity: 'partial',
                        error,
                    });
                    // The note still says "held": keep the mark so the next
                    // review rewrites it, nothing else would.
                    if (previous === 'standing' && draft.approvalDecision)
                        draft.approvalDecision.approvalStands = true;
                });
            }
        }

        this.logger.log({
            message: `Finished processing PR#${pullRequest.number}`,
            context: this.stageName,
            metadata: {
                lineCommentsCount: lineComments.length,
                organizationId: organizationAndTeamData.organizationId,
                teamId: organizationAndTeamData.teamId,
            },
        });

        if (!humanReviewCandidate(context)) return context;
        try {
            const request = { organizationAndTeamData, repository, prNumber };
            const stored = await this.pullRequests?.findByNumberAndRepositoryId(
                prNumber,
                repository.id,
                organizationAndTeamData,
                {
                    'files.suggestions.comment': 1,
                    'files.suggestions.deliveryStatus': 1,
                    'files.suggestions.implementationStatus': 1,
                    'files.suggestions.singleCommentId': 1,
                },
            );
            if (!stored) return context;
            const pending = stored.files
                .flatMap((file) => file.suggestions ?? [])
                .filter(
                    (suggestion) =>
                        suggestion.deliveryStatus === DeliveryStatus.SENT &&
                        // A single-comment agent's finding has no thread of
                        // its own to verify; its PR-level comment carries it.
                        !suggestion.singleCommentId &&
                        suggestion.implementationStatus !==
                            ImplementationStatus.IMPLEMENTED,
                );
            const hold = await deliveredReviewFindingsHoldReason(
                pending,
                { lineFindings: 0 },
                context.platformType,
                () => this.loadReviewComments(context),
            );
            if (hold && hold !== 'Review findings remain unresolved.')
                return context;
            const live = await this.codeManagementService.getPullRequest(
                {
                    ...request,
                    includeLabels:
                        !!hold ||
                        !!context.approvalDecision?.reviewedMetadataKey,
                },
                context.platformType,
            );
            if (
                live?.head?.sha !== pullRequest.head.sha ||
                live?.base?.sha !== pullRequest.base.sha ||
                live.state !== 'open'
            )
                return context;
            if (
                context.approvalDecision?.reviewedMetadataKey &&
                approvalPrMetadataKey(live) !==
                    context.approvalDecision.reviewedMetadataKey
            )
                return context;
            return this.updateContext(context, (draft) => {
                if (hold) {
                    draft.unresolvedHumanReview = {
                        commentIds: pending.map((item) =>
                            String(item.comment.id),
                        ),
                        metadataKey: approvalPrMetadataKey(live),
                    };
                } else draft.noPendingReviewFindings = true;
            });
        } catch {
            this.logger.warn({
                message: 'Could not verify human review readiness',
                context: this.stageName,
                metadata: approvalMetadata,
            });
            return context;
        }
    }

    private requiresConditionalDecision(
        context: CodeReviewPipelineContext,
    ): boolean {
        const config = context.codeReviewConfig;
        const approvalPolicy = approvalPolicyForPlatform(
            approvalPolicyFromConfig(config),
            context.platformType,
        );
        return !!(
            usesNamedApprovalPolicies(config) ||
            !!config.reviewSettingsError ||
            approvalPolicy.labels?.length ||
            approvalPolicy.authors?.length ||
            approvalPolicy.assessRisk ||
            approvalPolicy.sensitivePaths?.length
        );
    }

    /** Whether this run, judged on its own, goes on to approve the PR. */
    private approvalWouldBeAttempted(
        context: CodeReviewPipelineContext,
    ): boolean {
        const config = context.codeReviewConfig;
        if (
            !config?.pullRequestApprovalActive ||
            context.onlyCustomAgent ||
            reviewsOnlyIgnoredFiles(context) ||
            !Array.isArray(context.lineComments) ||
            reviewErrorsBlockApproval(context.errors)
        )
            return false;
        const requiresConditionalDecision =
            this.requiresConditionalDecision(context);
        const findings =
            context.lineComments.length +
            (requiresConditionalDecision
                ? (context.prLevelCommentResults?.length ?? 0)
                : 0);
        if (findings > 0) return false;
        return context.approvalDecision
            ? context.approvalDecision.kind === 'approve'
            : !requiresConditionalDecision;
    }

    /**
     * Why findings Kody delivered on earlier reviews of this PR hold approval,
     * by the same rule as the approval check. A failed read holds.
     */
    private async earlierFindingsHoldReason(
        context: CodeReviewPipelineContext,
        approvalMetadata: Record<string, unknown>,
    ): Promise<string | undefined> {
        const { organizationAndTeamData, repository, pullRequest } = context;
        try {
            // Every PR state: a stale stored state must not hide a finding.
            const stored =
                await this.pullRequests?.findPullRequestsWithDeliveredSuggestions(
                    organizationAndTeamData.organizationId,
                    [pullRequest.number],
                    [
                        PullRequestState.OPENED,
                        PullRequestState.CLOSED,
                        PullRequestState.MERGED,
                    ],
                    [
                        {
                            repositoryId: repository.id,
                            number: pullRequest.number,
                        },
                    ],
                );
            // A read that returns no list says nothing about the findings.
            const listed =
                Array.isArray(stored) &&
                stored.every((pr) => Array.isArray(pr?.suggestions));
            const delivered = listed
                ? stored.flatMap((pr) => pr.suggestions)
                : [];
            const reason = listed
                ? await deliveredReviewFindingsHoldReason(
                      delivered,
                      { lineFindings: 0, lineCommentIds: [] },
                      context.platformType,
                      () => this.loadReviewComments(context),
                  )
                : REVIEW_FINDINGS_UNVERIFIED;
            this.logger.log({
                message: reason
                    ? `Holding auto-approval for PR#${pullRequest.number}: ${reason}`
                    : `No open findings from earlier reviews of PR#${pullRequest.number}`,
                context: this.stageName,
                metadata: {
                    ...approvalMetadata,
                    platformType: context.platformType,
                    deliveredFindings: delivered.length,
                    findingsListed: listed,
                    decision: context.approvalDecision?.kind ?? 'none',
                    reason,
                },
            });
            return reason;
        } catch (error) {
            this.logger.warn({
                message: `Could not verify earlier review findings for PR#${pullRequest.number}; holding auto-approval`,
                context: this.stageName,
                error,
                metadata: {
                    ...approvalMetadata,
                    platformType: context.platformType,
                },
            });
            return REVIEW_FINDINGS_UNVERIFIED;
        }
    }

    private loadReviewComments(context: CodeReviewPipelineContext) {
        const request = {
            organizationAndTeamData: context.organizationAndTeamData,
            repository: context.repository,
            prNumber: context.pullRequest.number,
        };
        return context.platformType === PlatformType.GITHUB
            ? this.codeManagementService.getPullRequestReviewThreads(
                  request,
                  context.platformType,
              )
            : this.codeManagementService.getPullRequestReviewComments(
                  request,
                  context.platformType,
              );
    }

    /**
     * Solicita mudanças no PR se houver comentários críticos
     */
    private async requestChangesIfCritical(
        isRequestChanges: boolean,
        prNumber: number,
        organizationAndTeamData: OrganizationAndTeamData,
        repository: { id: string; name: string },
        lineComments: CommentResult[],
    ): Promise<void> {
        try {
            if (!isRequestChanges) {
                return;
            }

            // A finding that never reached the PR could never be resolved
            // there, so only delivered ones are behind the request.
            const criticalComments = deliveredCritical(lineComments);

            if (criticalComments.length === 0) {
                return;
            }

            // Recorded before it is made: the record is what lets the request
            // leave later, with or without an approval.
            const findings = criticalComments.map((comment) => {
                const commentId = comment.codeReviewFeedbackData?.commentId;
                return {
                    suggestionId:
                        comment.comment.suggestion?.id ||
                        comment.codeReviewFeedbackData?.suggestionId ||
                        '',
                    commentId:
                        commentId === undefined || commentId === null
                            ? ''
                            : String(commentId),
                };
            });
            const requestedAt = await this.ownChangeRequest.record({
                organizationAndTeamData,
                repository,
                prNumber,
                suggestionIds: findings
                    .map((finding) => finding.suggestionId)
                    .filter(Boolean),
                commentIds: findings
                    .map((finding) => finding.commentId)
                    .filter(Boolean),
                findingComments: findings.filter(
                    (finding) => finding.suggestionId && finding.commentId,
                ),
            });
            if (!requestedAt) {
                this.logger.warn({
                    message: `Not requesting changes for PR#${prNumber}: the request could not be recorded, so it could never be taken back`,
                    context: this.stageName,
                    metadata: {
                        organizationAndTeamData,
                        repositoryId: repository.id,
                        prNumber,
                        criticalComments: criticalComments.length,
                    },
                });
                return;
            }

            this.logger.log({
                message: `Requesting changes for PR#${prNumber} due to ${criticalComments.length} critical comments`,
                context: this.stageName,
            });

            const requested =
                await this.codeManagementService.requestChangesPullRequest({
                    organizationAndTeamData,
                    prNumber,
                    repository,
                    criticalComments,
                });
            const summaryCommentId = requested
                ? requested.summaryCommentId
                : undefined;
            if (summaryCommentId) {
                await this.ownChangeRequest.recordSummary({
                    organizationAndTeamData,
                    repository,
                    prNumber,
                    requestedAt,
                    summaryCommentId,
                });
            }
        } catch (error) {
            this.logger.error({
                message: `Error requesting changes for PR#${prNumber}`,
                error,
                context: this.stageName,
            });
        }
    }

    /**
     * Aprova o PR se não houver comentários. Returns true when the PR
     * transitioned from unapproved to approved in this call (i.e. the
     * caller should fire the auto-approved notification). Returns false
     * when the approve was skipped (config off, comments present, or
     * already approved) or when the approve threw.
     */
    private async approvePullRequest(
        pullRequestApprovalActive: boolean,
        lineCommentsLength: number,
        organizationAndTeamData: OrganizationAndTeamData,
        prNumber: number,
        repository: { id: string; name: string },
        reviewHasFailures: boolean,
        approvalDecision?: ApprovalDecision,
        requiresConditionalDecision = false,
    ): Promise<ApprovalAttempt> {
        try {
            if (!pullRequestApprovalActive || lineCommentsLength > 0) {
                return { approved: false };
            }

            if (requiresConditionalDecision && !approvalDecision) {
                this.logger.warn({
                    message: `Holding auto-approval for PR#${prNumber}: conditional decision is unavailable`,
                    context: this.stageName,
                });
                return { approved: false };
            }

            if (approvalDecision && approvalDecision.kind !== 'approve') {
                this.logger.log({
                    message: `Holding auto-approval for PR#${prNumber}: ${approvalDecision.reason}`,
                    context: this.stageName,
                });
                return { approved: false };
            }

            // Any failure (critical or partial) means we couldn't fully
            // analyze the PR — 0 line comments here is unanalyzed, not
            // clean. Approving here would signal "all good" when the
            // truth is "we couldn't tell." User must re-run (`@kody
            // review` after fixing the cause) before auto-approve can
            // re-engage.
            if (reviewHasFailures) {
                this.logger.log({
                    message: `Skipping auto-approve for PR#${prNumber} because the review had failures`,
                    context: this.stageName,
                    metadata: {
                        prNumber,
                        repository,
                    },
                });
                return { approved: false };
            }

            const status =
                await this.codeManagementService.getReviewStatusByPullRequest({
                    organizationAndTeamData,
                    prNumber,
                    repository,
                });

            if (status === PullRequestReviewState.APPROVED) {
                this.logger.log({
                    message: `PR#${prNumber} is already approved, skipping approval`,
                    metadata: { currentStatus: status, prNumber, repository },
                    context: this.stageName,
                });
                return { approved: false, unconfirmed: 'already-approved' };
            }

            if (approvalDecision?.reviewedHeadSha) {
                const current = await this.codeManagementService.getPullRequest(
                    {
                        organizationAndTeamData,
                        prNumber,
                        repository,
                        ...(approvalDecision.reviewedMetadataKey
                            ? { includeLabels: true }
                            : {}),
                    },
                );
                // No snapshot to compare is unknown, not "the PR changed".
                if (!current?.head?.sha || !current?.base?.sha)
                    return { approved: false };
                if (
                    current.head.sha !== approvalDecision.reviewedHeadSha ||
                    current.base.sha !== approvalDecision.reviewedBaseSha ||
                    (approvalDecision.reviewedMetadataKey &&
                        approvalPrMetadataKey(current) !==
                            approvalDecision.reviewedMetadataKey)
                )
                    return { approved: false, unconfirmed: 'pr-changed' };
            }

            const message =
                status === PullRequestReviewState.CHANGES_REQUESTED
                    ? `Clearing previous requested changes by approving PR#${prNumber}.`
                    : `Approving PR#${prNumber} as no new issues were found and status is clear.`;

            this.logger.log({
                message,
                metadata: { currentStatus: status, prNumber, repository },
                context: this.stageName,
            });

            let result: unknown;
            let threw = false;
            try {
                result = await this.codeManagementService.approvePullRequest({
                    organizationAndTeamData,
                    prNumber,
                    repository,
                    ...(approvalDecision?.reviewedHeadSha
                        ? { headSha: approvalDecision.reviewedHeadSha }
                        : {}),
                });
            } catch (error) {
                threw = true;
                this.logger.error({
                    message: `Error approving PR#${prNumber}`,
                    error,
                    context: this.stageName,
                });
            }
            // The host is the source of truth: an adapter may swallow a
            // refusal (Bitbucket and Azure return null) and a call that threw
            // may have gone through. Only a read that shows no approval says
            // refused. A call that did not throw is retried once on a failed
            // read, so a rate limit does not turn a landed approval into a hold.
            const readStatus = () =>
                this.codeManagementService
                    .getReviewStatusByPullRequest({
                        organizationAndTeamData,
                        prNumber,
                        repository,
                    })
                    .catch(() => undefined);
            let after = await readStatus();
            if (!after && !threw) after = await readStatus();
            if (after === PullRequestReviewState.APPROVED)
                return { approved: true };
            if (after)
                return { approved: false, unconfirmed: 'provider-refused' };
            // The read failed: a call that returned something and did not throw
            // is as good as before; a swallowed null or a throw stays unknown.
            return !threw && result !== null
                ? { approved: true }
                : { approved: false };
        } catch (error) {
            this.logger.error({
                message: `Error approving PR#${prNumber}`,
                error,
                context: this.stageName,
            });
            return { approved: false };
        }
    }

    /**
     * Notify the PR author that their pull request was auto-approved.
     * Best-effort: any unexpected error is swallowed (never break the
     * review pipeline over a notification). Without an author who is a
     * Kodus user, only the organization's chat can hear of it.
     */
    private async notifyAutoApproved(
        context: CodeReviewPipelineContext,
    ): Promise<void> {
        try {
            const { pullRequest, organizationAndTeamData, repository } =
                context;
            await this.notificationService.emit({
                event: NotificationEvent.REVIEW_AUTO_APPROVED,
                payload: {
                    prUrl: (pullRequest?.url as string) ?? '',
                    repoName: repository?.name ?? '',
                    approvedAt: new Date().toISOString(),
                },
                organizationId: organizationAndTeamData.organizationId,
                teamId: organizationAndTeamData.teamId,
                recipients: await this.authorOf(context),
            });
        } catch (error) {
            this.logger.error({
                message: 'Failed to emit review.auto_approved notification',
                error:
                    error instanceof Error ? error : new Error(String(error)),
                context: this.stageName,
            });
        }
    }

    /** Tells the team about critical problems this run left on the PR. */
    private async notifyCriticalProblems(
        context: CodeReviewPipelineContext,
        lineComments: CommentResult[],
    ): Promise<void> {
        const critical = deliveredCritical(lineComments);
        if (!critical.length) return;
        const { pullRequest, organizationAndTeamData, repository } = context;
        try {
            await this.notificationService.emit({
                event: NotificationEvent.REVIEW_CRITICAL_PROBLEMS,
                payload: {
                    prNumber: pullRequest.number,
                    prTitle: pullRequest.title,
                    prUrl: (pullRequest.url as string) ?? '',
                    repoName: repository.name,
                    repositoryId: repository.id,
                    count: critical.length,
                    problems: critical
                        .map(
                            ({ comment }) =>
                                comment.suggestion?.oneSentenceSummary,
                        )
                        .filter((summary): summary is string => !!summary)
                        .slice(0, PROBLEMS_NAMED),
                },
                organizationId: organizationAndTeamData.organizationId,
                teamId: organizationAndTeamData.teamId,
                recipients: await this.authorOf(context),
            });
        } catch (error) {
            this.logger.error({
                message: 'Failed to emit review.critical_problems notification',
                error,
                context: this.stageName,
                metadata: {
                    organizationAndTeamData,
                    repositoryId: repository.id,
                    prNumber: pullRequest.number,
                },
            });
        }
    }

    /** The author of the PR, when they are a Kodus user and not a bot. */
    private async authorOf({
        pullRequest,
        organizationAndTeamData,
    }: CodeReviewPipelineContext): Promise<NotificationRecipient[]> {
        const author = pullRequest?.user as PullRequestAuthor | undefined;
        const recipient = await this.prAuthorRecipientResolver.resolve(
            {
                id: author?.id ?? author?.uuid,
                email: author?.email,
                login: author?.login ?? author?.username,
            },
            organizationAndTeamData.organizationId,
        );
        return recipient ? [recipient] : [];
    }
}

/** As each provider sends it. */
interface PullRequestAuthor {
    id?: string | number;
    uuid?: string;
    email?: string;
    login?: string;
    username?: string;
}

/** Critical findings that reached the pull request. */
const deliveredCritical = (lineComments: CommentResult[]): CommentResult[] =>
    lineComments.filter(
        ({ deliveryStatus, comment }) =>
            deliveryStatus === DeliveryStatus.SENT &&
            !!comment.suggestion &&
            isCriticalFinding(comment.suggestion),
    );
