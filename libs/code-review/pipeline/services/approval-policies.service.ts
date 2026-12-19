import { createLogger } from '@libs/core/log/logger';
import { hasCompletePrFileList } from '@libs/code-review/domain/review-files';
import { Inject, Injectable } from '@nestjs/common';
import { OrganizationParametersKey } from '@libs/core/domain/enums';
import { PlatformType } from '@libs/core/domain/enums/platform-type.enum';
import type {
    CodeReviewConfig,
    FileChange,
} from '@libs/core/infrastructure/config/types/general/codeReview.type';
import type { OrganizationAndTeamData } from '@libs/core/infrastructure/config/types/general/organizationAndTeamData';
import { CodeManagementService } from '@libs/platform/infrastructure/adapters/services/codeManagement.service';
import {
    ORGANIZATION_PARAMETERS_SERVICE_TOKEN,
    type IOrganizationParametersService,
} from '@libs/organization/domain/organizationParameters/contracts/organizationParameters.service.contract';
import {
    CONDITIONAL_APPROVAL_ACCESS_SERVICE_TOKEN,
    type IConditionalApprovalAccessService,
} from '@libs/code-review/domain/approval/conditional-approval-access.contract';
import {
    evaluateApprovalPolicies,
    approvalPoliciesFromConfig,
    eligibilityReusable,
    isSettledEligibilityCause,
    policyResultsNotEvaluated,
    type PolicyEligibility,
} from '@libs/code-review/domain/approval/approval-policies';
import {
    assessPolicyEligibility,
    loggableErrorName,
    policyEligibilityKey,
    type PolicyEligibilityInput,
} from '@libs/code-review/domain/approval/assess-policy-eligibility';
import {
    reviewedSnapshotHoldReason,
    type ApprovalDecision,
} from '@libs/code-review/domain/approval/approval-decision';
import { approvalPrMetadataKey } from '@libs/code-review/domain/approval/approval-pr-metadata';
import { withoutManagedHumanReviewLabel } from '@libs/code-review/domain/approval/human-review-label-name';
import {
    riskApprovalVeto,
    riskSnapshotMismatch,
    type RiskAssessmentResult,
} from '@libs/code-review/domain/risk/risk-assessment';
import type { NormalizedModel } from '@libs/llm/byok-config';
import { PermissionValidationService } from '@libs/ee/shared/services/permissionValidation.service';
import { routeReviewModelForMode } from '../stages/route-code-review-model';

export type ApprovalEligibilityCache = Record<string, PolicyEligibility>;

export interface ApprovalPoliciesRequest {
    organizationAndTeamData: OrganizationAndTeamData;
    repository: { id: string; name: string };
    pullRequest: {
        number: number;
        head?: { sha?: string };
        base?: { sha?: string };
        stats?: { total_files: number };
    };
    config: CodeReviewConfig;
    platformType: PlatformType;
    reviewClean: boolean;
    risk?: RiskAssessmentResult;
    fullPrFiles?: FileChange[];
    heavy?: boolean;
    /** The review ran as Ultra: its single-model steps used the org's model. */
    ultra?: boolean;
    previousEligibility?: ApprovalEligibilityCache;
    /**
     * Decide only on what needs no model call: risk is left out and every
     * eligibility instruction counts as met. Approve means a risk assessment
     * could still decide the PR; anything else holds it regardless.
     */
    fixedConditionsOnly?: boolean;
}

@Injectable()
export class ApprovalPoliciesService {
    private readonly logger = createLogger(ApprovalPoliciesService.name);
    constructor(
        private readonly codeManagement: CodeManagementService,
        @Inject(ORGANIZATION_PARAMETERS_SERVICE_TOKEN)
        private readonly organizationParameters: IOrganizationParametersService,
        @Inject(CONDITIONAL_APPROVAL_ACCESS_SERVICE_TOKEN)
        private readonly access: IConditionalApprovalAccessService,
        private readonly permissions: PermissionValidationService,
    ) {}

    async evaluate(input: ApprovalPoliciesRequest): Promise<{
        decision: ApprovalDecision;
        eligibility: ApprovalEligibilityCache;
    }> {
        const eligibility: ApprovalEligibilityCache = {};
        const headSha = input.pullRequest.head?.sha ?? '';
        const baseSha = input.pullRequest.base?.sha ?? '';
        const hold = (reason: string) => ({
            decision: {
                kind: 'hold' as const,
                reason,
                reviewedHeadSha: headSha,
                reviewedBaseSha: baseSha,
            },
            eligibility,
        });
        if (!input.config.pullRequestApprovalActive)
            return {
                decision: {
                    kind: 'disabled',
                    reason: 'Automatic approval is disabled.',
                },
                eligibility,
            };
        // A hold before any policy was judged still lists them, as not checked.
        // Plain hold when the policy config itself cannot be read.
        const holdUnjudged = (reason: string) => {
            const held = hold(reason);
            try {
                return {
                    ...held,
                    decision: {
                        ...held.decision,
                        policies: policyResultsNotEvaluated(
                            approvalPoliciesFromConfig(input.config),
                            'unjudged',
                        ),
                    },
                };
            } catch {
                return held;
            }
        };
        if (input.config.reviewSettingsError)
            return hold(REVIEW_SETTINGS_HOLD_REASON);
        if (!input.reviewClean)
            return holdUnjudged('The review is not clean or did not complete.');
        if (
            !headSha ||
            !baseSha ||
            !input.organizationAndTeamData.organizationId
        )
            return hold('The reviewed PR snapshot could not be verified.');
        let phase = 'policy-config';
        try {
            // Bitbucket never applied legacy approvalLabels. Preserve migrated
            // behavior; the settings writer rejects every new canonical label condition.
            const policies = approvalPoliciesFromConfig(input.config).map(
                (policy) =>
                    input.platformType === PlatformType.BITBUCKET &&
                    policy.id === 'legacy-approval'
                        ? { ...policy, labels: [] }
                        : policy,
            );
            const enabled = policies.filter((policy) => policy.enabled);
            const advanced =
                enabled.length > 1 ||
                !!input.config.approvalSensitivePaths?.length ||
                enabled.some(
                    (policy) =>
                        policy.labels?.length ||
                        policy.authors?.length ||
                        policy.authorTeams?.length ||
                        policy.includedFiles?.length ||
                        policy.excludedFiles?.length ||
                        policy.maxChangedLines !== undefined ||
                        policy.instruction?.trim(),
                );
            if (
                advanced &&
                !(await this.access.isEnabled(input.organizationAndTeamData))
            )
                return hold(
                    'Approval policies are unavailable for this organization.',
                );
            const request = {
                organizationAndTeamData: input.organizationAndTeamData,
                repository: input.repository,
                prNumber: input.pullRequest.number,
            };
            phase = 'pr-snapshot';
            const live = await this.codeManagement.getPullRequest({
                ...request,
                includeLabels: true,
            });
            // Before the risk veto: a push during the review also leaves the
            // risk unavailable, and that reason would hide the push.
            const snapshotHold = reviewedSnapshotHoldReason(live, {
                headSha,
                baseSha,
            });
            if (snapshotHold) return holdUnjudged(snapshotHold);
            const riskEnabled =
                !input.fixedConditionsOnly &&
                input.config.riskAssessmentActive === true;
            const currentRiskVeto = riskApprovalVeto(riskEnabled, input.risk, {
                headSha,
                baseSha,
                description: live,
            });
            if (currentRiskVeto) {
                const held = holdUnjudged(currentRiskVeto);
                if (
                    input.risk?.status === 'assessed' &&
                    input.risk.riskIdentified &&
                    !riskSnapshotMismatch(input.risk, {
                        headSha,
                        baseSha,
                        description: live,
                    })
                ) {
                    return {
                        ...held,
                        decision: {
                            ...held.decision,
                            requiresHumanApproval: true,
                            reviewedMetadataKey: approvalPrMetadataKey(live),
                        },
                    };
                }
                return held;
            }
            const needsFiles =
                policies.some(
                    (policy) =>
                        policy.enabled &&
                        (policy.includedFiles?.length ||
                            policy.excludedFiles?.length ||
                            policy.maxChangedLines !== undefined ||
                            policy.instruction?.trim()),
                ) || !!input.config.approvalSensitivePaths?.length;
            phase = 'pr-files';
            const files = needsFiles
                ? (input.fullPrFiles ??
                  (await this.codeManagement.getFilesByPullRequestId({
                      ...request,
                      headSha,
                      baseSha,
                  })))
                : [];
            // The host's file API must return a complete listing. Pipeline
            // stats count analysed files after ignore/deletion filtering.
            // They are not a lower bound either: incremental reverts can make
            // that subset larger than the current PR's complete file list.
            if (
                needsFiles &&
                !hasCompletePrFileList(files, live.changedFilesCount)
            )
                return holdUnjudged(
                    'The complete PR file list could not be verified.',
                );
            let modelLoaded = false;
            let modelSlot: NormalizedModel | undefined;
            let modelAvailable = true;
            const where = (policy: PolicyEligibilityInput['policy']) => ({
                organizationId: input.organizationAndTeamData.organizationId,
                teamId: input.organizationAndTeamData.teamId,
                repositoryId: input.repository.id,
                prNumber: input.pullRequest.number,
                policyId: policy.id,
                headSha,
            });
            // One line per result that was not reused: the cron re-checks
            // every two minutes, and a reused verdict says nothing new.
            const reportUndecided = (
                policy: PolicyEligibilityInput['policy'],
                result: PolicyEligibility,
            ) => {
                // A failed model call and exhausted credits are logged where
                // they were found: the call with its category, credits by the gate.
                if (
                    result.status !== 'unavailable' ||
                    result.cause === 'error' ||
                    result.cause === 'credits'
                )
                    return result;
                this.logger[
                    isSettledEligibilityCause(result.cause) ? 'log' : 'warn'
                ]({
                    message: 'Approval eligibility instruction left undecided',
                    context: ApprovalPoliciesService.name,
                    metadata: { ...where(policy), cause: result.cause },
                });
                return result;
            };
            const judge = async (
                policy: PolicyEligibilityInput['policy'],
            ): Promise<PolicyEligibility> => {
                if (input.fixedConditionsOnly) return { status: 'eligible' };
                if (!modelLoaded) {
                    if (input.config.resolvedModelSlot)
                        modelSlot = input.config.resolvedModelSlot;
                    else {
                        const stored =
                            await this.organizationParameters.findByKey(
                                OrganizationParametersKey.BYOK_CONFIG,
                                input.organizationAndTeamData,
                            );
                        const resolution = routeReviewModelForMode(
                            stored?.configValue,
                            input.config,
                            { heavy: input.heavy, ultra: input.ultra },
                        );
                        modelSlot = resolution.resolvedModelSlot;
                        modelAvailable = !resolution.blocked;
                    }
                    modelLoaded = true;
                }
                if (!modelAvailable)
                    return reportUndecided(policy, {
                        status: 'unavailable',
                        cause: 'model-unavailable',
                    });
                const judgmentInput: PolicyEligibilityInput = {
                    organizationId:
                        input.organizationAndTeamData.organizationId,
                    repositoryId: input.repository.id,
                    prNumber: input.pullRequest.number,
                    headSha,
                    baseSha,
                    title: live.title,
                    body: live.body,
                    author: live.user?.login,
                    // Kody adds and removes it after the review: not evidence.
                    labels: withoutManagedHumanReviewLabel(
                        live.labels,
                        input.config,
                    ),
                    files,
                    policy,
                    modelSlot,
                };
                const key = policyEligibilityKey(judgmentInput);
                const cached = input.previousEligibility?.[key];
                if (eligibilityReusable(cached, key)) {
                    eligibility[key] = cached;
                    return cached;
                }
                if (
                    await this.permissions.gateKodusCreditsForSlot(
                        modelSlot,
                        input.organizationAndTeamData,
                        'ApprovalPoliciesService',
                    )
                )
                    return reportUndecided(policy, {
                        status: 'unavailable',
                        key,
                        cause: 'credits',
                    });
                const result = await assessPolicyEligibility(judgmentInput);
                eligibility[key] = result;
                return reportUndecided(policy, result);
            };
            const judgeEligibility = async (
                policy: PolicyEligibilityInput['policy'],
            ): Promise<PolicyEligibility> => {
                try {
                    return await judge(policy);
                } catch (error) {
                    // The evaluation swallows a throw as "no verdict"; say why here.
                    this.logger.warn({
                        message:
                            'Approval eligibility instruction left undecided',
                        context: ApprovalPoliciesService.name,
                        metadata: {
                            ...where(policy),
                            cause: 'error',
                            errorName: loggableErrorName(error),
                        },
                    });
                    return { status: 'unavailable', cause: 'error' };
                }
            };
            phase = 'policy-evaluation';
            const decision = await evaluateApprovalPolicies({
                approvalActive: true,
                policies,
                reviewClean: input.reviewClean,
                riskEnabled,
                risk: input.risk,
                currentHeadSha: headSha,
                currentBaseSha: baseSha,
                currentDescription: live,
                platformType: input.platformType,
                author: live.user?.login,
                labels: live.labels,
                files,
                sensitivePaths: input.config.approvalSensitivePaths,
                resolveTeamMembership: (team, author) =>
                    this.codeManagement.getApprovalTeamMembership({
                        organizationAndTeamData: input.organizationAndTeamData,
                        repository: input.repository,
                        team,
                        author,
                    }),
                judgeEligibility,
            });
            // A provider read or model call can race a new commit or base update.
            if (decision.kind === 'approve' && !input.fixedConditionsOnly) {
                phase = 'final-snapshot';
                const current = await this.codeManagement.getPullRequest({
                    ...request,
                    includeLabels: true,
                });
                // A read that returned nothing is unknown, not "the PR changed".
                const unreadable = !current?.head?.sha || !current?.base?.sha;
                if (
                    unreadable ||
                    current.head.sha !== headSha ||
                    current.base.sha !== baseSha ||
                    approvalPrMetadataKey(current) !==
                        approvalPrMetadataKey(live)
                ) {
                    // Policies were judged: keep their results beside the hold.
                    const held = hold(
                        unreadable
                            ? 'Kody could not read the current PR from the Git provider.'
                            : 'The PR changed while approval conditions were evaluated.',
                    );
                    return {
                        ...held,
                        decision: {
                            ...held.decision,
                            policies: decision.policies,
                        },
                    };
                }
            }
            return {
                decision: {
                    ...decision,
                    reviewedHeadSha: headSha,
                    reviewedBaseSha: baseSha,
                    reviewedMetadataKey: approvalPrMetadataKey(live),
                },
                eligibility,
            };
        } catch (error) {
            const sources = [
                'libs/code-review/pipeline/services/approval-policies.service.ts',
                'libs/code-review/domain/approval/approval-policies.ts',
                'libs/code-review/domain/approval/approval-pr-metadata.ts',
                'libs/code-review/domain/approval/approval-file-conditions.ts',
                'libs/platform/infrastructure/adapters/services/codeManagement.service.ts',
                'libs/platform/infrastructure/adapters/services/github/github.service.ts',
            ];
            const stack = error instanceof Error ? error.stack : undefined;
            const sourceFile = sources.find((file) =>
                stack?.includes(file + ':'),
            );
            const line = sourceFile
                ? Number(stack?.split(sourceFile + ':')[1]?.split(':')[0])
                : undefined;
            this.logger.warn({
                message: 'Approval conditions could not be verified',
                context: ApprovalPoliciesService.name,
                metadata: {
                    organizationId:
                        input.organizationAndTeamData.organizationId,
                    teamId: input.organizationAndTeamData.teamId,
                    repositoryId: input.repository.id,
                    prNumber: input.pullRequest.number,
                    phase,
                    errorType:
                        error instanceof Error &&
                        [
                            'Error',
                            'TypeError',
                            'ReferenceError',
                            'ZodError',
                            'QueryFailedError',
                        ].includes(error.name)
                            ? error.name
                            : 'Unknown',
                    sourceFile,
                    sourceLine:
                        typeof line === 'number' &&
                        Number.isInteger(line) &&
                        line > 0 &&
                        line < 100000
                            ? line
                            : undefined,
                },
            });
            return holdUnjudged('Approval conditions could not be verified.');
        }
    }
}
import { REVIEW_SETTINGS_HOLD_REASON } from '@libs/code-review/domain/approval/unavailable-review-settings';
