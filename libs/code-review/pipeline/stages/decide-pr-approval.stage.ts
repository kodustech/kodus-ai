import { usesNamedApprovalPolicies } from '@libs/code-review/domain/approval/migrate-review-settings';
import { REVIEW_SETTINGS_HOLD_REASON } from '@libs/code-review/domain/approval/unavailable-review-settings';
import { Inject, Injectable } from '@nestjs/common';
import { BasePipelineStage } from '@libs/core/infrastructure/pipeline/abstracts/base-stage.abstract';
import { StageVisibility } from '@libs/core/infrastructure/pipeline/enums/stage-visibility.enum';
import { createLogger } from '@libs/core/log/logger';
import { isFileMatchingGlob } from '@libs/common/utils/glob-utils';
import {
    CODE_AREA_RISK_MAP_SERVICE_TOKEN,
    ICodeAreaRiskMapService,
} from '@libs/platformData/domain/code-area-risk/code-area-risk-map.contract';
import { CodeManagementService } from '@libs/platform/infrastructure/adapters/services/codeManagement.service';
import { PlatformType } from '@libs/core/domain/enums/platform-type.enum';
import {
    approvalPathsOf,
    approvalPolicyForPlatform,
    approvalRiskFromShared,
    approvalPolicyFromConfig,
    evaluateApproval,
    matchesApprovalScope,
    reviewedSnapshotHoldReason,
    type ApprovalRiskAssessment,
} from '@libs/code-review/domain/approval/approval-decision';
import { assessApprovalRisk } from '@libs/code-review/domain/approval/assess-approval-risk';
import {
    LEGACY_RISK_CRITERION_ID,
    riskContextFor,
    riskRulesFor,
} from '@libs/code-review/domain/risk/assess-pr-risk';
import { riskRulesOutOfAuthorScope } from '@libs/code-review/domain/risk/risk-rule-authors';
import { memoizeTeamMembership } from '@libs/code-review/domain/author-condition';
import { reviewsOnlyIgnoredFiles } from '@libs/code-review/infrastructure/agents/custom-agents/custom-agent-scope';
import {
    riskApprovalVeto,
    riskSnapshotMismatch,
} from '@libs/code-review/domain/risk/risk-assessment';
import {
    CONDITIONAL_APPROVAL_ACCESS_SERVICE_TOKEN,
    IConditionalApprovalAccessService,
} from '@libs/code-review/domain/approval/conditional-approval-access.contract';
import { CodeReviewPipelineContext } from '../context/code-review-pipeline.context';
import { ApprovalPoliciesService } from '../services/approval-policies.service';
import {
    RISK_ASSESSMENT_FAILED_REASON,
    SUMMARY_GENERATION_FAILED_REASON,
} from '../constants/error-reasons';
import { approvalPrMetadataKey } from '@libs/code-review/domain/approval/approval-pr-metadata';
import { normalizeReviewFindingId } from '@libs/code-review/domain/approval/verify-delivered-review-findings';
import { DeliveryStatus } from '@libs/platformData/domain/pullRequests/enums/deliveryStatus.enum';

@Injectable()
export class DecidePrApprovalStage extends BasePipelineStage<CodeReviewPipelineContext> {
    readonly stageName = 'DecidePrApprovalStage';
    readonly label = 'Checking approval policies';
    readonly visibility = StageVisibility.SECONDARY;
    readonly errorSeverity = 'partial' as const;

    private readonly logger = createLogger(DecidePrApprovalStage.name);

    constructor(
        private readonly codeManagement: CodeManagementService,
        @Inject(CODE_AREA_RISK_MAP_SERVICE_TOKEN)
        private readonly areaMaps: ICodeAreaRiskMapService,
        @Inject(CONDITIONAL_APPROVAL_ACCESS_SERVICE_TOKEN)
        private readonly conditionalApprovalAccess: IConditionalApprovalAccessService,
        private readonly approvalPolicies: ApprovalPoliciesService,
    ) {
        super();
    }

    protected async executeStage(
        context: CodeReviewPipelineContext,
    ): Promise<CodeReviewPipelineContext> {
        const config = context.codeReviewConfig;
        // A failed risk assessment is judged by the risk veto, which names it;
        // counting it here would replace that reason with "not clean".
        const hasBlockingFailure = (context.errors ?? []).some(
            (error) =>
                error.metadata?.reason !== SUMMARY_GENERATION_FAILED_REASON &&
                error.metadata?.reason !== RISK_ASSESSMENT_FAILED_REASON &&
                ['critical', 'partial'].includes(error.severity ?? 'critical'),
        );
        if (
            !config?.pullRequestApprovalActive ||
            context.onlyCustomAgent ||
            reviewsOnlyIgnoredFiles(context) ||
            context.origin === 'cli'
        ) {
            return context;
        }
        if (config.reviewSettingsError) {
            return this.updateContext(context, (draft) => {
                draft.approvalDecision = {
                    kind: 'hold',
                    reason: REVIEW_SETTINGS_HOLD_REASON,
                };
            });
        }
        if (usesNamedApprovalPolicies(config)) {
            // A fallback posts a different suggestion. The replaced finding
            // still belongs in the review and lacks publication evidence.
            const lineFindings = context.lineComments ?? [];
            const result = await this.approvalPolicies.evaluate({
                organizationAndTeamData: context.organizationAndTeamData,
                repository: context.repository,
                pullRequest: context.pullRequest,
                config,
                platformType: context.platformType,
                reviewClean:
                    lineFindings.length === 0 &&
                    (context.prLevelCommentResults?.length ?? 0) === 0 &&
                    !hasBlockingFailure,
                risk: context.riskAssessment,
                fullPrFiles: context.fullPrFiles,
                heavy: context.heavy,
                previousEligibility:
                    context.lastExecution?.approvalPolicyEligibility,
            });
            return this.updateContext(context, (draft) => {
                draft.approvalDecision = result.decision;
                draft.approvalPolicyEligibility = result.eligibility;
                draft.approvalReviewSummary = {
                    lineFindings: lineFindings.length,
                    lineCommentIds: lineFindings.map((finding) =>
                        finding.deliveryStatus === DeliveryStatus.SENT
                            ? (normalizeReviewFindingId(
                                  finding.codeReviewFeedbackData?.commentId,
                              ) ?? null)
                            : null,
                    ),
                    prFindings: context.prLevelCommentResults?.length ?? 0,
                    complete:
                        Array.isArray(context.lineComments) &&
                        !hasBlockingFailure,
                };
            });
        }
        const configuredPolicy = approvalPolicyFromConfig(config);
        if (
            context.platformType === PlatformType.AZURE_REPOS &&
            configuredPolicy.labels?.length
        ) {
            return this.updateContext(context, (draft) => {
                draft.approvalDecision = {
                    kind: 'hold',
                    reason: 'The provider cannot verify approval labels.',
                };
            });
        }
        const policy = approvalPolicyForPlatform(
            configuredPolicy,
            context.platformType,
        );
        if (
            !policy.labels?.length &&
            !policy.authors?.length &&
            !policy.assessRisk &&
            !policy.sensitivePaths?.length
        ) {
            return context;
        }

        const { pullRequest, organizationAndTeamData, repository } = context;
        if (
            !(await this.conditionalApprovalAccess.isEnabled(
                organizationAndTeamData,
            ))
        ) {
            return this.updateContext(context, (draft) => {
                draft.approvalDecision = {
                    kind: 'hold',
                    reason: 'Conditional approval is unavailable for this organization.',
                };
            });
        }
        const organizationId = organizationAndTeamData.organizationId;
        if (!organizationId) {
            return this.updateContext(context, (draft) => {
                draft.approvalDecision = {
                    kind: 'hold',
                    reason: 'Kody could not identify the organization for risk assessment.',
                };
            });
        }
        const headSha = pullRequest.head?.sha ?? '';
        let labels = pullRequest.tags ?? [];
        let author =
            pullRequest.user?.username ?? pullRequest.user?.login ?? '';
        const livePr = await this.codeManagement.getPullRequest({
            organizationAndTeamData,
            repository,
            prNumber: pullRequest.number,
            includeLabels: true,
        });
        const liveHold =
            reviewedSnapshotHoldReason(livePr, {
                headSha,
                baseSha: pullRequest.base?.sha,
            }) ??
            (policy.labels?.length && !livePr.labels
                ? 'Kody could not read the PR labels from the Git provider.'
                : null);
        if (liveHold) {
            return this.updateContext(context, (draft) => {
                draft.approvalDecision = { kind: 'hold', reason: liveHold };
            });
        }
        labels = livePr.labels ?? labels;
        author = livePr.user?.login ?? author;
        const authorScope = matchesApprovalScope({
            policy: { authors: policy.authors },
            author,
        });
        if (!authorScope.matches) {
            return this.updateContext(context, (draft) => {
                draft.approvalDecision = {
                    kind: 'out-of-scope',
                    requiresHumanApproval: true,
                    reason:
                        authorScope.reason ??
                        'The PR author is outside the approval scope.',
                };
            });
        }

        // Incremental reviews may contain only files changed since Kody's last
        // run. Approval and team path vetoes apply to the entire current PR.
        const needsFiles = policy.assessRisk || !!policy.sensitivePaths?.length;
        const fullFiles = needsFiles
            ? (context.fullPrFiles ??
              (await this.codeManagement.getFilesByPullRequestId({
                  organizationAndTeamData,
                  repository,
                  prNumber: pullRequest.number,
                  headSha,
                  baseSha: pullRequest.base?.sha,
              })))
            : [];
        if (
            needsFiles &&
            (!fullFiles?.length ||
                fullFiles.some((file) => typeof file.filename !== 'string'))
        ) {
            return this.updateContext(context, (draft) => {
                draft.approvalDecision = {
                    kind: 'hold',
                    reason: 'Kody could not verify the complete PR diff.',
                };
            });
        }
        const paths = approvalPathsOf(fullFiles);

        const sensitive = paths.some((path) =>
            isFileMatchingGlob(path, policy.sensitivePaths ?? []),
        );
        // Compatibility projection for persisted executions and the approval
        // cron. Shared consumers use riskAssessment, never these old levels.
        const sharedRisk = context.riskAssessment;
        let risk: ApprovalRiskAssessment | undefined =
            config.riskAssessmentActive === true
                ? approvalRiskFromShared(sharedRisk, headSha)
                : undefined;
        // Preserve the assessment even if the required label arrives after
        // review; the cron can then reconsider this exact reviewed head.
        if (
            policy.assessRisk &&
            config.riskAssessmentActive === undefined &&
            !sensitive &&
            headSha
        ) {
            let areaMap;
            try {
                const storedMap = await this.areaMaps.read(
                    organizationId,
                    repository.id,
                );
                // Partial history still contains positive bug evidence. The
                // assessment receives coverage and treats missing areas as
                // unknown rather than as proof of safety.
                areaMap = storedMap;
            } catch (error) {
                this.logger.warn({
                    message: 'Area map unavailable during approval assessment',
                    context: this.stageName,
                    error,
                });
                return this.updateContext(context, (draft) => {
                    draft.approvalDecision = {
                        kind: 'hold',
                        reason: 'Kody could not load historical risk evidence.',
                    };
                });
            }
            const { outOfScope } = await riskRulesOutOfAuthorScope(
                config.riskCriteria,
                fullFiles,
                author,
                memoizeTeamMembership((team, login) =>
                    this.codeManagement.getApprovalTeamMembership({
                        organizationAndTeamData,
                        repository,
                        team,
                        author: login,
                    }),
                ),
            );
            risk = await assessApprovalRisk({
                organizationId,
                prNumber: pullRequest.number,
                title: pullRequest.title,
                body: pullRequest.body,
                headSha,
                files: fullFiles,
                // The team's rules and its old free-text instruction as
                // context, as the shared assessment sends them.
                rules: riskRulesFor(config.riskCriteria, fullFiles, outOfScope),
                // The old instruction is the legacy rule's own text, so a
                // legacy rule left out of the author scope leaves it out too.
                teamContext: outOfScope.includes(LEGACY_RISK_CRITERION_ID)
                    ? undefined
                    : (riskContextFor(
                          config.riskCriteria,
                          fullFiles,
                          outOfScope,
                      ) ??
                      (policy.riskInstructions?.trim() || undefined)),
                language: config.languageResultPrompt,
                areaMap,
                modelSlot: config.resolvedModelSlot,
            });
        }
        const sharedVeto =
            config.riskAssessmentActive === true
                ? riskApprovalVeto(true, sharedRisk, {
                      headSha,
                      baseSha: livePr.base?.sha,
                      description: livePr,
                  })
                : undefined;
        const approvalInput = {
            approvalActive: true,
            policy,
            author,
            labels,
            changedPaths: paths,
            reviewClean:
                (context.lineComments?.length ?? 0) === 0 &&
                (context.prLevelCommentResults?.length ?? 0) === 0 &&
                !hasBlockingFailure,
            risk,
            currentHeadSha: headSha,
        };
        // The cron may lift a hold that risk alone caused once the same head
        // is assessed low, so the hold records that nothing else held it.
        const decision = sharedVeto
            ? {
                  kind: 'hold' as const,
                  reason: sharedVeto,
                  ...(sharedRisk?.status === 'assessed' &&
                      sharedRisk.riskIdentified &&
                      !riskSnapshotMismatch(sharedRisk, {
                          headSha,
                          baseSha: livePr.base?.sha,
                          description: livePr,
                      }) && { requiresHumanApproval: true as const }),
                  ...(evaluateApproval({
                      ...approvalInput,
                      policy: policy && { ...policy, assessRisk: false },
                  }).kind === 'approve'
                      ? { heldBy: 'risk' as const }
                      : {}),
              }
            : evaluateApproval(approvalInput);
        return this.updateContext(context, (draft) => {
            draft.approvalRisk = risk;
            draft.approvalDecision = {
                ...decision,
                ...(headSha && pullRequest.base?.sha
                    ? {
                          reviewedHeadSha: headSha,
                          reviewedBaseSha: pullRequest.base.sha,
                          reviewedMetadataKey: approvalPrMetadataKey(livePr),
                      }
                    : {}),
            };
            // The shared assessment records its own failure in AssessPrRiskStage.
            if (
                risk?.level === 'unknown' &&
                config.riskAssessmentActive !== true
            ) {
                draft.errors ??= [];
                draft.errors.push({
                    stage: this.stageName,
                    severity: 'partial',
                    error: new Error(risk.reason),
                    metadata: {
                        reason: RISK_ASSESSMENT_FAILED_REASON,
                        ...risk.failure,
                    },
                });
            }
        });
    }
}
