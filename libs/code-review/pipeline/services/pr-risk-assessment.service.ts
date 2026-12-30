import { Inject, Injectable } from '@nestjs/common';
import { OrganizationParametersKey } from '@libs/core/domain/enums';
import {
    IOrganizationParametersService,
    ORGANIZATION_PARAMETERS_SERVICE_TOKEN,
} from '@libs/organization/domain/organizationParameters/contracts/organizationParameters.service.contract';
import {
    CODE_AREA_RISK_MAP_SERVICE_TOKEN,
    ICodeAreaRiskMapService,
} from '@libs/platformData/domain/code-area-risk/code-area-risk-map.contract';
import {
    CONDITIONAL_APPROVAL_ACCESS_SERVICE_TOKEN,
    IConditionalApprovalAccessService,
} from '@libs/code-review/domain/approval/conditional-approval-access.contract';
import { CodeManagementService } from '@libs/platform/infrastructure/adapters/services/codeManagement.service';
import {
    assessPrRisk,
    prRiskSnapshot,
} from '@libs/code-review/domain/risk/assess-pr-risk';
import {
    matchesRiskSnapshot,
    RISK_NO_ACCESS_REASON,
    type RiskAssessmentResult,
} from '@libs/code-review/domain/risk/risk-assessment';
import { isByokConfig, LLM_TASK } from '@libs/llm/byok-config';
import { resolveTaskSlot } from '@libs/llm/resolve-task-model';
import {
    PermissionValidationService,
    ValidationErrorType,
} from '@libs/ee/shared/services/permissionValidation.service';
import { createLogger } from '@libs/core/log/logger';
import type {
    CodeReviewConfig,
    FileChange,
} from '@libs/core/infrastructure/config/types/general/codeReview.type';
import type { OrganizationAndTeamData } from '@libs/core/infrastructure/config/types/general/organizationAndTeamData';
import { hasCompletePrFileList } from '@libs/code-review/domain/review-files';
import {
    riskCriteriaSchema,
    type RiskCriterion,
} from '@libs/core/infrastructure/config/types/general/risk-assessment';
import {
    hasAuthorScope,
    riskRulesOutOfAuthorScope,
    type RiskAuthorScope,
} from '@libs/code-review/domain/risk/risk-rule-authors';
import { memoizeTeamMembership } from '@libs/code-review/domain/author-condition';

export interface PrRiskAssessmentRequest {
    organizationAndTeamData: OrganizationAndTeamData;
    repository: { id: string; name: string };
    pullRequest: {
        number: number;
        title: string;
        body?: string;
        head?: { sha?: string };
        base?: { sha?: string };
        stats?: { total_files: number };
        changedFilesCount?: number;
    };
    codeReviewConfig?: Pick<
        CodeReviewConfig,
        'riskAssessmentActive' | 'riskCriteria' | 'languageResultPrompt'
    >;
    origin: string;
    lastExecution?: { riskAssessment?: RiskAssessmentResult };
    fullPrFiles?: FileChange[];
    riskConfigurationUnavailable?: boolean;
}

export interface PrRiskAssessmentResponse {
    assessment: RiskAssessmentResult;
    fullPrFiles?: FileChange[];
}

const RISK_SETTINGS_UNRESOLVED_REASON =
    'Kody could not resolve PR-wide risk settings.';
const RISK_PREVIEW_TRIAL_LIMIT_REASON =
    'The trial PR reviews are used up, so Kody cannot preview risk. Connect your own model key or subscribe to keep previewing.';
const RISK_PREVIEW_CREDITS_REASON =
    'Kody cannot preview risk: the organization has no Kodus credits left.';
const RISK_PREVIEW_BYOK_REASON =
    'Kody cannot preview risk: this plan needs your own model key.';

@Injectable()
export class PrRiskAssessmentService {
    readonly stageName = 'PrRiskAssessmentService';
    private readonly logger = createLogger(PrRiskAssessmentService.name);

    constructor(
        private readonly codeManagement: CodeManagementService,
        @Inject(CODE_AREA_RISK_MAP_SERVICE_TOKEN)
        private readonly areaMaps: ICodeAreaRiskMapService,
        @Inject(ORGANIZATION_PARAMETERS_SERVICE_TOKEN)
        private readonly organizationParameters: IOrganizationParametersService,
        @Inject(CONDITIONAL_APPROVAL_ACCESS_SERVICE_TOKEN)
        private readonly access: IConditionalApprovalAccessService,
        private readonly permissions: PermissionValidationService,
    ) {}

    async assess(
        context: PrRiskAssessmentRequest,
    ): Promise<PrRiskAssessmentResponse> {
        let fullPrFiles = context.fullPrFiles;
        const unavailable = (
            reason: string,
            expected?: true,
        ): PrRiskAssessmentResponse => ({
            assessment: {
                status: 'unavailable',
                reason,
                ...(expected ? { expected } : {}),
            },
            fullPrFiles,
        });
        const riskActive =
            context.codeReviewConfig?.riskAssessmentActive === true;
        // Also set when only approval settings failed: then no assessment was
        // part of this review, and that failure is not the risk stage's.
        if (context.riskConfigurationUnavailable && !riskActive)
            return unavailable(RISK_SETTINGS_UNRESOLVED_REASON, true);
        // Absent is a legacy configuration, handled by the existing approval
        // path until the scope migration explicitly enables shared assessment.
        if (!riskActive) {
            return { assessment: { status: 'disabled' }, fullPrFiles };
        }
        if (context.origin === 'cli')
            return unavailable(
                'PR risk assessment requires a provider PR snapshot.',
                true,
            );
        try {
            const { organizationAndTeamData, repository, pullRequest } =
                context;
            // Nothing failed: the organization does not have the feature. The
            // result still holds approval, but the review is not incomplete. A
            // lookup that failed throws, and is reported as a failure below.
            // First, because without access no setting below matters.
            if (
                !(await this.access.isEnabled(organizationAndTeamData, {
                    throwOnLookupFailure: true,
                }))
            ) {
                return unavailable(RISK_NO_ACCESS_REASON, true);
            }
            if (context.riskConfigurationUnavailable)
                return unavailable(RISK_SETTINGS_UNRESOLVED_REASON);
            // A review reaches this stage only after its prerequisites checked
            // the license, the trial's review credits and BYOK. A preview runs
            // from the settings page or the CLI with none of that in front of
            // it, so it checks the same rules here: a trial with its reviews
            // used up must not keep calling a Kodus-paid model.
            if (context.origin === 'preview') {
                const blocked = await this.previewBlockedReason(
                    organizationAndTeamData,
                );
                if (blocked) return unavailable(blocked, true);
            }
            const criteria = riskCriteriaSchema.safeParse(
                context.codeReviewConfig.riskCriteria ?? [],
            );
            if (!criteria.success)
                return unavailable('Risk criteria are invalid.');
            const organizationId = organizationAndTeamData.organizationId;
            const headSha = pullRequest.head?.sha;
            const baseSha = pullRequest.base?.sha;
            if (!organizationId || !headSha || !baseSha) {
                return unavailable(
                    'Kody could not verify the complete PR snapshot.',
                );
            }
            // Full provider diff, not preliminaryFiles (which may be incremental),
            // and no ignorePaths filtering: removals and old rename paths matter.
            const files =
                fullPrFiles ??
                (await this.codeManagement.getFilesByPullRequestId({
                    organizationAndTeamData,
                    repository,
                    prNumber: pullRequest.number,
                    headSha,
                    baseSha,
                }));
            if (!hasCompletePrFileList(files, pullRequest.changedFilesCount)) {
                return unavailable(
                    'Kody could not verify the complete PR diff.',
                );
            }
            const live = await this.codeManagement.getPullRequest({
                organizationAndTeamData,
                repository,
                prNumber: pullRequest.number,
            });
            if (live?.head?.sha !== headSha || live?.base?.sha !== baseSha) {
                return unavailable(
                    'The PR changed while Kody was reading its diff.',
                    true,
                );
            }
            if (!hasCompletePrFileList(files, live.changedFilesCount))
                return unavailable(
                    'Kody could not verify the complete PR diff.',
                );
            fullPrFiles = files;
            const stored = await this.organizationParameters.findByKey(
                OrganizationParametersKey.BYOK_CONFIG,
                organizationAndTeamData,
            );
            const { slot, verdict } = resolveTaskSlot(
                isByokConfig(stored?.configValue)
                    ? stored.configValue
                    : undefined,
                LLM_TASK.riskAssessment,
            );
            if (verdict && !verdict.modelId)
                return unavailable(
                    'No eligible risk assessment model is available.',
                );
            const areaMap = await this.areaMaps.read(
                organizationId,
                repository.id,
            );
            const authorScope = await this.authorScope(
                context,
                criteria.data,
                files,
                live.user?.login,
            );
            const assessmentInput = {
                organizationId,
                repositoryId: repository.id,
                prNumber: pullRequest.number,
                baseSha,
                headSha,
                title: pullRequest.title,
                body: pullRequest.body,
                files,
                criteria: criteria.data,
                language: context.codeReviewConfig.languageResultPrompt,
                areaMap,
                modelSlot: slot,
                authorScope,
            };
            if (
                matchesRiskSnapshot(
                    context.lastExecution?.riskAssessment,
                    prRiskSnapshot(assessmentInput),
                )
            ) {
                return {
                    assessment: context.lastExecution.riskAssessment,
                    fullPrFiles,
                };
            }
            if (
                await this.permissions.gateKodusCreditsForSlot(
                    slot,
                    organizationAndTeamData,
                    this.stageName,
                )
            ) {
                return unavailable(
                    'Risk assessment could not run with the available model credits.',
                );
            }
            const risk = await assessPrRisk(assessmentInput);
            return { assessment: risk, fullPrFiles };
        } catch (error) {
            this.logger.warn({
                message: 'Shared PR risk assessment unavailable',
                context: this.stageName,
                metadata: {
                    ...context.organizationAndTeamData,
                    prNumber: context.pullRequest.number,
                    repositoryId: context.repository.id,
                },
                error,
            });
            return {
                assessment: {
                    status: 'unavailable',
                    reason: 'Kody could not assess risk for this PR.',
                    failure: {
                        category: 'unexpected',
                        errorName:
                            error instanceof Error
                                ? error.name
                                : 'UnknownError',
                    },
                },
                fullPrFiles,
            };
        }
    }

    /** Which rules the PR's opener puts out of play, read from the provider. */
    private async authorScope(
        context: PrRiskAssessmentRequest,
        criteria: RiskCriterion[],
        files: FileChange[],
        author: string | undefined,
    ): Promise<RiskAuthorScope> {
        let teamLookups = 0;
        const membership = memoizeTeamMembership((team, login) => {
            teamLookups += 1;
            return this.codeManagement.getApprovalTeamMembership({
                organizationAndTeamData: context.organizationAndTeamData,
                repository: context.repository,
                team,
                author: login,
            });
        });
        const scope = await riskRulesOutOfAuthorScope(
            criteria,
            files,
            author,
            membership,
        );
        if (criteria.some(hasAuthorScope))
            this.logger[scope.unverified.length ? 'warn' : 'log']({
                message: 'Risk rules scoped by PR author',
                context: this.stageName,
                metadata: {
                    organizationId:
                        context.organizationAndTeamData.organizationId,
                    teamId: context.organizationAndTeamData.teamId,
                    repositoryId: context.repository.id,
                    prNumber: context.pullRequest.number,
                    origin: context.origin,
                    outOfScopeRuleIds: scope.outOfScope,
                    unverifiedRuleIds: scope.unverified,
                    authorKnown: !!author?.trim(),
                    teamLookups,
                },
            });
        return scope;
    }

    /**
     * Why a preview may not call a model, or undefined when it may. Same
     * gate as a review, on the risk task's model, without a PR author's
     * seat (a preview has none) and without spending a trial review credit.
     * A license read that failed throws, and the preview reports a failure.
     */
    private async previewBlockedReason(
        organizationAndTeamData: OrganizationAndTeamData,
    ): Promise<string | undefined> {
        const gate = await this.permissions.validateExecutionPermissions(
            organizationAndTeamData,
            undefined,
            this.stageName,
            { task: LLM_TASK.riskAssessment, requireUserSeat: false },
        );
        if (gate.allowed) return undefined;
        switch (gate.errorType) {
            case ValidationErrorType.LICENSE_UNAVAILABLE:
                throw new Error('The license service did not answer.');
            case ValidationErrorType.PLAN_LIMIT_EXCEEDED:
                return RISK_PREVIEW_TRIAL_LIMIT_REASON;
            case ValidationErrorType.CREDITS_EXHAUSTED:
                return RISK_PREVIEW_CREDITS_REASON;
            case ValidationErrorType.BYOK_REQUIRED:
                return RISK_PREVIEW_BYOK_REASON;
            default:
                return RISK_NO_ACCESS_REASON;
        }
    }
}
