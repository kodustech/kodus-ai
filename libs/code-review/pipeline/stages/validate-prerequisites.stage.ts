import { createLogger } from '@libs/core/log/logger';
import { LLM_TASK } from '@libs/llm/byok-config';
import type { NormalizedModel } from '@libs/llm/byok-config';
import {
    AutomationMessage,
    AutomationStatus,
} from '@libs/automation/domain/automation/enum/automation-status';
import {
    ForgejoReaction,
    GitHubReaction,
    GitlabReaction,
} from '@libs/code-review/domain/codeReviewFeedback/enums/codeReviewCommentReaction.enum';
import {
    OrganizationParametersKey,
    PlatformType,
} from '@libs/core/domain/enums';
import { ParametersKey } from '@libs/core/domain/enums/parameters-key.enum';
import { OrganizationAndTeamData } from '@libs/core/infrastructure/config/types/general/organizationAndTeamData';
import { BasePipelineStage } from '@libs/core/infrastructure/pipeline/abstracts/base-stage.abstract';
import { PipelineReasons } from '@libs/core/infrastructure/pipeline/constants/pipeline-reasons.const';
import { StageVisibility } from '@libs/core/infrastructure/pipeline/enums/stage-visibility.enum';
import { PipelineReason } from '@libs/core/infrastructure/pipeline/interfaces/pipeline-reason.interface';
import { IStageValidationResult } from '@libs/core/infrastructure/pipeline/interfaces/stage-result.interface';
import { StageMessageHelper } from '@libs/core/infrastructure/pipeline/utils/stage-message.helper';
import { environment } from '@libs/ee/configs/environment';
import {
    ILicenseService,
    LICENSE_SERVICE_TOKEN,
    UserWithLicense,
} from '@libs/ee/license/interfaces/license.interface';
import { AutoAssignLicenseUseCase } from '@libs/ee/license/use-cases/auto-assign-license.use-case';
import {
    PermissionValidationService,
    ValidationErrorType,
} from '@libs/ee/shared/services/permissionValidation.service';
import {
    IOrganizationParametersService,
    ORGANIZATION_PARAMETERS_SERVICE_TOKEN,
} from '@libs/organization/domain/organizationParameters/contracts/organizationParameters.service.contract';
import { OrganizationParametersAutoAssignConfig } from '@libs/organization/domain/organizationParameters/types/organizationParameters.types';
import { authorFiltersFor } from '@libs/organization/domain/organizationParameters/utils/author-filters';
import {
    IParametersService,
    PARAMETERS_SERVICE_TOKEN,
} from '@libs/organization/domain/parameters/contracts/parameters.service.contract';
import { CodeManagementService } from '@libs/platform/infrastructure/adapters/services/codeManagement.service';
import {
    IPullRequestsService,
    PULL_REQUESTS_SERVICE_TOKEN,
} from '@libs/platformData/domain/pullRequests/contracts/pullRequests.service.contracts';
import { Inject, Injectable } from '@nestjs/common';
import { NotificationService } from '@libs/notifications/application/notification.service';
import { NotificationRateLimiter } from '@libs/notifications/application/notification-rate-limiter.service';
import { PrAuthorRecipientResolver } from '@libs/notifications/application/pr-author-recipient.resolver';
import { NotificationEvent } from '@libs/notifications/domain/catalog/events';
import { recipientByRole } from '@libs/notifications/domain/recipient';
import { Role } from '@libs/identity/domain/permissions/enums/permissions.enum';
import { STATUS } from '@libs/core/infrastructure/config/types/database/status.type';
import {
    IUsersService,
    USER_SERVICE_TOKEN,
} from '@libs/identity/domain/user/contracts/user.service.contract';

import {
    CODE_BASE_CONFIG_SERVICE_TOKEN,
    ICodeBaseConfigService,
    KodusConfigFileReadError,
} from '@libs/code-review/domain/contracts/CodeBaseConfigService.contract';
import {
    IPullRequestManagerService,
    PULL_REQUEST_MANAGER_SERVICE_TOKEN,
} from '@libs/code-review/domain/contracts/PullRequestManagerService.contract';
import {
    AUTOMATION_EXECUTION_SERVICE_TOKEN,
    IAutomationExecutionService,
} from '@libs/automation/domain/automationExecution/contracts/automation-execution.service';
import { CodeReviewPipelineContext } from '../context/code-review-pipeline.context';
import {
    KODUS_CREDITS_EXHAUSTED_COMMENT,
    kodyCommentBody,
} from '@libs/core/infrastructure/pipeline/constants/pipeline-comments.const';

const SKIPPED_NO_LICENSE_RATE_LIMIT_TTL_SECONDS = 24 * 60 * 60; // 24h

const LICENSE_NOTICE_DATA_KEY = 'licenseNoticePostedAt';

export const USER_NO_LICENSE_NOTICE =
    '## Kodus license not found\n\n' +
    'Kody skipped this review because the PR author has no Kodus license assigned. ' +
    'Ask your Kodus admin to assign you a license.';

// Bitbucket renders an HTML comment as text, so there the notice opens with
// the chip Kody's other Bitbucket comments carry.
export const licenseNoticeBody = (platformType: PlatformType): string =>
    kodyCommentBody(USER_NO_LICENSE_NOTICE, platformType);

type ValidationFailureOutcome = {
    outcome: 'auto_assigned' | 'failed';
    licenseNoticePostedAt?: string;
    /** Set when kodus-config.yml decided status feedback for this run. */
    showStatusFeedback?: boolean;
};

type NoActiveSubscriptionType =
    | 'user'
    | 'general'
    | 'byok_required'
    | 'trial_credits_exhausted'
    | 'credits_exhausted'
    | 'license_unavailable'
    | 'no_error';

const ERROR_TO_MESSAGE_TYPE: Record<
    ValidationErrorType,
    NoActiveSubscriptionType
> = {
    [ValidationErrorType.INVALID_LICENSE]: 'general',
    [ValidationErrorType.LICENSE_UNAVAILABLE]: 'license_unavailable',
    [ValidationErrorType.USER_NOT_LICENSED]: 'user',
    [ValidationErrorType.BYOK_REQUIRED]: 'byok_required',
    [ValidationErrorType.PLAN_LIMIT_EXCEEDED]: 'general',
    [ValidationErrorType.CREDITS_EXHAUSTED]: 'credits_exhausted',
    [ValidationErrorType.NOT_ERROR]: 'no_error',
};

const NO_LICENSE_REACTION_MAP = {
    [PlatformType.GITHUB]: GitHubReaction.THUMBS_DOWN,
    [PlatformType.GITLAB]: GitlabReaction.LOCK,
    [PlatformType.FORGEJO]: ForgejoReaction.THUMBS_DOWN,
};

@Injectable()
export class ValidatePrerequisitesStage extends BasePipelineStage<CodeReviewPipelineContext> {
    readonly stageName = 'ValidatePrerequisitesStage';
    readonly label = 'Checking Prerequisites';
    readonly visibility = StageVisibility.PRIMARY;
    private readonly logger = createLogger(ValidatePrerequisitesStage.name);

    constructor(
        private readonly permissionValidationService: PermissionValidationService,
        private readonly autoAssignLicenseUseCase: AutoAssignLicenseUseCase,
        @Inject(ORGANIZATION_PARAMETERS_SERVICE_TOKEN)
        private readonly organizationParametersService: IOrganizationParametersService,
        @Inject(PULL_REQUESTS_SERVICE_TOKEN)
        private readonly pullRequestsService: IPullRequestsService,
        @Inject(PARAMETERS_SERVICE_TOKEN)
        private readonly parametersService: IParametersService,
        private readonly codeManagementService: CodeManagementService,
        private readonly notificationService: NotificationService,
        private readonly notificationRateLimiter: NotificationRateLimiter,
        private readonly prAuthorRecipientResolver: PrAuthorRecipientResolver,
        @Inject(USER_SERVICE_TOKEN)
        private readonly usersService: IUsersService,
        @Inject(LICENSE_SERVICE_TOKEN)
        private readonly licenseService: ILicenseService,
        @Inject(CODE_BASE_CONFIG_SERVICE_TOKEN)
        private readonly codeBaseConfigService: ICodeBaseConfigService,
        @Inject(PULL_REQUEST_MANAGER_SERVICE_TOKEN)
        private readonly pullRequestManagerService: IPullRequestManagerService,
        @Inject(AUTOMATION_EXECUTION_SERVICE_TOKEN)
        private readonly automationExecutionService: IAutomationExecutionService,
    ) {
        super();
    }

    protected override async executeStage(
        context: CodeReviewPipelineContext,
    ): Promise<CodeReviewPipelineContext> {
        const { organizationAndTeamData, userGitId, pullRequest } = context;
        let showStatusFeedback =
            await this.isShowStatusFeedbackEnabled(context);
        const applyShowStatusFeedbackMetadata = (
            draft: CodeReviewPipelineContext,
        ) => {
            if (!draft.pipelineMetadata) {
                draft.pipelineMetadata = {};
            }

            draft.pipelineMetadata.showStatusFeedback = showStatusFeedback;

            if (!showStatusFeedback) {
                draft.pipelineMetadata.notificationHandled = true;
            }
        };

        const prerequisitesResult = this.validatePrerequisites(context);

        if (!prerequisitesResult.canProceed) {
            this.logger.log({
                message: prerequisitesResult.details?.message,
                context: this.stageName,
                metadata: {
                    ...prerequisitesResult.details?.metadata,
                    reason: prerequisitesResult.details?.reasonCode,
                },
            });

            return this.updateContext(context, (draft) => {
                applyShowStatusFeedbackMetadata(draft);
                draft.statusInfo = {
                    status: AutomationStatus.SKIPPED,
                    message:
                        prerequisitesResult.details?.message ||
                        AutomationMessage.VALIDATION_FAILED,
                };
            });
        }

        // Check if user is ignored BEFORE validation
        const { ignored: isIgnored, usersWithLicense } =
            await this.resolveIgnoreState(organizationAndTeamData, userGitId);

        if (isIgnored) {
            this.logger.log({
                message: 'User is ignored, skipping automation',
                context: this.stageName,
                metadata: {
                    organizationAndTeamData,
                    userGitId,
                    prNumber: pullRequest?.number,
                },
            });

            return this.updateContext(context, (draft) => {
                applyShowStatusFeedbackMetadata(draft);
                draft.statusInfo = {
                    status: AutomationStatus.SKIPPED,
                    message: AutomationMessage.USER_IGNORED,
                };
            });
        }

        const centralizedConfigDisablesReviewForRepository =
            await this.isCentralizedConfigRepositoryReviewDisabled(
                organizationAndTeamData,
                context.repository,
            );

        if (centralizedConfigDisablesReviewForRepository) {
            this.logger.log({
                message:
                    'Repository is centralized-config source, skipping automation',
                context: this.stageName,
                metadata: {
                    organizationAndTeamData,
                    repositoryName: context.repository?.name,
                    repositoryId: context.repository?.id,
                    prNumber: pullRequest?.number,
                },
            });

            return this.updateContext(context, (draft) => {
                applyShowStatusFeedbackMetadata(draft);
                draft.statusInfo = {
                    status: AutomationStatus.SKIPPED,
                    message:
                        'Code reviews are disabled for the centralized config repository',
                };
            });
        }

        const globalRulesSourceDisablesReviewForRepository =
            await this.isGlobalRulesSourceRepositoryReviewDisabled(
                organizationAndTeamData,
                context.repository,
            );

        if (globalRulesSourceDisablesReviewForRepository) {
            this.logger.log({
                message:
                    'Repository is a global Kody Rules source, skipping automation',
                context: this.stageName,
                metadata: {
                    organizationAndTeamData,
                    repositoryName: context.repository?.name,
                    repositoryId: context.repository?.id,
                    prNumber: pullRequest?.number,
                },
            });

            return this.updateContext(context, (draft) => {
                applyShowStatusFeedbackMetadata(draft);
                draft.statusInfo = {
                    status: AutomationStatus.SKIPPED,
                    message:
                        'Code reviews are disabled for the global Kody Rules source repository',
                };
            });
        }

        // Centralized permission validation. Consumption is deliberately OFF
        // here: this stage only GATES (blocks when managed trial credits are
        // exhausted). The credit is consumed only after the review reaches a
        // successful terminal state (SUCCESS / PARTIAL_ERROR) in
        // CodeReviewHandlerService — so a review that ends in ERROR or SKIPPED
        // never costs the user a free trial review. The consume there rebuilds
        // the same repo:pr usageKey, keeping it idempotent per PR.
        const validationOptions = {
            consumeTrialReviewCredit: false,
            // Reuse the seat list already fetched to evaluate the ignore list
            // rather than asking billing for the same answer twice.
            usersWithLicense,
        };

        let validationResult =
            await this.permissionValidationService.validateExecutionPermissions(
                organizationAndTeamData,
                userGitId,
                ValidatePrerequisitesStage.name,
                validationOptions,
            );

        // Safety net for the "onboarded but never got a trial" gap: the trial
        // was historically created only by the browser at the end of
        // onboarding, so a closed tab or a silent billing failure could leave
        // a fully-onboarded org without any license. If the org has no valid
        // license yet its onboarding is complete, provision the trial now and
        // re-validate so this very review can proceed instead of posting a
        // "your trial has ended" comment.
        // Only a MISSING license is healable: billing reports an existing one
        // (canceled, expired…) with its subscriptionStatus, and answers 409 to
        // a trial request for it.
        const licenseExists = Boolean(
            validationResult.metadata?.validation?.subscriptionStatus,
        );
        if (
            !validationResult.allowed &&
            validationResult.errorType ===
                ValidationErrorType.INVALID_LICENSE &&
            !licenseExists &&
            (await this.tryHealMissingTrial(context))
        ) {
            validationResult =
                await this.permissionValidationService.validateExecutionPermissions(
                    organizationAndTeamData,
                    userGitId,
                    ValidatePrerequisitesStage.name,
                    validationOptions,
                );
        }

        if (
            validationResult.allowed ||
            validationResult.errorType === ValidationErrorType.NOT_ERROR
        ) {
            // Validation passed
            return this.updateContext(context, (draft) => {
                applyShowStatusFeedbackMetadata(draft);
                if (validationResult.byokConfig) {
                    if (!draft.codeReviewConfig) {
                        draft.codeReviewConfig = {} as any;
                    }
                    const healedByok = validationResult.byokConfig;
                    draft.codeReviewConfig.byokConfig = healedByok;
                    // Thread the resolved slot the downstream stages read their
                    // limit/telemetry metadata off. The permission service now
                    // returns the bare model slot directly.
                    draft.codeReviewConfig.resolvedModelSlot = (healedByok ??
                        undefined) as unknown as NormalizedModel | undefined;
                }
                if (validationResult.subscriptionStatus) {
                    if (!draft.pipelineMetadata) {
                        draft.pipelineMetadata = {};
                    }
                    draft.pipelineMetadata.subscriptionStatus =
                        validationResult.subscriptionStatus;
                }
            });
        }

        // An automatic trigger on a repository whose effective setting turns
        // automated review off must not assign a seat: ValidateConfigStage
        // would skip the review anyway. Explicit commands keep auto-assign.
        if (
            validationResult.errorType ===
                ValidationErrorType.USER_NOT_LICENSED &&
            !this.isCommandOrigin(context) &&
            !(await this.isEffectiveAutomatedReviewActive(context))
        ) {
            this.logger.log({
                message:
                    'Automated review is off for this repository, skipping without license auto-assign',
                context: this.stageName,
                metadata: {
                    organizationAndTeamData,
                    repositoryId: context.repository?.id,
                    prNumber: pullRequest?.number,
                    userGitId,
                    origin: context.origin,
                },
            });

            return this.updateContext(context, (draft) => {
                applyShowStatusFeedbackMetadata(draft);
                draft.statusInfo = {
                    status: AutomationStatus.SKIPPED,
                    message: StageMessageHelper.skippedWithReason(
                        PipelineReasons.CONFIG.DISABLED,
                    ),
                };
            });
        }

        // If validation failed due to USER_NOT_LICENSED, try auto-assign FIRST
        // (before checking autoReviewEnabled, because auto-assign should work regardless)
        if (
            validationResult.errorType === ValidationErrorType.USER_NOT_LICENSED
        ) {
            const failureHandled = await this.handleValidationFailure(
                context,
                validationResult,
                showStatusFeedback,
            );

            showStatusFeedback =
                failureHandled.showStatusFeedback ?? showStatusFeedback;

            if (failureHandled.outcome === 'auto_assigned') {
                // Auto-assign succeeded, continue with review
                return this.updateContext(context, (draft) => {
                    applyShowStatusFeedbackMetadata(draft);
                });
            }

            // Auto-assign failed - skip review with notification already handled
            await this.notifySkippedNoLicense(context);
            return this.updateContext(context, (draft) => {
                applyShowStatusFeedbackMetadata(draft);
                draft.statusInfo = {
                    status: AutomationStatus.SKIPPED,
                    message: StageMessageHelper.skippedWithReason(
                        this.getLicenseSkipReason(
                            validationResult.errorType,
                            validationResult.subscriptionStatus,
                            validationResult.metadata?.trialCreditsExhausted,
                        ),
                    ),
                };
                if (failureHandled.licenseNoticePostedAt) {
                    draft.licenseNoticePostedAt =
                        failureHandled.licenseNoticePostedAt;
                }
                // Notification already posted by handleValidationFailure above
                if (!draft.pipelineMetadata) {
                    draft.pipelineMetadata = {};
                }
                draft.pipelineMetadata.notificationHandled = true;
            });
        }

        // For other errors, check autoReviewEnabled BEFORE handling failure
        // (these errors don't benefit from auto-assign)

        try {
            if (context.origin !== 'command') {
                const autoReviewEnabled =
                    await this.isAutomatedReviewActive(context);
                if (!autoReviewEnabled) {
                    return this.updateContext(context, (draft) => {
                        applyShowStatusFeedbackMetadata(draft);
                        draft.statusInfo = {
                            status: AutomationStatus.SKIPPED,
                            message: AutomationMessage.VALIDATION_FAILED,
                        };
                    });
                }
            }
        } catch (error) {
            this.logger.warn({
                message:
                    'Error checking automatedReviewActive, proceeding with notification',
                context: this.stageName,
                error,
            });
        }

        // Handle other validation failures (INVALID_LICENSE, BYOK_REQUIRED, etc.)
        await this.handleValidationFailure(
            context,
            validationResult,
            showStatusFeedback,
        );

        // Return SKIPPED - notification already handled by handleValidationFailure
        return this.updateContext(context, (draft) => {
            applyShowStatusFeedbackMetadata(draft);
            draft.statusInfo = {
                status: AutomationStatus.SKIPPED,
                message: StageMessageHelper.skippedWithReason(
                    this.getLicenseSkipReason(
                        validationResult.errorType,
                        validationResult.subscriptionStatus,
                        validationResult.metadata?.trialCreditsExhausted,
                    ),
                ),
            };
            if (!draft.pipelineMetadata) {
                draft.pipelineMetadata = {};
            }
            draft.pipelineMetadata.notificationHandled = true;
        });
    }

    private getLicenseSkipReason(
        errorType?: ValidationErrorType,
        subscriptionStatus?: string,
        trialCreditsExhausted?: boolean,
    ): PipelineReason {
        switch (errorType) {
            case ValidationErrorType.BYOK_REQUIRED:
                return PipelineReasons.PREREQUISITES.BYOK_MISSING;
            case ValidationErrorType.PLAN_LIMIT_EXCEEDED:
                // PLAN_LIMIT_EXCEEDED is only ever raised for a trial. It splits
                // two ways: credits genuinely exhausted (steer to BYOK — the
                // trial is still active), or the license service couldn't
                // confirm the credit (transient billing failure) — which must
                // not claim the reviews were used up, just ask to retry.
                if (subscriptionStatus === 'trial') {
                    return trialCreditsExhausted
                        ? PipelineReasons.PREREQUISITES.TRIAL_CREDITS_EXHAUSTED
                        : PipelineReasons.PREREQUISITES.LICENSE_UNAVAILABLE;
                }
                return PipelineReasons.PREREQUISITES.PLAN_LIMIT;
            case ValidationErrorType.CREDITS_EXHAUSTED:
                return PipelineReasons.PREREQUISITES.CREDITS_EXHAUSTED;
            case ValidationErrorType.LICENSE_UNAVAILABLE:
                // The license read failed; the org's entitlement is unknown.
                return PipelineReasons.PREREQUISITES.LICENSE_UNAVAILABLE;
            case ValidationErrorType.USER_NOT_LICENSED:
                return PipelineReasons.PREREQUISITES.USER_NO_LICENSE;
            case ValidationErrorType.INVALID_LICENSE:
            default:
                return PipelineReasons.PREREQUISITES.NO_LICENSE;
        }
    }

    private async handleValidationFailure(
        context: CodeReviewPipelineContext,
        validationResult: any,
        showStatusFeedback: boolean,
    ): Promise<ValidationFailureOutcome> {
        const {
            organizationAndTeamData,
            userGitId,
            repository,
            pullRequest,
            platformType,
            triggerCommentId,
        } = context;

        if (
            validationResult.errorType === ValidationErrorType.USER_NOT_LICENSED
        ) {
            // Auto-assign only tells a first PR (a freebie) from a second, so
            // counting past 2 buys nothing. `user.id` is a string in the
            // schema, which is how a numeric provider id was matched before too.
            const prCount = await this.pullRequestsService.countByAuthor(
                organizationAndTeamData.organizationId,
                String(userGitId),
                2,
            );

            const autoAssignResult =
                await this.autoAssignLicenseUseCase.execute({
                    organizationAndTeamData,
                    userGitId: userGitId,
                    prNumber: pullRequest?.number,
                    prCount,
                    repositoryName: repository?.name,
                    provider: platformType,
                });

            if (autoAssignResult.shouldProceed) {
                this.logger.log({
                    message: `Proceeding with review after auto-assign check: ${autoAssignResult.reason}`,
                    context: this.stageName,
                    metadata: {
                        organizationAndTeamData,
                        userGitId,
                        reason: autoAssignResult.reason,
                    },
                });
                return { outcome: 'auto_assigned' };
            }

            this.logger.warn({
                message: 'User not licensed but company has licenses',
                context: this.stageName,
                metadata: {
                    organizationAndTeamData,
                    repository,
                    prNumber: pullRequest?.number,
                    userGitId,
                    autoAssignReason: autoAssignResult.reason,
                },
            });

            const shouldAddReaction =
                autoAssignResult.reason !== 'IGNORED_USER' &&
                autoAssignResult.reason !== 'NOT_ALLOWED_USER';

            if (!shouldAddReaction) {
                return { outcome: 'failed' };
            }

            const fileShowStatusFeedback =
                await this.configFileShowStatusFeedback(context);

            // The file may silence the notice, and the flag would keep a wrong
            // one on the PR: stay quiet and let the next run read it again.
            if (fileShowStatusFeedback === 'read_failed') {
                return { outcome: 'failed', showStatusFeedback: false };
            }

            const feedbackOn = fileShowStatusFeedback ?? showStatusFeedback;

            if (!feedbackOn) {
                return {
                    outcome: 'failed',
                    showStatusFeedback: fileShowStatusFeedback,
                };
            }

            await this.addNoLicenseReaction({
                organizationAndTeamData,
                repository,
                prNumber: pullRequest.number,
                platformType,
                triggerCommentId,
            });

            return {
                outcome: 'failed',
                licenseNoticePostedAt:
                    await this.postLicenseNoticeOnce(context),
                showStatusFeedback: fileShowStatusFeedback,
            };
        } else {
            let noActiveSubscriptionType: NoActiveSubscriptionType =
                validationResult.errorType
                    ? ERROR_TO_MESSAGE_TYPE[validationResult.errorType]
                    : 'general';

            // PLAN_LIMIT_EXCEEDED on a trial is one of two things: the
            // Kodus-paid reviews are genuinely used up (trial still active —
            // steer to BYOK, not "trial ended"), or the license service
            // couldn't confirm the credit (transient billing failure — say so
            // and ask to retry, never "used up" or "trial ended").
            if (
                validationResult.errorType ===
                    ValidationErrorType.PLAN_LIMIT_EXCEEDED &&
                validationResult.subscriptionStatus === 'trial'
            ) {
                noActiveSubscriptionType =
                    validationResult.metadata?.trialCreditsExhausted === true
                        ? 'trial_credits_exhausted'
                        : 'license_unavailable';
            }

            if (showStatusFeedback) {
                await this.createNoActiveSubscriptionComment({
                    organizationAndTeamData,
                    repository,
                    prNumber: pullRequest.number,
                    noActiveSubscriptionType,
                    platformType,
                });
            }

            this.logger.warn({
                message: 'No active subscription found',
                context: this.stageName,
                metadata: {
                    organizationAndTeamData,
                    repository,
                    prNumber: pullRequest.number,
                    userGitId,
                },
            });
        }

        return { outcome: 'failed' };
    }

    /**
     * Provision a missing trial for an org that finished onboarding but was
     * left without a license. Cloud-only, idempotent and best-effort: any
     * failure leaves the original INVALID_LICENSE result untouched so the
     * normal "no active subscription" handling still runs.
     *
     * Returns true when a trial is in place after the call (so the caller
     * should re-validate).
     */
    private async tryHealMissingTrial(
        context: CodeReviewPipelineContext,
    ): Promise<boolean> {
        try {
            if (!environment.API_CLOUD_MODE) {
                return false;
            }

            const { organizationAndTeamData } = context;

            const onboardingFinished = await this.hasFinishedOnboarding(
                organizationAndTeamData,
            );

            if (!onboardingFinished) {
                return false;
            }

            // "Is BYOK configured?" = did the run resolve a non-managed slot
            // for the codeReview task (v2 resolver). A null slot means the
            // env/managed default — no client BYOK — so the trial is
            // provisioned without one. resolveTaskSlot resolves without
            // building the model (no decrypt / SDK client), so only the slot's
            // presence is inspected here.
            const carrier =
                await this.permissionValidationService.resolveTaskSlot(
                    organizationAndTeamData,
                    LLM_TASK.codeReview,
                );

            const provisioned = await this.licenseService.startTrial(
                organizationAndTeamData,
                Boolean(carrier),
            );

            if (provisioned) {
                this.logger.log({
                    message:
                        'Auto-provisioned missing trial for onboarded org at review time',
                    context: this.stageName,
                    metadata: { organizationAndTeamData },
                });
            }

            return provisioned;
        } catch (error) {
            this.logger.warn({
                message:
                    'Failed to auto-provision missing trial at review time',
                context: this.stageName,
                error,
                metadata: {
                    organizationAndTeamData: context.organizationAndTeamData,
                },
            });
            return false;
        }
    }

    private async hasFinishedOnboarding(
        organizationAndTeamData: OrganizationAndTeamData,
    ): Promise<boolean> {
        const platformConfig = await this.parametersService.findByKey(
            ParametersKey.PLATFORM_CONFIGS,
            organizationAndTeamData,
        );

        return platformConfig?.configValue?.finishOnboard === true;
    }

    private async isShowStatusFeedbackEnabled(
        context: CodeReviewPipelineContext,
    ): Promise<boolean> {
        if (typeof context.codeReviewConfig?.showStatusFeedback === 'boolean') {
            return context.codeReviewConfig.showStatusFeedback;
        }

        try {
            const parameter = await this.parametersService.findByKey(
                ParametersKey.CODE_REVIEW_CONFIG,
                context.organizationAndTeamData,
            );

            const parameterConfig = parameter?.configValue as any;
            const repositoryConfig = parameterConfig?.repositories?.find(
                (repositoryConfig: any) =>
                    repositoryConfig?.id === context.repository?.id,
            );

            if (
                typeof repositoryConfig?.configs?.showStatusFeedback ===
                'boolean'
            ) {
                return repositoryConfig.configs.showStatusFeedback;
            }

            if (
                typeof parameterConfig?.configs?.showStatusFeedback ===
                'boolean'
            ) {
                return parameterConfig.configs.showStatusFeedback;
            }
        } catch (error) {
            this.logger.warn({
                message: 'Error resolving show status feedback config',
                context: this.stageName,
                error,
                metadata: {
                    organizationAndTeamData: context.organizationAndTeamData,
                    repositoryId: context.repository?.id,
                },
            });
        }

        return true;
    }

    /**
     * `showStatusFeedback` from the repository's kodus-config.yml. This stage
     * runs before ResolveConfigStage, so the file is not in `codeReviewConfig`
     * yet; it is read only when the stage is about to post. As in the review,
     * the file applies only when the repository opted into
     * `kodusConfigFileOverridesWebPreferences`, and then wins over the web
     * settings. Undefined leaves the web settings in charge; 'read_failed'
     * means the provider did not answer whether the file exists.
     */
    private async configFileShowStatusFeedback(
        context: CodeReviewPipelineContext,
    ): Promise<boolean | undefined | 'read_failed'> {
        if (typeof context.codeReviewConfig?.showStatusFeedback === 'boolean') {
            return undefined;
        }

        const { organizationAndTeamData, repository, pullRequest } = context;
        try {
            const parameter = await this.parametersService.findByKey(
                ParametersKey.CODE_REVIEW_CONFIG,
                organizationAndTeamData,
            );
            const repositoryConfig = (
                parameter?.configValue as any
            )?.repositories?.find(
                (config: any) => config?.id === repository?.id,
            );

            if (
                repositoryConfig?.configs
                    ?.kodusConfigFileOverridesWebPreferences !== true
            ) {
                return undefined;
            }

            const file = await this.codeBaseConfigService.getKodusConfigFile({
                organizationAndTeamData,
                repository: { id: repository.id, name: repository.name },
                overrideConfig: true,
                tolerateReviewSettingsErrors: true,
                throwOnReadError: true,
            });

            return typeof file?.showStatusFeedback === 'boolean'
                ? file.showStatusFeedback
                : undefined;
        } catch (error) {
            if (error instanceof KodusConfigFileReadError) {
                this.logger.warn({
                    message:
                        'Provider failed to read kodus-config.yml for status feedback, the license notice is held until the next run',
                    context: this.stageName,
                    error,
                    metadata: {
                        organizationAndTeamData,
                        repositoryId: repository?.id,
                        prNumber: pullRequest?.number,
                    },
                });
                return 'read_failed';
            }
            this.logger.warn({
                message:
                    'Could not read kodus-config.yml for status feedback, the web settings apply',
                context: this.stageName,
                error,
                metadata: {
                    organizationAndTeamData,
                    repositoryId: repository?.id,
                    prNumber: pullRequest?.number,
                },
            });
            return undefined;
        }
    }

    private async resolveIgnoreState(
        organizationAndTeamData: OrganizationAndTeamData,
        userGitId?: string,
    ): Promise<{ ignored: boolean; usersWithLicense?: UserWithLicense[] }> {
        if (!userGitId) {
            return { ignored: false };
        }

        const config = await this.organizationParametersService.findByKey(
            OrganizationParametersKey.AUTO_LICENSE_ASSIGNMENT,
            organizationAndTeamData,
        );

        const { allowedUsers, ignoredUsers } = authorFiltersFor(
            config?.configValue as OrganizationParametersAutoAssignConfig,
            organizationAndTeamData.integrationId,
        );

        const excludedByAllowList =
            allowedUsers.length > 0 && !allowedUsers.includes(userGitId);

        const onIgnoreList = ignoredUsers.includes(userGitId);

        if (!excludedByAllowList && !onIgnoreList) {
            return { ignored: false };
        }

        // Bots land on the ignore list automatically when an integration is
        // created, which would leave an app that authors PRs unreviewable even
        // after an admin deliberately spends a seat on it. Holding a seat is
        // the clearest statement that this identity should be reviewed, so it
        // overrides both filters. Checked only when a filter already matched,
        // so the common path costs nothing.
        const users = await this.fetchSeats(organizationAndTeamData, userGitId);
        const holdsSeat = Boolean(
            users?.some((user) => user?.git_id === userGitId),
        );

        return { ignored: !holdsSeat, usersWithLicense: users };
    }

    private async fetchSeats(
        organizationAndTeamData: OrganizationAndTeamData,
        userGitId: string,
    ): Promise<UserWithLicense[] | undefined> {
        try {
            return await this.licenseService.getAllUsersWithLicense(
                organizationAndTeamData,
            );
        } catch (error) {
            // Fail closed: an unreadable seat list must not turn the ignore
            // list off and start reviewing identities an admin excluded.
            this.logger.warn({
                message:
                    'Could not confirm seat while checking the ignore list; keeping the user filtered',
                context: this.stageName,
                metadata: { organizationAndTeamData, userGitId },
                error,
            });

            // Undefined, not []: an empty list would look like a confirmed
            // "no seats" and let the permission check skip its own lookup.
            return undefined;
        }
    }

    private async isCentralizedConfigRepositoryReviewDisabled(
        organizationAndTeamData: OrganizationAndTeamData,
        repository?: { id?: string; name?: string },
    ): Promise<boolean> {
        try {
            const centralizedConfigParameter =
                await this.parametersService.findByKey(
                    ParametersKey.CENTRALIZED_CONFIG,
                    organizationAndTeamData,
                );

            if (
                !centralizedConfigParameter ||
                !centralizedConfigParameter.configValue ||
                !centralizedConfigParameter.configValue.enabled
            ) {
                return false;
            }

            const centralizedConfigRepoId =
                centralizedConfigParameter.configValue.repository?.id;

            if (!centralizedConfigRepoId || !repository?.id) {
                return false;
            }

            if (repository.id === centralizedConfigRepoId) {
                this.logger.log({
                    message: 'Centralized config repository identified',
                    context: this.stageName,
                    metadata: {
                        organizationAndTeamData,
                        repositoryName: repository.name,
                        repositoryId: repository.id,
                    },
                });

                return true;
            }

            return false;
        } catch (error) {
            this.logger.warn({
                message:
                    'Error resolving centralized config repository review exclusion',
                context: this.stageName,
                error,
                metadata: {
                    organizationAndTeamData,
                    repositoryId: repository?.id,
                    repositoryName: repository?.name,
                },
            });
        }

        return false;
    }

    /**
     * A repository selected purely as a source of GLOBAL Kody Rules is a
     * config/data repository, not a codebase to review — mirror the
     * centralized-config behaviour and skip the automation for its PRs.
     */
    private async isGlobalRulesSourceRepositoryReviewDisabled(
        organizationAndTeamData: OrganizationAndTeamData,
        repository?: { id?: string; name?: string },
    ): Promise<boolean> {
        try {
            if (!repository?.id) {
                return false;
            }

            const globalRulesSourceParameter =
                await this.organizationParametersService.findByKey(
                    OrganizationParametersKey.GLOBAL_RULES_SOURCE_REPOSITORIES,
                    organizationAndTeamData,
                );

            const repositories =
                globalRulesSourceParameter?.configValue?.repositories;

            if (!Array.isArray(repositories) || repositories.length === 0) {
                return false;
            }

            const isSource = repositories.some(
                (r) => String(r?.id) === String(repository.id),
            );

            if (isSource) {
                this.logger.log({
                    message: 'Global Kody Rules source repository identified',
                    context: this.stageName,
                    metadata: {
                        organizationAndTeamData,
                        repositoryName: repository.name,
                        repositoryId: repository.id,
                    },
                });
            }

            return isSource;
        } catch (error) {
            this.logger.warn({
                message:
                    'Error resolving global Kody Rules source repository review exclusion',
                context: this.stageName,
                error,
                metadata: {
                    organizationAndTeamData,
                    repositoryId: repository?.id,
                    repositoryName: repository?.name,
                },
            });
        }

        return false;
    }

    private async addNoLicenseReaction(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: { id: string; name: string };
        prNumber: number;
        platformType: PlatformType;
        triggerCommentId?: string | number;
    }) {
        try {
            const reaction = NO_LICENSE_REACTION_MAP[params.platformType];
            if (!reaction) {
                return;
            }

            if (params.triggerCommentId) {
                await this.codeManagementService.addReactionToComment({
                    organizationAndTeamData: params.organizationAndTeamData,
                    repository: params.repository,
                    prNumber: params.prNumber,
                    commentId:
                        typeof params.triggerCommentId === 'string'
                            ? parseInt(params.triggerCommentId, 10)
                            : params.triggerCommentId,
                    reaction,
                });
            } else {
                await this.codeManagementService.addReactionToPR({
                    organizationAndTeamData: params.organizationAndTeamData,
                    repository: params.repository,
                    prNumber: params.prNumber,
                    reaction,
                });
            }
        } catch (error) {
            this.logger.error({
                message: 'Error adding no license reaction',
                context: this.stageName,
                error,
                metadata: {
                    ...params,
                },
            });
        }
    }

    /**
     * Posts the no-license notice once per PR: a later push or command on
     * the same PR finds the marker an earlier run persisted and stays quiet.
     * Returns when it was posted, for the run to persist; undefined when it
     * was not.
     */
    private async postLicenseNoticeOnce(
        context: CodeReviewPipelineContext,
    ): Promise<string | undefined> {
        const {
            organizationAndTeamData,
            repository,
            pullRequest,
            platformType,
            triggerCommentId,
            teamAutomationId,
        } = context;

        try {
            if (teamAutomationId && repository?.id && pullRequest?.number) {
                const alreadyPosted =
                    await this.automationExecutionService.hasPullRequestExecutionWithDataKey(
                        {
                            teamAutomationId,
                            repositoryId: repository.id,
                            pullRequestNumber: pullRequest.number,
                            key: LICENSE_NOTICE_DATA_KEY,
                        },
                    );
                if (alreadyPosted) {
                    return undefined;
                }
            }
        } catch (error) {
            // A duplicate notice is better than none at all.
            this.logger.warn({
                message:
                    'Could not check for an earlier no-license notice, posting it',
                context: this.stageName,
                error,
                metadata: {
                    organizationAndTeamData,
                    repositoryId: repository?.id,
                    prNumber: pullRequest?.number,
                },
            });
        }

        try {
            const target = {
                organizationAndTeamData,
                repository,
                prNumber: pullRequest.number,
            };

            // Bitbucket answers a command in its thread; it has no reaction
            // to put on the command comment.
            const posted =
                triggerCommentId && platformType === PlatformType.BITBUCKET
                    ? await this.codeManagementService.createResponseToComment({
                          ...target,
                          inReplyToId:
                              typeof triggerCommentId === 'string'
                                  ? parseInt(triggerCommentId, 10) ||
                                    triggerCommentId
                                  : triggerCommentId,
                          body: licenseNoticeBody(platformType),
                      })
                    : await this.codeManagementService.createIssueComment({
                          ...target,
                          body: licenseNoticeBody(platformType),
                      });

            return posted ? new Date().toISOString() : undefined;
        } catch (error) {
            this.logger.error({
                message: 'Error posting the no-license notice',
                context: this.stageName,
                error,
                metadata: {
                    organizationAndTeamData,
                    repositoryId: repository?.id,
                    prNumber: pullRequest?.number,
                    platformType,
                },
            });
            return undefined;
        }
    }

    private async createNoActiveSubscriptionComment(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: { id: string; name: string };
        prNumber: number;
        noActiveSubscriptionType: NoActiveSubscriptionType;
        platformType: PlatformType;
    }) {
        if (params.noActiveSubscriptionType === 'no_error') {
            return;
        }

        let message = await this.noActiveSubscriptionGeneralMessage();

        if (params.noActiveSubscriptionType === 'byok_required') {
            message = await this.noBYOKConfiguredMessage();
        } else if (
            params.noActiveSubscriptionType === 'trial_credits_exhausted'
        ) {
            message = await this.trialCreditsExhaustedMessage();
        } else if (params.noActiveSubscriptionType === 'credits_exhausted') {
            message = await this.creditsExhaustedMessage();
        } else if (params.noActiveSubscriptionType === 'license_unavailable') {
            message = await this.licenseUnavailableMessage();
        }

        await this.codeManagementService.createIssueComment({
            organizationAndTeamData: params.organizationAndTeamData,
            repository: params.repository,
            prNumber: params?.prNumber,
            body: kodyCommentBody(message, params.platformType),
        });

        this.logger.log({
            message: `No active subscription found for PR#${params?.prNumber}`,
            context: this.stageName,
            metadata: {
                organizationAndTeamData: params.organizationAndTeamData,
                repository: params.repository,
                prNumber: params?.prNumber,
            },
        });
    }

    private async noActiveSubscriptionGeneralMessage(): Promise<string> {
        return (
            '## Your trial has ended! 😢\n\n' +
            'To keep getting reviews, activate your plan [here](https://app.kodus.io/settings/subscription).\n\n' +
            'Got questions about plans or want to see if we can extend your trial? Talk to our founders [here](https://cal.com/gabrielmalinosqui/30min).😎'
        );
    }

    private async trialCreditsExhaustedMessage(): Promise<string> {
        return (
            "## You've used all your free Kodus-paid PR reviews 🎁\n\n" +
            'Your trial is still active — this just means the PR reviews we ' +
            'cover during the trial are used up.\n\n' +
            '**[Connect your own AI key](https://app.kodus.io/byok)** ' +
            'to keep Kody reviewing — unlimited reviews, on any plan (Free included).\n\n' +
            'Want more trial reviews to finish evaluating before adding a key? ' +
            '[Talk to our founders](https://cal.com/gabrielmalinosqui/30min). 😎'
        );
    }

    private async creditsExhaustedMessage(): Promise<string> {
        return KODUS_CREDITS_EXHAUSTED_COMMENT;
    }

    private async licenseUnavailableMessage(): Promise<string> {
        return (
            '## Subscription check unavailable ⏳\n\n' +
            "We couldn't confirm your subscription right now — the license " +
            'service is temporarily unreachable.\n\n' +
            'Please re-run the review in a few minutes (or push a new commit) ' +
            'and Kody will pick it up.'
        );
    }

    private async noBYOKConfiguredMessage(): Promise<string> {
        return (
            '## BYOK Configuration Required! 🔑\n\n' +
            'Your plan requires a Bring Your Own Key (BYOK) configuration to perform code reviews.\n\n' +
            'Please configure your API keys in [AI Providers](https://app.kodus.io/byok).'
        );
    }

    private isCommandOrigin(context: CodeReviewPipelineContext): boolean {
        return Boolean(context.origin?.startsWith('command'));
    }

    /**
     * The value ValidateConfigStage will act on: global, repository and
     * directory settings merged with the repository's kodus-config.yml, the
     * directory picked from the PR's files. Falls back to the repository and
     * global settings when the PR or the config cannot be read.
     */
    private async isEffectiveAutomatedReviewActive(
        context: CodeReviewPipelineContext,
    ): Promise<boolean> {
        try {
            const files =
                await this.pullRequestManagerService.getChangedFilesMetadata(
                    context.organizationAndTeamData,
                    context.repository,
                    context.pullRequest,
                );

            const config = await this.codeBaseConfigService.getConfig(
                context.organizationAndTeamData,
                context.repository,
                files ?? [],
            );

            if (typeof config?.automatedReviewActive === 'boolean') {
                return config.automatedReviewActive;
            }
        } catch (error) {
            this.logger.warn({
                message:
                    'Could not resolve the effective automatedReviewActive, using repository and global settings',
                context: this.stageName,
                error,
                metadata: {
                    organizationAndTeamData: context.organizationAndTeamData,
                    repositoryId: context.repository?.id,
                    prNumber: context.pullRequest?.number,
                },
            });
        }

        return this.isAutomatedReviewActive(context);
    }

    private async isAutomatedReviewActive(
        context: CodeReviewPipelineContext,
    ): Promise<boolean> {
        try {
            const parameter = await this.parametersService.findByKey(
                ParametersKey.CODE_REVIEW_CONFIG,
                context.organizationAndTeamData,
            );

            const parameterConfig = parameter?.configValue as any;
            const repositoryConfig = parameterConfig?.repositories?.find(
                (repo: any) => repo?.id === context.repository?.id,
            );

            if (
                typeof repositoryConfig?.configs?.automatedReviewActive ===
                'boolean'
            ) {
                return repositoryConfig.configs.automatedReviewActive;
            }

            if (
                typeof parameterConfig?.configs?.automatedReviewActive ===
                'boolean'
            ) {
                return parameterConfig.configs.automatedReviewActive;
            }
        } catch (error) {
            this.logger.warn({
                message: 'Error resolving automatedReviewActive config',
                context: this.stageName,
                error,
                metadata: {
                    organizationAndTeamData: context.organizationAndTeamData,
                    repositoryId: context.repository?.id,
                },
            });
        }

        return true;
    }

    private validatePrerequisites(
        context: CodeReviewPipelineContext,
    ): IStageValidationResult {
        const { pullRequest, repository } = context;

        if (!repository || !repository.id) {
            return {
                canProceed: false,
                details: {
                    message: StageMessageHelper.skippedWithReason(
                        PipelineReasons.PREREQUISITES.MISSING_DATA,
                    ),
                    reasonCode: AutomationMessage.VALIDATION_FAILED,
                },
            };
        }

        if (!pullRequest) {
            return {
                canProceed: false,
                details: {
                    message: StageMessageHelper.skippedWithReason(
                        PipelineReasons.PREREQUISITES.MISSING_DATA,
                    ),
                    reasonCode: AutomationMessage.VALIDATION_FAILED,
                },
            };
        }

        if (
            (pullRequest.state === 'closed' ||
                pullRequest.state === 'merged') &&
            context.origin !== 'command'
        ) {
            return {
                canProceed: false,
                details: {
                    message: StageMessageHelper.skippedWithReason(
                        PipelineReasons.PREREQUISITES.CLOSED,
                    ),
                    reasonCode: AutomationMessage.VALIDATION_FAILED,
                    metadata: {
                        prState: pullRequest.state,
                    },
                },
            };
        }

        if (pullRequest.locked) {
            return {
                canProceed: false,
                details: {
                    message: StageMessageHelper.skippedWithReason(
                        PipelineReasons.PREREQUISITES.LOCKED,
                    ),
                    reasonCode: AutomationMessage.VALIDATION_FAILED,
                    metadata: {
                        isLocked: true,
                    },
                },
            };
        }

        return { canProceed: true };
    }

    /**
     * Notify the PR author once that their PR was skipped because the
     * org has no active license. Rate-limited to one notification per
     * (author, org) per 24h via the shared cache layer so a contributor
     * opening dozens of PRs during an outage gets one notification, not
     * dozens. Best-effort: failures are swallowed.
     */
    private async notifySkippedNoLicense(
        context: CodeReviewPipelineContext,
    ): Promise<void> {
        try {
            const { pullRequest, organizationAndTeamData, repository } =
                context;
            const author = pullRequest?.user as
                | {
                      id?: string | number;
                      uuid?: string;
                      email?: string;
                      username?: string;
                      login?: string;
                      nickname?: string;
                      uniqueName?: string;
                      descriptor?: string;
                  }
                | undefined;

            // Resolve the author handle with the SAME field precedence used to
            // persist `user.username` in the pullRequests collection
            // (PullRequestsService.extractUser), applied to the same
            // `pullRequest.user` object. Keeping these aligned guarantees the
            // notification shows exactly the handle we already store, for every
            // platform: GitHub `login`, GitLab/Bitbucket-DC `username`,
            // Bitbucket-Cloud `nickname`, Azure `uniqueName` (its UPN).
            const authorUsername =
                author?.login ||
                author?.username ||
                author?.nickname ||
                author?.uniqueName ||
                author?.descriptor ||
                undefined;

            const authorRecipient =
                await this.prAuthorRecipientResolver.resolve(
                    {
                        id: author?.id ?? author?.uuid,
                        email: author?.email,
                        login: author?.login ?? author?.username,
                    },
                    organizationAndTeamData.organizationId,
                );

            // Notify the PR author when they're a Kodus user; otherwise fall
            // back to the org owners so an external-contributor / bot PR still
            // alerts someone. Rate-limit per recipient target (the author, or
            // a single "owners" bucket) so a burst of PRs sends one alert.
            const recipients =
                authorRecipient != null && authorRecipient.kind === 'user'
                    ? authorRecipient
                    : recipientByRole(Role.OWNER);
            const rateLimitTarget =
                authorRecipient != null && authorRecipient.kind === 'user'
                    ? authorRecipient.userId
                    : 'owners';

            const rateLimitKey = `notif-rate:review_skipped_no_license:${rateLimitTarget}:${organizationAndTeamData.organizationId}`;
            const allowed = await this.notificationRateLimiter.shouldEmit(
                rateLimitKey,
                SKIPPED_NO_LICENSE_RATE_LIMIT_TTL_SECONDS,
            );
            if (!allowed) return;

            // Pick any active owner's email as the contact (best-effort).
            const owners = await this.usersService.find(
                {
                    organization: {
                        uuid: organizationAndTeamData.organizationId,
                    },
                    role: Role.OWNER,
                },
                [STATUS.ACTIVE],
            );
            const ownerContact = owners?.[0]?.email;

            await this.notificationService.emit({
                event: NotificationEvent.REVIEW_SKIPPED_NO_LICENSE,
                payload: {
                    prUrl: (pullRequest?.url as string) ?? '',
                    repoName: repository?.name ?? '',
                    ownerContact,
                    authorUsername,
                },
                organizationId: organizationAndTeamData.organizationId,
                teamId: organizationAndTeamData.teamId,
                recipients,
            });
        } catch (error) {
            this.logger.error({
                message:
                    'Failed to emit review.skipped_no_license notification',
                error:
                    error instanceof Error ? error : new Error(String(error)),
                context: this.stageName,
            });
        }
    }
}
