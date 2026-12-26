/**
 * @license
 * Kodus Tech. All rights reserved.
 */
import {
    readyForHumanReview,
    humanReviewCandidate,
} from '@libs/code-review/domain/approval/ready-for-human-review';

import type { RequestedReviewMode } from '@libs/code-review/domain/review-mode';
import type { ReviewCommandAccess } from '@libs/platform/application/services/commenter-access';
import { ultraReviewRecord } from '@libs/code-review/domain/ultra-review-record';
import { createLogger } from '@libs/core/log/logger';
import { Inject, Injectable } from '@nestjs/common';

import { AutomationStatus } from '@libs/automation/domain/automation/enum/automation-status';
import { reviewErrorsBlockApproval } from '@libs/code-review/domain/approval/review-approval-errors';
import {
    ForgejoReaction,
    GitHubReaction,
    GitlabReaction,
    Reaction,
    ReviewStatusReaction,
} from '@libs/code-review/domain/codeReviewFeedback/enums/codeReviewCommentReaction.enum';
import { withFallbackWarnings } from '@libs/code-review/infrastructure/agents/engine/review-warnings';
import { CodeReviewPipelineContext } from '@libs/code-review/pipeline/context/code-review-pipeline.context';
import { describePipelineError } from '@libs/code-review/utils/describe-pipeline-error';
import { OrganizationParametersKey } from '@libs/core/domain/enums';
import { PlatformType } from '@libs/core/domain/enums/platform-type.enum';
import { OrganizationAndTeamData } from '@libs/core/infrastructure/config/types/general/organizationAndTeamData';
import { PipelineFactory } from '@libs/core/infrastructure/pipeline/services/pipeline-factory.service';
import { Role } from '@libs/identity/domain/permissions/enums/permissions.enum';
import {
    IUsersService,
    USER_SERVICE_TOKEN,
} from '@libs/identity/domain/user/contracts/user.service.contract';
import {
    IOrganizationService,
    ORGANIZATION_SERVICE_TOKEN,
} from '@libs/organization/domain/organization/contracts/organization.service.contract';
import {
    IOrganizationParametersService,
    ORGANIZATION_PARAMETERS_SERVICE_TOKEN,
} from '@libs/organization/domain/organizationParameters/contracts/organizationParameters.service.contract';
import { CodeManagementService } from '@libs/platform/infrastructure/adapters/services/codeManagement.service';
import { recordModelFailovers } from '@libs/llm/model-failover';
import { TelemetryService } from '@libs/telemetry/application/services/telemetry.service';
import { PermissionValidationService } from '@libs/ee/shared/services/permissionValidation.service';
import { isSkipReason } from '@libs/code-review/pipeline/constants/skip-reason';
import { SkipNoticeService } from './skip-notice/skip-notice.service';
import { skipNoticeContext } from './skip-notice/skip-notices';

/** The notice a skipped run posted on the PR, stored on its execution. */
type PostedSkipNotice = { reason: string; postedAt: string };

/**
 * The minimum needed to answer a user on the PR outside the pipeline —
 * a refusal happens before any pipeline context exists.
 */
export type CommandReviewFeedbackTarget = {
    organizationAndTeamData: OrganizationAndTeamData;
    repository: { id: string; name: string };
    pullRequest: { number: number };
    platformType: PlatformType;
    triggerCommentId?: number | string;
};

@Injectable()
export class CodeReviewHandlerService {
    private readonly logger = createLogger(CodeReviewHandlerService.name);

    private readonly reactionMap = {
        [PlatformType.GITHUB]: {
            [ReviewStatusReaction.START]: GitHubReaction.ROCKET,
            [ReviewStatusReaction.SUCCESS]: GitHubReaction.HOORAY,
            [ReviewStatusReaction.ERROR]: GitHubReaction.CONFUSED,
            [ReviewStatusReaction.SKIP]: GitHubReaction.EYES,
        },
        [PlatformType.GITLAB]: {
            [ReviewStatusReaction.START]: GitlabReaction.ROCKET,
            [ReviewStatusReaction.SUCCESS]: GitlabReaction.TADA,
            [ReviewStatusReaction.ERROR]: GitlabReaction.CONFUSED,
            [ReviewStatusReaction.SKIP]: GitlabReaction.EYES,
        },
        [PlatformType.FORGEJO]: {
            [ReviewStatusReaction.START]: ForgejoReaction.ROCKET,
            [ReviewStatusReaction.SUCCESS]: ForgejoReaction.HOORAY,
            [ReviewStatusReaction.ERROR]: ForgejoReaction.CONFUSED,
            [ReviewStatusReaction.SKIP]: ForgejoReaction.EYES,
        },
    };

    constructor(
        @Inject('PIPELINE_PROVIDER')
        private readonly pipelineFactory: PipelineFactory<CodeReviewPipelineContext>,
        private readonly codeManagement: CodeManagementService,
        @Inject(ORGANIZATION_PARAMETERS_SERVICE_TOKEN)
        private readonly organizationParametersService: IOrganizationParametersService,
        private readonly telemetry: TelemetryService,
        @Inject(ORGANIZATION_SERVICE_TOKEN)
        private readonly organizationService: IOrganizationService,
        @Inject(USER_SERVICE_TOKEN)
        private readonly usersService: IUsersService,
        private readonly permissionValidationService: PermissionValidationService,
        private readonly skipNoticeService: SkipNoticeService,
    ) {}

    /**
     * Atomic-ish "first review" claim per organization. Reads the
     * `FIRST_REVIEW_AT` parameter and only fires telemetry + writes the
     * marker if no prior marker exists. A rare race between two concurrent
     * first reviews could fire the event twice — acceptable for a once-per-
     * org-lifetime milestone.
     */
    private async captureFirstReviewIfNeeded(
        organizationAndTeamData: OrganizationAndTeamData,
        repository: { id?: string; name?: string },
        pullRequestNumber: number | undefined,
        platformType: string,
    ): Promise<void> {
        const { organizationId, teamId } = organizationAndTeamData;
        if (!organizationId) return;

        try {
            const existing = await this.organizationParametersService.findByKey(
                OrganizationParametersKey.FIRST_REVIEW_AT,
                { organizationId },
            );
            if (existing) return;

            await this.organizationParametersService.createOrUpdateConfig(
                OrganizationParametersKey.FIRST_REVIEW_AT,
                new Date().toISOString(),
                { organizationId },
            );

            // Best-effort hydration: org name + owner email/name make the
            // milestone notification actionable (Discord/email). If any
            // lookup fails we still fire telemetry with whatever we have —
            // the milestone marker is the source of truth, names are gravy.
            const [org, owner, members] = await Promise.all([
                this.organizationService
                    .findOne({ uuid: organizationId })
                    .catch(() => undefined),
                this.usersService
                    .findOne({
                        organization: { uuid: organizationId },
                        role: Role.OWNER,
                    } as any)
                    .catch(() => undefined),
                // Real engineering team size from the connected git org — the
                // strongest lead-scoring signal, and only reachable here since
                // Kodus holds the per-org git installation auth. Deferred via
                // `Promise.resolve().then` so even a synchronous throw becomes a
                // caught rejection and never drops the milestone telemetry.
                Promise.resolve()
                    .then(() =>
                        this.codeManagement.getListMembers({
                            organizationAndTeamData,
                        }),
                    )
                    .catch(() => undefined),
            ]);

            const orgMemberCount = Array.isArray(members)
                ? members.length
                : undefined;

            await this.telemetry.firstReviewCompleted({
                organizationId,
                organizationName: org?.name,
                teamId,
                repositoryId: repository?.id,
                repositoryName: repository?.name,
                pullRequestNumber,
                platform: platformType,
                ownerEmail: owner?.email,
                ownerId: owner?.uuid,
                orgMemberCount,
            });
        } catch (error) {
            this.logger.warn({
                message: 'Failed to capture first-review milestone',
                context: CodeReviewHandlerService.name,
                metadata: {
                    organizationId,
                    error:
                        error instanceof Error ? error.message : String(error),
                },
            });
        }
    }

    async handlePullRequest(
        organizationAndTeamData: OrganizationAndTeamData,
        repository: any,
        branch: string,
        pullRequest: any,
        platformType: string,
        teamAutomationId: string,
        origin: string,
        action: string,
        executionId: string,
        triggerCommentId?: number | string,
        userGitId?: string,
        workflowJobId?: string, // Optional: ID of workflow job (for pausing/resuming)
        lastExecutionData?: any, // Data from the last successful execution
        correlationId?: string,
        parentSignal?: AbortSignal,
        // Free-text steering directive from `@kody review <directive>`.
        reviewDirective?: string,
        // `@kody review --heavy` / `--balanced`, over the mode in settings.
        requestedReviewMode?: RequestedReviewMode,
        // `@kody -v <slug>` — run only that custom agent (#2172).
        onlyCustomAgent?: string,
        // Whether the author of a `--heavy` / `--ultra` command can write.
        requestedReviewModeAccess?: ReviewCommandAccess,
    ) {
        let initialContext: CodeReviewPipelineContext;

        try {
            initialContext = {
                correlationId,
                workflowJobId,
                parentSignal,
                pipelineStartedAt: Date.now(),
                statusInfo: {
                    status: AutomationStatus.IN_PROGRESS,
                    message: 'Pipeline started',
                },
                pipelineVersion: '1.0.2',
                errors: [],
                organizationAndTeamData,
                repository,
                pullRequest,
                branch,
                teamAutomationId,
                origin,
                action,
                platformType: platformType as PlatformType,
                triggerCommentId,
                userGitId,
                reviewDirective,
                requestedReviewMode,
                requestedReviewModeAccess,
                ...(onlyCustomAgent ? { onlyCustomAgent } : {}),
                pipelineMetadata: {
                    lastExecution: {
                        ...(lastExecutionData || null),
                        uuid: executionId,
                    },
                },
                preparedFileContexts: [],
                validSuggestions: [],
                discardedSuggestions: [],
                lastAnalyzedCommit: null,
                validSuggestionsByPR: [],
                validCrossFileSuggestions: [],
                externalPromptContext: {},
                externalPromptLayers: undefined,
            };

            // Add START reaction before pipeline
            await this.addStatusReaction(
                initialContext,
                ReviewStatusReaction.START,
            );

            const pipeline =
                this.pipelineFactory.getPipeline('CodeReviewPipeline');
            // Collects the LLM calls that only succeeded on the fallback model, so
            // the run records that it did not review on the configured model.
            const { value: result, failovers } = await recordModelFailovers(
                () => pipeline.execute(initialContext),
            );

            const collectedErrors = result.errors || [];
            // The automation stores this on the execution: the approval cron
            // reads the status, and this is the part of the pipeline's
            // decision the status alone cannot carry (#2408).
            // No errors means no evidence either way: the marker is left off
            // and the cron keeps its fail-closed reading.
            const reviewApprovalBlocked =
                collectedErrors.length > 0
                    ? reviewErrorsBlockApproval(collectedErrors)
                    : undefined;
            const hasCriticalError = collectedErrors.some(
                (e) => (e.severity ?? 'critical') === 'critical',
            );
            const hasPartialError = collectedErrors.some(
                (e) => e.severity === 'partial',
            );

            // Why the run failed, in the user's words. `classifiedStatus.message`
            // is NOT a usable fallback here: stages that fail without throwing
            // never update it, so it still holds whatever the pipeline set at
            // startup — which is how a failed review ended up reported as
            // "Kody Review Finished / Error / Pipeline started" (#1568).
            const failureReason =
                result.lastReviewError?.friendlyMessage ||
                describePipelineError(
                    collectedErrors.find(
                        (e) => (e.severity ?? 'critical') === 'critical',
                    ) ?? collectedErrors[0],
                ).text;

            let classifiedStatus = result.statusInfo;
            if (classifiedStatus.status === AutomationStatus.IN_PROGRESS) {
                if (hasCriticalError) {
                    classifiedStatus = {
                        ...classifiedStatus,
                        status: AutomationStatus.ERROR,
                        message: failureReason
                            ? `Code review failed: ${failureReason}`
                            : 'Code review failed: one or more critical stages did not complete.',
                    };
                } else if (hasPartialError) {
                    classifiedStatus = {
                        ...classifiedStatus,
                        status: AutomationStatus.PARTIAL_ERROR,
                        message: failureReason
                            ? `Code review completed with issues: ${failureReason}`
                            : 'Code review completed with warnings: one or more auxiliary stages failed.',
                    };
                } else {
                    classifiedStatus = {
                        ...classifiedStatus,
                        status: AutomationStatus.SUCCESS,
                        message: 'Code review completed successfully',
                    };
                }
            }

            const classifiedResult: CodeReviewPipelineContext = {
                ...result,
                statusInfo: classifiedStatus,
            };

            // Handle reactions based on classified result status
            const skipNotice = await this.handleReactionsByStatus(
                initialContext,
                classifiedResult,
            );

            if (classifiedStatus.status === AutomationStatus.SUCCESS) {
                void this.captureFirstReviewIfNeeded(
                    organizationAndTeamData,
                    repository,
                    pullRequest?.number,
                    platformType,
                );
            }

            // Consume a managed trial review credit only now that the review
            // reached a delivered outcome. SUCCESS and PARTIAL_ERROR both post a
            // review (PARTIAL_ERROR = comments delivered, an auxiliary stage
            // failed), so both charge; ERROR and SKIPPED never do. The service
            // no-ops for anything that isn't a managed-credit trial without
            // BYOK, and is idempotent per repo:pr.
            if (
                classifiedStatus.status === AutomationStatus.SUCCESS ||
                classifiedStatus.status === AutomationStatus.PARTIAL_ERROR
            ) {
                const trialReviewCreditUsageKey =
                    repository?.id && pullRequest?.number
                        ? `${repository.id}:${pullRequest.number}`
                        : undefined;
                await this.permissionValidationService.consumeTrialReviewCreditOnSuccess(
                    organizationAndTeamData,
                    trialReviewCreditUsageKey,
                );
            }

            const finalStatus = classifiedStatus;
            const humanReview =
                readyForHumanReview(classifiedResult) ??
                (classifiedStatus.status === AutomationStatus.SKIPPED
                    ? result.rebasedHumanReview
                    : undefined);
            const candidate =
                classifiedStatus.status === AutomationStatus.SUCCESS &&
                result.unresolvedHumanReview &&
                humanReviewCandidate(classifiedResult);

            return {
                lastAnalyzedCommit: result?.lastAnalyzedCommit,
                // The base commit the review read the PR against, as
                // ResolveConfigStage filled it in; a rebase reads the earlier
                // diff against it (#2872).
                reviewedBaseSha: result?.pullRequest?.base?.sha || undefined,
                commentId: result?.initialCommentData?.commentId,
                noteId: result?.initialCommentData?.noteId,
                threadId: result?.initialCommentData?.threadId,
                automaticReviewStatus: result?.automaticReviewStatus,
                humanReview,
                pendingHumanReview: candidate
                    ? { ...candidate, ...result.unresolvedHumanReview }
                    : undefined,
                unchangedReviewedHead:
                    classifiedStatus.status === AutomationStatus.SKIPPED &&
                    result.unchangedReviewedHead === true,
                approvalDecision: result?.approvalDecision,
                kodyApproved: result?.kodyApproved,
                approvalRisk: result?.approvalRisk,
                riskAssessment: result?.riskAssessment,
                reviewRoutingReason: result?.reviewRoutingReason,
                approvalPolicyEligibility: result?.approvalPolicyEligibility,
                approvalReviewSummary: result?.approvalReviewSummary,
                customAgentRiskSkips: result?.customAgentRiskSkips,
                statusInfo: finalStatus,
                ...(reviewApprovalBlocked === undefined
                    ? {}
                    : { reviewApprovalBlocked }),
                orphanedBaseCommit: result?.orphanedBaseCommit,
                businessLogicValidatedAt: result?.businessLogicValidatedAt,
                licenseNoticePostedAt: result?.licenseNoticePostedAt,
                skipNotice,
                reviewWarnings: withFallbackWarnings(
                    result?.reviewWarnings,
                    failovers,
                ),
                linkedRepositoriesMetadata: result?.linkedRepositoriesMetadata,
                heavy: result?.heavy,
                ultra: ultraReviewRecord(result?.ultra),
            };
        } catch (error) {
            if (initialContext) {
                await this.removeCurrentReaction(initialContext);
                await this.addStatusReaction(
                    initialContext,
                    ReviewStatusReaction.ERROR,
                );
            }

            this.logger.error({
                message: `Error executing code review pipeline for PR#${pullRequest.number}`,
                context: CodeReviewHandlerService.name,
                error,
                metadata: {
                    organizationId: organizationAndTeamData.organizationId,
                    teamId: organizationAndTeamData.teamId,
                    pullRequestNumber: pullRequest.number,
                    executionId,
                },
            });

            return null;
        }
    }

    /**
     * Answer a user-issued `@kody review` that was refused because another
     * run already holds the PR. Every other piece of review feedback is
     * posted from inside the pipeline, which a refusal never reaches — so
     * without this the request gets no reaction, no comment and no error,
     * and the silence is indistinguishable from a clean review (#1700).
     *
     * Best-effort: a provider failure here must not change the refusal.
     */
    async notifyCommandReviewRefused(
        target: CommandReviewFeedbackTarget,
    ): Promise<void> {
        const {
            organizationAndTeamData,
            repository,
            pullRequest,
            platformType,
            triggerCommentId,
        } = target;

        const params = {
            organizationAndTeamData,
            repository: { id: repository?.id, name: repository?.name },
            prNumber: pullRequest?.number,
            body: this.commandReviewRefusedMessage(),
        };

        try {
            // Bitbucket threads the answer under the command itself; the
            // other providers get a top-level comment, matching how the
            // pipeline already delivers status feedback per platform.
            if (triggerCommentId && platformType === PlatformType.BITBUCKET) {
                await this.codeManagement.createResponseToComment({
                    ...params,
                    inReplyToId:
                        typeof triggerCommentId === 'string'
                            ? parseInt(triggerCommentId, 10) || triggerCommentId
                            : triggerCommentId,
                });
                return;
            }

            await this.codeManagement.createIssueComment(params);
        } catch (error) {
            this.logger.error({
                message: `Could not tell the user their review request for PR#${pullRequest?.number} was refused`,
                context: CodeReviewHandlerService.name,
                error: error instanceof Error ? error : undefined,
                metadata: {
                    organizationAndTeamData,
                    platformType,
                    prNumber: pullRequest?.number,
                },
            });
        }
    }

    private commandReviewRefusedMessage(): string {
        return (
            '## Kody is already reviewing this PR ⏳\n\n' +
            'Another review for this pull request is still running, so this ' +
            '`@kody review` request was not started.\n\n' +
            'Wait for the review in progress to finish, then ask again.\n\n' +
            '<!-- kody-codereview -->'
        );
    }

    private async handleReactionsByStatus(
        context: CodeReviewPipelineContext,
        result: CodeReviewPipelineContext,
    ): Promise<PostedSkipNotice | undefined> {
        const status = result.statusInfo?.status;

        if (status === AutomationStatus.SKIPPED) {
            if (this.shouldSuppressSkipFeedback(result)) {
                await this.removeCurrentReaction(context);
                return;
            }

            // If the specific stage already handled the notification (e.g. License check on Azure/BB), don't post a generic skip message.
            if (result.pipelineMetadata?.notificationHandled) {
                await this.removeCurrentReaction(context);
                this.logger.log({
                    message: `Review skipped for PR#${context.pullRequest.number} - notification already handled`,
                    context: CodeReviewHandlerService.name,
                    metadata: {
                        skipReason: result.statusInfo?.message,
                        organizationAndTeamData:
                            context.organizationAndTeamData,
                    },
                });
                return;
            }

            const reasonKey = result.statusInfo?.reasonKey;
            const notice = isSkipReason(reasonKey)
                ? await this.skipNoticeService.notify(
                      skipNoticeContext(result),
                      reasonKey,
                  )
                : undefined;

            await this.removeCurrentReaction(context);

            // The repository turns skip feedback off in settings this run
            // could only read once it had skipped (kodus-config.yml, a
            // directory, automated review off), or they could not be read.
            if (notice?.status === 'silenced' || notice?.status === 'held') {
                return;
            }

            // Azure Repos and Bitbucket show the 👀 as a comment: the notice
            // takes its place, and once a reason is explained a later skip
            // for it posts nothing.
            const commentOnly =
                context.platformType === PlatformType.AZURE_REPOS ||
                context.platformType === PlatformType.BITBUCKET;
            const explained =
                notice?.status === 'posted' ||
                notice?.status === 'already_posted';

            const addsSkipEmoji = !(commentOnly && explained);
            if (addsSkipEmoji) {
                await this.addStatusReaction(result, ReviewStatusReaction.SKIP);
            }

            this.logger.log({
                message: addsSkipEmoji
                    ? `Review skipped for PR#${context.pullRequest.number} - adding skip reaction`
                    : `Review skipped for PR#${context.pullRequest.number} - the skip notice stands in for the skip reaction`,
                context: CodeReviewHandlerService.name,
                metadata: {
                    skipReason: result.statusInfo?.message,
                    reasonKey,
                    skipNotice: notice?.status,
                    platformType: context.platformType,
                    organizationAndTeamData: context.organizationAndTeamData,
                },
            });

            return notice?.status === 'posted'
                ? { reason: notice.reason, postedAt: notice.postedAt }
                : undefined;
        }

        if (status === AutomationStatus.ERROR) {
            await this.removeCurrentReaction(context);
            await this.addStatusReaction(result, ReviewStatusReaction.ERROR);

            this.logger.error({
                message: `Review failed for PR#${context.pullRequest.number} - adding error reaction`,
                context: CodeReviewHandlerService.name,
                metadata: {
                    errorReason: result.statusInfo?.message,
                    organizationAndTeamData: context.organizationAndTeamData,
                },
            });
            return;
        }

        // PARTIAL_ERROR reviews still produced PR comments and summaries —
        // signal it as a completed review (hooray) so the UI does not treat
        // the reaction as a hard failure. The check run downgrades to NEUTRAL
        // separately via the pipeline observer, which keeps the warning
        // visible where it matters (check status, not PR reactions).
        if (
            status === AutomationStatus.SUCCESS ||
            status === AutomationStatus.PARTIAL_ERROR ||
            status === AutomationStatus.IN_PROGRESS
        ) {
            await this.removeCurrentReaction(context);
            await this.addStatusReaction(result, ReviewStatusReaction.SUCCESS);
            return;
        }
    }

    private shouldSuppressSkipFeedback(
        context: CodeReviewPipelineContext,
    ): boolean {
        if (context.codeReviewConfig?.automatedReviewActive === false) {
            return true;
        }

        if (context.codeReviewConfig?.showStatusFeedback === false) {
            return true;
        }

        if (context.pipelineMetadata?.showStatusFeedback === false) {
            return true;
        }

        return false;
    }

    private async addStatusReaction(
        context: CodeReviewPipelineContext,
        status: ReviewStatusReaction,
    ): Promise<void> {
        try {
            const {
                organizationAndTeamData,
                repository,
                pullRequest,
                platformType,
                triggerCommentId,
            } = context;

            if (
                platformType === PlatformType.AZURE_REPOS ||
                platformType === PlatformType.BITBUCKET
            ) {
                const comment = statusComment(status, context);

                if (!comment) {
                    return;
                }

                if (
                    triggerCommentId &&
                    platformType === PlatformType.BITBUCKET
                ) {
                    await this.codeManagement.createResponseToComment({
                        organizationAndTeamData,
                        repository: {
                            id: repository.id,
                            name: repository.name,
                        },
                        prNumber: pullRequest.number,
                        inReplyToId:
                            typeof triggerCommentId === 'string'
                                ? parseInt(triggerCommentId, 10) ||
                                  triggerCommentId
                                : triggerCommentId,
                        body: comment,
                    });
                } else {
                    await this.codeManagement.createIssueComment({
                        organizationAndTeamData,
                        repository: {
                            id: repository.id,
                            name: repository.name,
                        },
                        prNumber: pullRequest.number,
                        body: comment,
                        // A status note asks nothing of the author: on Azure
                        // an open thread would hold a "resolve all comments"
                        // policy, and the PR's auto-complete with it.
                        resolved: true,
                    });
                }
                return;
            }

            const reaction = this.reactionMap[platformType]?.[status];
            if (!reaction) {
                return;
            }

            if (triggerCommentId) {
                await this.codeManagement.addReactionToComment({
                    organizationAndTeamData,
                    repository: { id: repository.id, name: repository.name },
                    prNumber: pullRequest.number,
                    commentId:
                        typeof triggerCommentId === 'string'
                            ? parseInt(triggerCommentId, 10)
                            : triggerCommentId,
                    reaction,
                });
            } else {
                await this.codeManagement.addReactionToPR({
                    organizationAndTeamData,
                    repository: { id: repository.id, name: repository.name },
                    prNumber: pullRequest.number,
                    reaction,
                });
            }
        } catch (error) {
            this.logger.error({
                message: 'Error adding status reaction',
                context: CodeReviewHandlerService.name,
                error,
                metadata: {
                    organizationAndTeamData: context.organizationAndTeamData,
                    status,
                    platformType: context.platformType,
                    prNumber: context.pullRequest.number,
                },
            });
        }
    }

    private async removeCurrentReaction(
        context: CodeReviewPipelineContext,
    ): Promise<void> {
        try {
            const {
                organizationAndTeamData,
                repository,
                pullRequest,
                platformType,
                triggerCommentId,
            } = context;

            if (
                platformType === PlatformType.AZURE_REPOS ||
                platformType === PlatformType.BITBUCKET
            ) {
                return;
            }

            const platformReactions = this.reactionMap[platformType];
            if (!platformReactions) {
                return;
            }

            const reactionsToRemove = Object.values(
                platformReactions,
            ) as Reaction[];

            if (triggerCommentId) {
                await this.codeManagement.removeReactionsFromComment({
                    organizationAndTeamData,
                    repository: { id: repository.id, name: repository.name },
                    prNumber: pullRequest.number,
                    commentId:
                        typeof triggerCommentId === 'string'
                            ? parseInt(triggerCommentId, 10)
                            : triggerCommentId,
                    reactions: reactionsToRemove,
                });
            } else {
                await this.codeManagement.removeReactionsFromPR({
                    organizationAndTeamData,
                    repository: { id: repository.id, name: repository.name },
                    prNumber: pullRequest.number,
                    reactions: reactionsToRemove,
                });
            }
        } catch (error) {
            this.logger.error({
                message: 'Error removing current reaction',
                context: CodeReviewHandlerService.name,
                error,
                metadata: {
                    organizationAndTeamData: context.organizationAndTeamData,
                    platformType: context.platformType,
                    prNumber: context.pullRequest.number,
                },
            });
        }
    }
}

const STATUS_EMOJI_DOCS =
    'https://docs.kodus.io/how_to_use/en/code_review/flow#what-each-emoji-means';

/** Longest skip reason a status comment shows. */
const MAX_STATUS_REASON_CHARS = 500;

/**
 * The comment that stands in for a status reaction on a platform without PR
 * reactions (Azure Repos, Bitbucket): it says why, since a bare emoji in a
 * comment reads as an unanswered question. The skip reason is the stage's own
 * message, the one the GitHub check run already shows; a failure gets no raw
 * error text in the PR.
 */
export function statusComment(
    status: ReviewStatusReaction,
    context: Pick<CodeReviewPipelineContext, 'statusInfo'>,
): string | undefined {
    if (status === ReviewStatusReaction.SKIP) {
        const reason = context.statusInfo?.message?.trim();
        const cut =
            reason && reason.length > MAX_STATUS_REASON_CHARS
                ? `${reason.slice(0, MAX_STATUS_REASON_CHARS)}…`
                : reason;
        const shown = cut && plainText(cut);
        return [
            shown
                ? `👀 Kody skipped this review: ${shown}`
                : '👀 Kody skipped this review.',
            '',
            `<sub>[What Kody's status marks mean](${STATUS_EMOJI_DOCS})</sub>`,
        ].join('\n');
    }
    if (status === ReviewStatusReaction.ERROR) {
        return [
            '😕 Kody could not finish this review. The Kodus app has the details, and `@kody start-review` tries again.',
            '',
            `<sub>[What Kody's status marks mean](${STATUS_EMOJI_DOCS})</sub>`,
        ].join('\n');
    }
    return undefined;
}

/**
 * A reason can carry text from the PR (file names, title keywords): shown as
 * text on the comment's one line, never as HTML, a link, a mention or a block
 * of its own (a line break would let it start a heading or a quote). The bot's
 * own handle stays as typed, so a command a reason names works when copied; it
 * cannot run from here, since every command must start its comment.
 */
function plainText(text: string): string {
    return text
        .replace(/\s+/g, ' ')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/[\\`*_[\]]/g, (c) => `\\${c}`)
        .replace(/@(?!kody\b)/gi, '@\u200b');
}
