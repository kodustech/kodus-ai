import { AsyncLocalStorage } from 'node:async_hooks';
import { setTimeout as sleep } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { calculateBackoffIntervalExact } from '@libs/common/utils/polling/exponential-backoff';
import { NO_RATIONALE_FROM_MODEL } from '@libs/code-review/domain/approval/assess-policy-eligibility';
import { usesNamedApprovalPolicies } from '@libs/code-review/domain/approval/migrate-review-settings';
import { REVIEW_SETTINGS_HOLD_REASON } from '@libs/code-review/domain/approval/unavailable-review-settings';
import {
    ApprovalRecheckOutcome,
    ApprovalRecheckRequest,
    ApprovalRecheckSkip,
    IApprovalRecheck,
} from '@libs/code-review/domain/approval/approval-recheck.contract';
import { createLogger } from '@libs/core/log/logger';
import { cronRunGate } from '@libs/core/infrastructure/services/cron-run-gate';
import { Inject, Injectable, Optional } from '@nestjs/common';
import {
    ORGANIZATION_PARAMETERS_SERVICE_TOKEN,
    IOrganizationParametersService,
} from '@libs/organization/domain/organizationParameters/contracts/organizationParameters.service.contract';
import { OrganizationParametersKey } from '@libs/core/domain/enums/organization-parameters-key.enum';
import {
    isCurrentRiskAssessment,
    riskApprovalVeto,
    type RiskAssessmentResult,
} from '@libs/code-review/domain/risk/risk-assessment';
import {
    prRiskConfigurationKey,
    prRiskDescriptionKey,
} from '@libs/code-review/domain/risk/risk-configuration';
import { ApprovalPoliciesService } from '@libs/code-review/pipeline/services/approval-policies.service';
import { PrRiskAssessmentService } from '@libs/code-review/pipeline/services/pr-risk-assessment.service';
import { OwnChangeRequestService } from '@libs/code-review/pipeline/services/own-change-request.service';
import { hostCommentKey } from '@libs/code-review/domain/approval/own-change-request';
import {
    normalizeImplementationStatus,
    resolvesSuggestionThread,
} from '@libs/platformData/domain/pullRequests/implementation-status';
import { deliveredReviewFindingsHoldReason } from '@libs/code-review/domain/approval/verify-delivered-review-findings';
import { approvalPrMetadataKey } from '@libs/code-review/domain/approval/approval-pr-metadata';
import { isByokConfig, LLM_TASK } from '@libs/llm/byok-config';
import { resolveTaskSlot } from '@libs/llm/resolve-task-model';
import pLimit from 'p-limit';
import {
    APPROVAL_RESTORED_REASON,
    approvalRiskAtHead,
    holdsReviewedCode,
    lastKodyApproval,
    riskAtSnapshot,
    sameCommit,
} from '@libs/code-review/domain/approval/restore-approval';
import { currentApprovalDecision } from '@libs/code-review/domain/approval/pr-decision-view';
import {
    IPullRequestManagerService,
    PULL_REQUEST_MANAGER_SERVICE_TOKEN,
} from '@libs/code-review/domain/contracts/PullRequestManagerService.contract';

import {
    AUTOMATION_SERVICE_TOKEN,
    IAutomationService,
} from '@libs/automation/domain/automation/contracts/automation.service';
import { AutomationStatus } from '@libs/automation/domain/automation/enum/automation-status';
import {
    partialReviewBlocksApproval,
    reviewExecutionAllowsApproval,
} from '@libs/code-review/domain/approval/review-approval-errors';
import { AutomationType } from '@libs/automation/domain/automation/enum/automation-type';
import type { EligibleApprovalRef } from '@libs/automation/domain/automationExecution/contracts/automation-execution.repository';
import {
    AUTOMATION_EXECUTION_SERVICE_TOKEN,
    IAutomationExecutionService,
} from '@libs/automation/domain/automationExecution/contracts/automation-execution.service';
import {
    ITeamAutomationService,
    TEAM_AUTOMATION_SERVICE_TOKEN,
} from '@libs/automation/domain/teamAutomation/contracts/team-automation.service';
import {
    CODE_BASE_CONFIG_SERVICE_TOKEN,
    ICodeBaseConfigService,
} from '@libs/code-review/domain/contracts/CodeBaseConfigService.contract';
import {
    IPullRequestMessagesService,
    PULL_REQUEST_MESSAGES_SERVICE_TOKEN,
} from '@libs/code-review/domain/pullRequestMessages/contracts/pullRequestMessages.service.contract';
import { IPullRequestMessages } from '@libs/code-review/domain/pullRequestMessages/interfaces/pullRequestMessages.interface';
import { IntegrationCategory } from '@libs/core/domain/enums/integration-category.enum';
import { ParametersKey } from '@libs/core/domain/enums/parameters-key.enum';
import { PlatformType } from '@libs/core/domain/enums/platform-type.enum';
import { PullRequestState } from '@libs/core/domain/enums/pullRequestState.enum';
import { STATUS } from '@libs/core/infrastructure/config/types/database/status.type';
import {
    CodeReviewConfig,
    FileChange,
} from '@libs/core/infrastructure/config/types/general/codeReview.type';
import {
    approvalPathsOf,
    approvalPolicyForPlatform,
    approvalPolicyFromConfig,
    approvalRiskFromShared,
    evaluateReviewedHeadApproval,
    UNCONFIRMED_APPROVAL_REASON,
    type ApprovalDecision,
} from '@libs/code-review/domain/approval/approval-decision';
import {
    CONDITIONAL_APPROVAL_ACCESS_SERVICE_TOKEN,
    IConditionalApprovalAccessService,
} from '@libs/code-review/domain/approval/conditional-approval-access.contract';
import {
    APPROVAL_REASON_WRITE_TIMEOUT_MS,
    formatApprovalReasonComment,
    isApprovalReasonComment,
} from '@libs/code-review/infrastructure/approval/approval-reason-comment';
import {
    PullRequest,
    PullRequestReviewState,
} from '@libs/platform/domain/platformIntegrations/types/codeManagement/pullRequests.type';
import { OrganizationAndTeamData } from '@libs/core/infrastructure/config/types/general/organizationAndTeamData';
import { ConfigLevel } from '@libs/core/infrastructure/config/types/general/pullRequestMessages.type';
import {
    Claim,
    DistributedLock,
    DistributedLockService,
} from '@libs/core/workflow/infrastructure/distributed-lock.service';
import { runWithBoundedTimeout } from '@libs/core/workflow/infrastructure/run-with-bounded-timeout';
import {
    IParametersService,
    PARAMETERS_SERVICE_TOKEN,
} from '@libs/organization/domain/parameters/contracts/parameters.service.contract';
import {
    ITeamService,
    TEAM_SERVICE_TOKEN,
} from '@libs/organization/domain/team/contracts/team.service.contract';
import { IntegrationStatusFilter } from '@libs/organization/domain/team/interfaces/team.interface';
import { AzureRepoCommentTypeString } from '@libs/platform/domain/azure/entities/azureRepoExtras.type';
import { CodeManagementService } from '@libs/platform/infrastructure/adapters/services/codeManagement.service';
import { summarizeProviderError } from '@libs/platform/domain/platformIntegrations/types/codeManagement/repositoryAccessDiagnosis.type';
import {
    IPullRequestsService,
    PULL_REQUESTS_SERVICE_TOKEN,
} from '@libs/platformData/domain/pullRequests/contracts/pullRequests.service.contracts';
import {
    IApprovalReasonDeliveryFailure,
    ApprovalReasonDeliveryGuard,
    IPullRequestWithDeliveredSuggestions,
    IPullRequestWithKodyChangeRequest,
} from '@libs/platformData/domain/pullRequests/interfaces/pullRequests.interface';

// The pool budget these two numbers spend against is 25, not 50 —
// api.module.ts passes `poolSize: 25` to SharedPostgresModule.forRoot,
// which overrides the factory's env-based default.
//
// Team level is the one that caused the 2026-08-06 incident: the two
// prep rajadas (parameters/findOne, teamAutomation/find) and the main
// teams.map body are pure DB work, one to two queries each, so ~40
// teams meant ~40 simultaneous connections — more than the pool holds.
// Capping at 10 makes those fan-outs map to at most 10 connections and
// leaves 15 for request traffic.
const TEAM_CONCURRENCY = 10;
// PR level is a different animal and must NOT be tuned like the team
// level. The per-PR path includes a database read for the latest review
// execution and several git-provider HTTP calls, including file reads
// when directory or sensitive-path policies apply. A task parked on an HTTP
// round trip holds no pool connection at all, so throttling here buys almost
// no pool safety and costs wall-clock directly.
//
// This limiter is created once per run, so the value is a GLOBAL cap
// across all teams — and because teamLimit wraps the whole per-team
// body including this loop, a low value here stalls the team slots too:
// at 3, ten team tasks would queue behind three PR slots and the
// effective parallelism of the entire cron collapses to 3. The cron
// runs every 6 minutes and is expected to finish in seconds, so that
// trade is wrong. 15 keeps the git-provider work wide while the DB
// slice of it stays around a fifth of that in practice.
const PR_CONCURRENCY = 15;
const FINAL_PROVIDER_TIMEOUT_MS = 15_000;
const APPROVAL_REASON_LOOKUP_TIMEOUT_MS = 10_000;
// The cron puts at most PR_CONCURRENCY writes ahead in the installation queue
// (45s), inside APPROVAL_REASON_WRITE_TIMEOUT_MS. No hold reason starts after
// the deadline, so the last ones land inside the 5-minute lock; the next run
// recomputes and posts the rest.
const APPROVAL_REASON_WRITE_DEADLINE_MS = 3 * 60 * 1000;
const APPROVAL_FILES_TIMEOUT_MS = 10_000;
const DIRECTORY_FILE_CACHE_TTL_MS = 10 * 60 * 1000;
// One bound for the whole withdrawal: a status read, a comment list and the
// dismissal itself, each a provider round trip.
const CHANGE_REQUEST_WITHDRAWAL_TIMEOUT_MS = 30_000;
// A host that refuses the dismissal (a token without the role, a branch rule
// restricting who dismisses reviews) refuses it again on the next pass, and
// keeps refusing for as long as the PR is open: each refusal waits four times
// longer than the last, up to a day.
const CHANGE_REQUEST_REFUSAL_BACKOFF_MS = 15 * 60 * 1000;
const CHANGE_REQUEST_REFUSAL_BACKOFF_MAX_MS = 24 * 60 * 60 * 1000;
// One PR is decided by one check at a time, the cron's or a webhook's: two
// would both post the decision note. The claim outlives any one check (its
// provider calls are bounded well under this) and expires by itself.
const PR_CHECK_HOLD_MS = 3 * 60 * 1000;
// A burst of events re-checks the PR once per event, in turn, so the last one
// reads the final state. The check running may have read the PR before this
// event, so the wait outlasts its claim: still taken after it, the PR is held
// by a check that started after this event and reads newer state.
const RECHECK_CLAIM_WAIT_MS = PR_CHECK_HOLD_MS + 5_000;
const RECHECK_CLAIM_RETRY_MS = 1_000;
const SHARED_RISK_STALE_REASON =
    'The risk assessment does not match the current PR or risk settings. Run a new review before automatic approval.';
// A reassessment is a model call on the org's key or Kodus credits. After a
// deploy that changes the risk configuration every eligible open PR wants one,
// so a run starts at most this many, spread across orgs, and none after the
// hold-reason deadline; the rest wait for the next run.
const MAX_RISK_REASSESSMENTS_PER_RUN = 30;
const MAX_RISK_REASSESSMENTS_PER_ORG = 5;
// Re-checks run one pass each, many at once across workers: together they run
// at most MAX_RISK_REASSESSMENTS_PER_ORG reassessments per organization at a
// time, apart from the cron's own. Each is one call for a PR whose text or
// settings changed, stored for the next check. A slot is held while its call
// runs and lapses by itself if the worker dies. A re-check waits a while for
// one: a review older than the cron's window has no other run to wait for.
const RECHECK_REASSESSMENT_HOLD_MS = 5 * 60 * 1000;
const RECHECK_REASSESSMENT_SLOT_WAIT_MS = 2 * 60 * 1000;
const RECHECK_REASSESSMENT_RETRY_MS = 5_000;
// A failure that may pass (rate limit, timeout, provider or credits) is retried
// with backoff; after the last attempt it stands until the text, the settings
// or the commit change.
const RISK_RETRY_BASE_MS = 2 * 60 * 1000;
const RISK_RETRY_MAX_MS = 60 * 60 * 1000;
const RISK_RETRY_MAX_ATTEMPTS = 6;
// #3101: a PR whose approval stands, or whose code changed, is not read again
// for the same commits until this long has passed. An approval still standing
// is read again sooner: some hosts remove it a few seconds after the push.
const RESTORE_RECHECK_APPROVED_MS = 12 * 60 * 1000;
const RESTORE_RECHECK_SETTLED_MS = 6 * 60 * 60 * 1000;

/** What the cron decides with; `deferred` waits for the next run, silently. */
type SharedRiskLookup = {
    risk?: RiskAssessmentResult;
    /** Assessed in this pass, after the PR was read. */
    reassessed?: boolean;
    deferred?: boolean;
};

/** The same input would fail the same way: retrying spends a call for nothing. */
const isSettledFailure = (risk: RiskAssessmentResult) =>
    risk.status !== 'unavailable' ||
    risk.failure?.code === 'diff_too_large' ||
    risk.failure?.category === 'CONTEXT_OVERFLOW';

/** A model failure that may pass on its own, as the review stores it. */
const isTransientModelFailure = (risk: RiskAssessmentResult) =>
    risk.status === 'unavailable' &&
    [
        'RATE_LIMIT',
        'TRANSIENT',
        'QUOTA_EXCEEDED',
        'GATEWAY_UNAVAILABLE',
    ].includes(risk.failure?.category ?? '');

/**
 * The review held this head on risk alone (the hold records it), and the
 * same commits, assessed again, now show none: the hold's only cause is gone
 * without another review.
 */
const riskHoldCleared = (
    reviewedDecision: { heldBy?: string } | undefined,
    current: RiskAssessmentResult | undefined,
) =>
    reviewedDecision?.heldBy === 'risk' &&
    current?.status === 'assessed' &&
    !current.riskIdentified;

/**
 * What one pass counts and caches: the cron's run over every PR, or the
 * re-check of one PR. Passes run concurrently in the worker, so none is kept
 * on the instance.
 */
interface ApprovalPass {
    /** Past it, holds wait for the next pass (approvals are always posted). */
    reasonWriteDeadline: number;
    riskReassessments: { total: number; byOrg: Map<string, number> };
    pullRequestMessages: Map<string, IPullRequestMessages | null>;
    /** A re-check's: its reassessments also count against the shared slots. */
    sharesOrgBudget: boolean;
}

const newPass = (
    reasonWriteDeadline = Number.POSITIVE_INFINITY,
    sharesOrgBudget = false,
): ApprovalPass => ({
    reasonWriteDeadline,
    riskReassessments: { total: 0, byOrg: new Map() },
    pullRequestMessages: new Map(),
    sharesOrgBudget,
});

/** A stored PR saved for this host; one saved before PRs recorded it counts. */
const storedFor = (pr: { provider?: string }, platformType: PlatformType) =>
    !pr?.provider || pr.provider === platformType;

/** A repository's entry in the team's code review settings. */
type RepositoryApprovalSettings = {
    id: string;
    name: string;
    directories?: unknown[];
};

/**
 * The same value with each model justification (`rationale`) reduced to
 * whether there is one: a reword compares equal, but a missing justification
 * that appears (or goes away) is a change the card shows.
 */
function withRationalePresence<T>(value: T): T {
    return JSON.parse(
        JSON.stringify(value ?? null, (key, v) =>
            key === 'rationale'
                ? v === NO_RATIONALE_FROM_MODEL
                    ? 'none'
                    : Boolean(v) || undefined
                : v,
        ),
    );
}

@Injectable()
export class PullRequestApprovalCheckService implements IApprovalRecheck {
    private readonly directoryFilesByReviewedHead = new Map<
        string,
        { files: Array<Pick<FileChange, 'filename'>>; fetchedAt: number }
    >();
    private readonly logger = createLogger(
        PullRequestApprovalCheckService.name,
    );
    private readonly passes = new AsyncLocalStorage<ApprovalPass>();
    /** The pass of a step called on its own, outside `runAll` and `recheck`. */
    private readonly idlePass = newPass();
    /** When each PR snapshot was last read for #3101, and until when it waits. */
    private readonly restoreChecks = new Map<string, number>();
    private readonly restoreUnreadable = new Map<string, number>();
    /** Runs a setting refused, and the paths whose settings refused them. */
    private readonly restoreSettled = new Map<
        string,
        { until: number; paths: string[] }
    >();
    /**
     * The proof that a snapshot holds the reviewed code, by reviewed run and
     * the four shas: the host removed the approval on push, and the interdiff
     * held. Neither changes until a sha does, so a PR waiting on a thread or
     * a label does not read the history and both diffs on every pass.
     */
    private readonly restoreProofs = new Map<
        string,
        {
            until: number;
            interdiff: NonNullable<
                Awaited<
                    ReturnType<IPullRequestManagerService['getRebaseInterdiff']>
                >
            >;
        }
    >();

    constructor(
        @Inject(TEAM_SERVICE_TOKEN)
        private readonly teamService: ITeamService,
        @Inject(PARAMETERS_SERVICE_TOKEN)
        private readonly parametersService: IParametersService,
        @Inject(PULL_REQUESTS_SERVICE_TOKEN)
        private readonly pullRequestService: IPullRequestsService,
        @Inject(CODE_BASE_CONFIG_SERVICE_TOKEN)
        private readonly codeBaseConfigService: ICodeBaseConfigService,
        private readonly codeManagementService: CodeManagementService,
        @Inject(AUTOMATION_EXECUTION_SERVICE_TOKEN)
        private readonly automationExecutionService: IAutomationExecutionService,
        @Inject(AUTOMATION_SERVICE_TOKEN)
        private readonly automationService: IAutomationService,
        @Inject(TEAM_AUTOMATION_SERVICE_TOKEN)
        private readonly teamAutomationService: ITeamAutomationService,
        @Inject(PULL_REQUEST_MESSAGES_SERVICE_TOKEN)
        private readonly pullRequestMessagesService: IPullRequestMessagesService,
        private readonly distributedLockService: DistributedLockService,
        @Inject(CONDITIONAL_APPROVAL_ACCESS_SERVICE_TOKEN)
        private readonly conditionalApprovalAccess: IConditionalApprovalAccessService,
        @Optional()
        @Inject(ORGANIZATION_PARAMETERS_SERVICE_TOKEN)
        private readonly organizationParameters?: IOrganizationParametersService,
        private readonly approvalPolicies?: ApprovalPoliciesService,
        private readonly ownChangeRequest?: OwnChangeRequestService,
        private readonly prRiskAssessment?: PrRiskAssessmentService,
        @Optional()
        @Inject(PULL_REQUEST_MANAGER_SERVICE_TOKEN)
        private readonly pullRequestManager?: IPullRequestManagerService,
    ) {}

    /** The identity an assessment of the live PR would have; none without a risk model. */
    private async liveRiskKeys(input: {
        organizationAndTeamData: OrganizationAndTeamData;
        pullRequest: PullRequest;
        config: CodeReviewConfig;
    }): Promise<{ configurationKey: string; descriptionKey: string } | null> {
        if (!this.organizationParameters) return null;
        const stored = await runWithBoundedTimeout(
            this.organizationParameters.findByKey(
                OrganizationParametersKey.BYOK_CONFIG,
                input.organizationAndTeamData,
            ),
            FINAL_PROVIDER_TIMEOUT_MS,
            'risk model configuration lookup',
        );
        const { slot, verdict } = resolveTaskSlot(
            isByokConfig(stored?.configValue) ? stored.configValue : undefined,
            LLM_TASK.riskAssessment,
        );
        if (verdict && !verdict.modelId) return null;
        return {
            configurationKey: prRiskConfigurationKey({
                criteria: input.config.riskCriteria,
                language: input.config.languageResultPrompt,
                modelSlot: slot,
            }),
            descriptionKey: prRiskDescriptionKey(input.pullRequest),
        };
    }

    private async sharedRiskIsCurrent(input: {
        organizationAndTeamData: OrganizationAndTeamData;
        repositoryId: string;
        prNumber: number;
        pullRequest: PullRequest;
        config: CodeReviewConfig;
        risk?: RiskAssessmentResult;
    }): Promise<boolean> {
        try {
            const keys = await this.liveRiskKeys(input);
            if (!keys) return false;
            return isCurrentRiskAssessment(input.risk, {
                organizationId: input.organizationAndTeamData.organizationId,
                repositoryId: input.repositoryId,
                prNumber: input.prNumber,
                headSha: input.pullRequest?.head?.sha ?? '',
                baseSha: input.pullRequest?.base?.sha ?? '',
                ...keys,
            });
        } catch (error) {
            this.logger.warn({
                message:
                    'Could not verify shared risk configuration for approval',
                context: PullRequestApprovalCheckService.name,
                error,
                metadata: {
                    organizationAndTeamData: input.organizationAndTeamData,
                    repositoryId: input.repositoryId,
                    prNumber: input.prNumber,
                },
            });
            return false;
        }
    }

    /**
     * The shared assessment the cron decides with. Editing a PR's title or
     * description, or the risk settings, starts no review, so an assessment of
     * the same commits that only those made stale is redone here and stored on
     * the execution, instead of asking for a review nobody runs (#2610). New
     * commits still wait for their own review. No `risk`: no usable assessment.
     */
    private async currentSharedRisk(input: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: { id: string; name: string };
        prNumber: number;
        pullRequest: PullRequest | null | undefined;
        config: CodeReviewConfig;
        execution: { uuid?: string; dataExecution?: any } | null | undefined;
    }): Promise<SharedRiskLookup> {
        const data = input.execution?.dataExecution;
        const stored = data?.riskAssessment as RiskAssessmentResult | undefined;
        const live = input.pullRequest;
        if (!live) return {};
        const identity = {
            organizationAndTeamData: input.organizationAndTeamData,
            repositoryId: input.repository.id,
            prNumber: input.prNumber,
            pullRequest: live,
            config: input.config,
        };
        if (await this.sharedRiskIsCurrent({ ...identity, risk: stored }))
            return { risk: stored };
        const snapshot =
            stored && stored.status !== 'disabled'
                ? stored.snapshot
                : undefined;
        if (
            !this.prRiskAssessment ||
            !input.execution?.uuid ||
            !snapshot ||
            !live.head?.sha ||
            snapshot.headSha !== live.head.sha ||
            snapshot.baseSha !== live.base?.sha
        )
            return {};
        try {
            const keys = await this.liveRiskKeys(identity);
            if (!keys) return {};
            const sameInput =
                snapshot.descriptionKey === keys.descriptionKey &&
                snapshot.configurationKey === keys.configurationKey;
            const retry = data.riskRetry as
                | {
                      descriptionKey: string;
                      configurationKey: string;
                      attempts: number;
                      retryAfter?: number;
                  }
                | undefined;
            const retryOfThisInput =
                retry?.descriptionKey === keys.descriptionKey &&
                retry?.configurationKey === keys.configurationKey
                    ? retry
                    : undefined;
            if (sameInput) {
                if (stored?.status !== 'unavailable') return {};
                // Same text and settings: an unavailable result stands and
                // says why, until a failure that may pass is due a retry. One
                // the review stored has no attempts yet, so it is due now.
                const due = retryOfThisInput
                    ? retryOfThisInput.retryAfter !== undefined &&
                      Date.now() >= retryOfThisInput.retryAfter
                    : isTransientModelFailure(stored);
                if (!due) return { risk: stored };
            }
            const orgId = input.organizationAndTeamData.organizationId;
            const orgCount = this.pass.riskReassessments.byOrg.get(orgId) ?? 0;
            if (
                this.pass.riskReassessments.total >=
                    MAX_RISK_REASSESSMENTS_PER_RUN ||
                orgCount >= MAX_RISK_REASSESSMENTS_PER_ORG ||
                Date.now() >= this.pass.reasonWriteDeadline
            )
                return { deferred: true };
            let slot: Claim | null = null;
            if (this.pass.sharesOrgBudget) {
                slot = await this.takeRecheckReassessmentSlot(
                    orgId,
                    input.prNumber,
                );
                if (!slot) return { deferred: true };
            }
            this.pass.riskReassessments.total += 1;
            this.pass.riskReassessments.byOrg.set(orgId, orgCount + 1);
            let assessed: Awaited<
                ReturnType<PrRiskAssessmentService['assess']>
            >;
            try {
                assessed = await this.prRiskAssessment.assess({
                    organizationAndTeamData: input.organizationAndTeamData,
                    repository: input.repository,
                    pullRequest: {
                        number: input.prNumber,
                        title: live.title,
                        body: live.body,
                        head: { sha: live.head.sha },
                        base: { sha: live.base?.sha },
                        changedFilesCount: (
                            live as { changedFilesCount?: number }
                        ).changedFilesCount,
                    },
                    codeReviewConfig: input.config,
                    origin: 'approval-cron',
                });
            } finally {
                await slot?.release().catch(() => undefined);
            }
            const { assessment } = assessed;
            if (assessment.status === 'disabled') return {};
            // Keyed to this text and these settings even when it failed, so the
            // next pass reuses it instead of assessing again.
            const result: RiskAssessmentResult =
                assessment.status === 'unavailable' && !assessment.snapshot
                    ? { ...assessment, snapshot: { ...snapshot, ...keys } }
                    : assessment;
            const attempts = (retryOfThisInput?.attempts ?? 0) + 1;
            const riskRetry = isSettledFailure(result)
                ? undefined
                : {
                      ...keys,
                      attempts,
                      ...(attempts < RISK_RETRY_MAX_ATTEMPTS
                          ? {
                                retryAfter:
                                    Date.now() +
                                    Math.min(
                                        RISK_RETRY_BASE_MS *
                                            2 ** (attempts - 1),
                                        RISK_RETRY_MAX_MS,
                                    ),
                            }
                          : {}),
                  };
            const approvalRisk = approvalRiskFromShared(result, live.head.sha);
            await this.automationExecutionService.update(
                { uuid: input.execution.uuid },
                {
                    dataExecution: {
                        ...data,
                        riskAssessment: result,
                        approvalRisk,
                        riskRetry,
                    },
                },
            );
            // Later writes on this pass start from the same data.
            data.riskAssessment = result;
            data.approvalRisk = approvalRisk;
            data.riskRetry = riskRetry;
            this.logger.log({
                message: `Reassessed risk for PR#${input.prNumber} after its text or risk settings changed: ${result.status === 'assessed' ? (result.riskIdentified ? 'risk' : 'no risk') : 'unavailable'}`,
                context: PullRequestApprovalCheckService.name,
                metadata: {
                    organizationAndTeamData: input.organizationAndTeamData,
                    repositoryId: input.repository.id,
                    prNumber: input.prNumber,
                    headSha: live.head.sha,
                },
            });
            return result.status === 'assessed' &&
                !(await this.sharedRiskIsCurrent({ ...identity, risk: result }))
                ? { reassessed: true }
                : { risk: result, reassessed: true };
        } catch (error) {
            this.logger.warn({
                message: 'Could not reassess risk after the PR text changed',
                context: PullRequestApprovalCheckService.name,
                error,
                metadata: {
                    organizationAndTeamData: input.organizationAndTeamData,
                    repositoryId: input.repository.id,
                    prNumber: input.prNumber,
                },
            });
            return {};
        }
    }

    /**
     * One of the organization's slots for a re-check's reassessment, waiting
     * for one another re-check hands back until the pass's deadline or the
     * slot wait ends. Null when none frees, or the slots cannot be read.
     */
    private async takeRecheckReassessmentSlot(
        organizationId: string,
        prNumber: number,
    ): Promise<Claim | null> {
        const until = Math.min(
            this.pass.reasonWriteDeadline,
            Date.now() + RECHECK_REASSESSMENT_SLOT_WAIT_MS,
        );
        try {
            for (;;) {
                for (
                    let slot = 0;
                    slot < MAX_RISK_REASSESSMENTS_PER_ORG;
                    slot++
                ) {
                    const claim = await this.distributedLockService.claim(
                        `APPROVAL_RISK_REASSESSMENT:${organizationId}:${slot}`,
                        RECHECK_REASSESSMENT_HOLD_MS,
                    );
                    if (claim) return claim;
                }
                if (Date.now() + RECHECK_REASSESSMENT_RETRY_MS >= until) break;
                await sleep(RECHECK_REASSESSMENT_RETRY_MS);
            }
            this.logger.warn({
                message: `Risk reassessment for PR#${prNumber} not started: every slot of the organization stayed taken by other re-checks`,
                context: PullRequestApprovalCheckService.name,
                metadata: { organizationId, prNumber },
            });
        } catch (error) {
            this.logger.warn({
                message: `Could not take a risk reassessment slot for PR#${prNumber}`,
                context: PullRequestApprovalCheckService.name,
                error,
                metadata: { organizationId, prNumber },
            });
        }
        return null;
    }

    /** One pass over every eligible open PR of every team (the API cron). */
    async runAll() {
        return this.passes.run(
            newPass(Date.now() + APPROVAL_REASON_WRITE_DEADLINE_MS),
            () => this.runPass(),
        );
    }

    private get pass(): ApprovalPass {
        return this.passes.getStore() ?? this.idlePass;
    }

    private async runPass() {
        const lockKey = 'CRON:CHECK_IF_PR_SHOULD_BE_APPROVED';

        let lock: DistributedLock;
        try {
            lock = await this.distributedLockService.acquire(lockKey, {
                ttl: 1000 * 60 * 5, // 5 minutes TTL to prevent stale locks
            });

            if (!lock) {
                this.logger.log({
                    message: 'Cron execution skipped - Lock already acquired',
                    context: PullRequestApprovalCheckService.name,
                    metadata: { lockKey },
                });
                return;
            }
        } catch (error) {
            this.logger.error({
                message: 'Error acquiring distributed lock for cron execution',
                context: PullRequestApprovalCheckService.name,
                metadata: { lockKey },
                error,
            });
            return;
        }

        try {
            this.logger.log({
                message: 'Check if PR can be approved cron started',
                context: PullRequestApprovalCheckService.name,
                metadata: {
                    timestamp: new Date().toISOString(),
                },
            });

            const teams = await this.teamService.findTeamsWithIntegrations({
                integrationCategories: [IntegrationCategory.CODE_MANAGEMENT],
                integrationStatus: IntegrationStatusFilter.CONFIGURED,
                status: STATUS.ACTIVE,
            });

            if (!teams || teams.length === 0) {
                this.logger.log({
                    message: 'No teams found',
                    context: PullRequestApprovalCheckService.name,
                    metadata: {
                        timestamp: new Date().toISOString(),
                    },
                });

                return;
            }

            // Fetch automation ONCE (same for all teams)
            const codeReviewAutomation = await this.automationService.find({
                automationType: AutomationType.AUTOMATION_CODE_REVIEW,
            });

            if (!codeReviewAutomation?.[0]) {
                this.logger.error({
                    message: 'Code review automation not found',
                    context: PullRequestApprovalCheckService.name,
                });
                return;
            }

            const automationUuid = codeReviewAutomation[0].uuid;

            // Calculate once outside loop
            const sevenDaysAgo = new Date();
            sevenDaysAgo.setDate(sevenDaysAgo.getDate() - 7);
            const now = new Date();

            // Both limiters are global for the run. teamLimit is the one
            // that bounds real connection usage — the team fan-outs are
            // pure DB. prLimit sits over mostly-HTTP work, so it is set
            // wide on purpose; see the constants above for why the two
            // are not tuned the same way.
            const teamLimit = pLimit(TEAM_CONCURRENCY);
            const prLimit = pLimit(PR_CONCURRENCY);

            // Fetch all parameters in parallel (non-blocking)
            const parametersPromises = teams.map((team) =>
                teamLimit(() =>
                    this.parametersService
                        .findOne({
                            configKey: ParametersKey.CODE_REVIEW_CONFIG,
                            team: { uuid: team.uuid },
                            active: true,
                        })
                        .catch((error) => {
                            this.logger.error({
                                message: 'Error fetching parameter for team',
                                context: PullRequestApprovalCheckService.name,
                                metadata: { teamId: team.uuid },
                                error,
                            });
                            return null;
                        }),
                ),
            );

            const allParameters = await Promise.all(parametersPromises);

            // Create lookup map for O(1) access (guaranteed by the returned teamId)
            const parametersByTeam = new Map(
                allParameters
                    .filter((param) => param?.team?.uuid)
                    .map((param) => [param.team.uuid, param]),
            );

            // Fetch all teamAutomations in parallel
            const teamAutomationsPromises = teams.map((team) =>
                teamLimit(() =>
                    this.teamAutomationService
                        .find({
                            team: { uuid: team.uuid },
                            automation: { uuid: automationUuid },
                        })
                        .catch((error) => {
                            this.logger.error({
                                message: 'Error fetching team automation',
                                context: PullRequestApprovalCheckService.name,
                                metadata: { teamId: team.uuid },
                                error,
                            });
                            return [];
                        }),
                ),
            );

            const allTeamAutomations = await Promise.all(
                teamAutomationsPromises,
            );

            // Create lookup map using teamId from first automation
            const teamAutomationsByTeam = new Map(
                allTeamAutomations
                    .filter((automations) => automations?.length > 0)
                    .map((automations) => [
                        automations[0].team?.uuid,
                        automations[0],
                    ]),
            );

            // Process teams in parallel (bounded by teamLimit)
            await Promise.allSettled(
                teams.map((team) =>
                    teamLimit(async () => {
                        if (cronRunGate.stopping) return;
                        const organizationId = team.organization?.uuid;
                        const teamId = team.uuid;

                        const workspace: OrganizationAndTeamData = {
                            organizationId,
                            teamId,
                        };

                        const codeReviewParameter =
                            parametersByTeam.get(teamId);

                        if (!codeReviewParameter?.configValue) {
                            return;
                        }

                        const codeReviewConfig =
                            codeReviewParameter?.configValue;

                        if (
                            !codeReviewParameter ||
                            !codeReviewConfig ||
                            !Array.isArray(codeReviewConfig.repositories) ||
                            codeReviewConfig.repositories?.length < 1
                        ) {
                            return;
                        }

                        const teamAutomation =
                            teamAutomationsByTeam.get(teamId);

                        if (!teamAutomation) {
                            return;
                        }

                        const eligiblePullRequestRefs =
                            await this.automationExecutionService.findEligiblePullRequestRefsForApprovalByPeriodAndTeamAutomationId(
                                sevenDaysAgo,
                                now,
                                teamAutomation.uuid,
                            );

                        const eligiblePullRequestKeys = new Set(
                            eligiblePullRequestRefs.map(
                                (ref) =>
                                    `${ref.repositoryId}:${ref.pullRequestNumber}`,
                            ),
                        );

                        const automationExecutionsPRs = [
                            ...new Set(
                                eligiblePullRequestRefs
                                    .map((ref) => ref.pullRequestNumber)
                                    .filter((prNumber): prNumber is number =>
                                        Number.isInteger(prNumber),
                                    ),
                            ),
                        ];

                        if (!automationExecutionsPRs?.length) {
                            return;
                        }

                        const openPullRequestsWithSuggestions =
                            await this.pullRequestService.findPullRequestsWithDeliveredSuggestions(
                                organizationId,
                                automationExecutionsPRs,
                                PullRequestState.OPENED,
                                // Every ref names its repository: the refs read
                                // drops those without one.
                                eligiblePullRequestRefs.map((ref) => ({
                                    repositoryId: ref.repositoryId,
                                    number: ref.pullRequestNumber,
                                })),
                            );
                        // Conditional policies can finish with no suggestions,
                        // including a sensitive-path hold. Only executions
                        // with a saved decision enter the later no-comment
                        // guard; that guard still rejects unclean reviews.
                        // A PR Kody approved is read too, with or without
                        // findings: the host may have taken that approval
                        // away when the branch moved (#3101).
                        const refKey = (ref: {
                            repositoryId?: string;
                            pullRequestNumber?: number;
                        }) => `${ref.repositoryId}:${ref.pullRequestNumber}`;
                        const prKey = (pr: {
                            repository?: { id?: string };
                            number?: number;
                        }) => `${pr?.repository?.id}:${pr?.number}`;
                        const mayAllowNoCommentKeys = new Set(
                            eligiblePullRequestRefs
                                .filter((ref) => ref.mayAllowNoComments)
                                .map(refKey),
                        );
                        const kodyApprovedKeys = new Set(
                            eligiblePullRequestRefs
                                .filter((ref) => ref.kodyApproved)
                                .map(refKey),
                        );
                        const noSuggestionRefs = eligiblePullRequestRefs.filter(
                            (ref) =>
                                ref.mayAllowNoComments ||
                                this.mayRestoreApproval(ref),
                        );
                        const noSuggestionPrsRead = noSuggestionRefs.length
                            ? ((await this.pullRequestService.findPullRequestsWithoutDeliveredSuggestionsForApproval(
                                  organizationId,
                                  noSuggestionRefs,
                                  PullRequestState.OPENED,
                              )) ?? [])
                            : [];
                        const noSuggestionPrs = noSuggestionPrsRead.filter(
                            (pr) => mayAllowNoCommentKeys.has(prKey(pr)),
                        );
                        const openPullRequests = [
                            ...(openPullRequestsWithSuggestions ?? []),
                            ...noSuggestionPrs,
                        ];
                        const restoreCandidates = [
                            ...new Map(
                                [
                                    ...(openPullRequestsWithSuggestions ?? []),
                                    ...noSuggestionPrsRead,
                                ]
                                    .filter((pr) =>
                                        kodyApprovedKeys.has(prKey(pr)),
                                    )
                                    .map((pr) => [prKey(pr), pr]),
                            ).values(),
                        ];

                        this.logger.log({
                            message: 'Open pull requests found',
                            context: PullRequestApprovalCheckService.name,
                            metadata: {
                                openPullRequests: openPullRequests?.length,
                                organizationAndTeamData: {
                                    organizationId,
                                    teamId,
                                },
                            },
                        });

                        if (
                            !openPullRequests?.length &&
                            !restoreCandidates.length
                        ) {
                            return;
                        }

                        const eligibleOpenPullRequests = (
                            openPullRequests ?? []
                        ).filter((pr) =>
                            eligiblePullRequestKeys.has(
                                `${pr?.repository?.id}:${pr?.number}`,
                            ),
                        );

                        if (
                            !eligibleOpenPullRequests.length &&
                            !restoreCandidates.length
                        ) {
                            return;
                        }

                        // The resolved config depends only on the repository;
                        // share one resolution across its PRs in this run.
                        const configByRepository = new Map<
                            string,
                            ReturnType<
                                typeof this.codeBaseConfigService.getConfig
                            >
                        >();
                        // A workspace can hold several Git connections; each
                        // repository is read through the one listing it.
                        const connectionByRepository = new Map<
                            string,
                            Promise<OrganizationAndTeamData>
                        >();

                        const connectionFor = (repository: {
                            id: string;
                            name?: string;
                        }) => {
                            if (!connectionByRepository.has(repository.id)) {
                                connectionByRepository.set(
                                    repository.id,
                                    this.scopeToRepositoryConnection(
                                        workspace,
                                        repository,
                                    ),
                                );
                            }
                            return connectionByRepository.get(repository.id);
                        };

                        const repositoryConfigById = new Map<
                            string,
                            (typeof codeReviewConfig.repositories)[number]
                        >();
                        for (const repo of codeReviewConfig.repositories) {
                            if (repo?.id)
                                repositoryConfigById.set(repo.id, repo);
                        }

                        // #3101 first: a PR given its approval back here needs
                        // nothing from the checks below this pass.
                        const restored = new Set<string>();
                        await Promise.allSettled(
                            restoreCandidates.map((pr) =>
                                prLimit(async () => {
                                    if (cronRunGate.stopping) return;
                                    const repositoryConfig =
                                        repositoryConfigById.get(
                                            pr?.repository?.id,
                                        );
                                    if (!repositoryConfig) return;
                                    const organizationAndTeamData =
                                        await connectionFor(pr.repository);
                                    const done = await this.whileHoldingForPass(
                                        {
                                            organizationId,
                                            repositoryId: pr.repository.id,
                                            prNumber: pr.number,
                                        },
                                        () =>
                                            this.restoreApprovalRemovedOnPush({
                                                organizationAndTeamData,
                                                pr,
                                                teamAutomationId:
                                                    teamAutomation.uuid,
                                                configFor: this.configForPaths(
                                                    organizationAndTeamData,
                                                    repositoryConfig,
                                                ),
                                            }),
                                    );
                                    if (done) restored.add(prKey(pr));
                                }),
                            ),
                        );

                        // Process PRs in parallel (bounded by prLimit)
                        await Promise.allSettled(
                            eligibleOpenPullRequests.map((pr) =>
                                prLimit(async () => {
                                    if (cronRunGate.stopping) return;
                                    if (restored.has(prKey(pr))) return;
                                    const repository = pr?.repository;

                                    const codeReviewConfigFromRepo =
                                        repositoryConfigById.get(
                                            repository?.id,
                                        );

                                    if (!codeReviewConfigFromRepo) {
                                        return;
                                    }

                                    await this.whileHoldingForPass(
                                        {
                                            organizationId,
                                            repositoryId: repository.id,
                                            prNumber: pr.number,
                                        },
                                        () =>
                                            this.checkPullRequest({
                                                workspace,
                                                pr,
                                                codeReviewConfigFromRepo,
                                                teamAutomationId:
                                                    teamAutomation.uuid,
                                                connectionByRepository,
                                                configByRepository,
                                            }),
                                    );
                                }),
                            ),
                        );
                    }),
                ),
            );

            // An approval clears Kody's change request by itself, so this
            // runs after them. Every PR that carries the request is judged
            // here on its own terms: it must stop blocking the merge once
            // the findings behind it are resolved, approved by Kody or not.
            // Skipped whole, never cut short: it reads a missing organization
            // as one with no change request. The next run does it.
            if (this.ownChangeRequest && !cronRunGate.stopping) {
                await this.withdrawResolvedChangeRequests(
                    teams,
                    parametersByTeam,
                    teamAutomationsByTeam,
                    teamLimit,
                    prLimit,
                );
            }
        } catch (error) {
            this.logger.error({
                message: 'Error checking if PR can be approved generator cron',
                context: PullRequestApprovalCheckService.name,
                error,
                metadata: {
                    timestamp: new Date().toISOString(),
                },
            });
        } finally {
            try {
                await lock.release();
            } catch (error) {
                this.logger.error({
                    message:
                        'Error releasing distributed lock after cron execution',
                    context: PullRequestApprovalCheckService.name,
                    metadata: { lockKey },
                    error,
                });
            }
        }
    }

    /**
     * Re-checks one PR when an event says something its approval depends on
     * changed: a resolved thread, a label. The same decision as the cron's,
     * whenever the PR's last review ran. Never throws: the cron is the
     * fallback for a re-check that could not run.
     */
    async recheck(
        request: ApprovalRecheckRequest,
    ): Promise<ApprovalRecheckOutcome> {
        const startedAt = Date.now();
        const { organizationAndTeamData, repository, prNumber, trigger } =
            request;
        const metadata = {
            organizationId: organizationAndTeamData.organizationId,
            teamId: organizationAndTeamData.teamId,
            platformType: request.platformType,
            repositoryId: repository.id,
            prNumber,
            trigger: trigger.kind,
            ...(trigger.kind === 'thread_resolved' && trigger.commentId
                ? { commentId: trigger.commentId }
                : {}),
            correlationId: request.correlationId,
        };
        let result: ApprovalRecheckOutcome;
        try {
            // The deadline is set once the PR is held (recheckPullRequest).
            result = await this.passes.run(
                newPass(Number.POSITIVE_INFINITY, true),
                () => this.recheckPullRequest(request),
            );
        } catch (error) {
            this.logger.error({
                message: `Approval re-check on PR#${prNumber} failed`,
                context: PullRequestApprovalCheckService.name,
                error,
                metadata: { ...metadata, durationMs: Date.now() - startedAt },
            });
            return { outcome: 'skipped', reason: 'failed' };
        }
        const said =
            result.outcome === 'skipped'
                ? `skipped (${result.reason})`
                : result.outcome;
        this.logger.log({
            message: `Approval re-check on PR#${prNumber}: ${said}`,
            context: PullRequestApprovalCheckService.name,
            metadata: {
                ...metadata,
                outcome: result.outcome,
                ...(result.outcome === 'skipped'
                    ? { reason: result.reason }
                    : {}),
                durationMs: Date.now() - startedAt,
            },
        });
        return result;
    }

    private async recheckPullRequest(
        request: ApprovalRecheckRequest,
    ): Promise<ApprovalRecheckOutcome> {
        const skipped = (reason: ApprovalRecheckSkip) =>
            ({ outcome: 'skipped', reason }) as const;
        const {
            organizationAndTeamData: workspace,
            repository,
            prNumber,
            trigger,
        } = request;
        const { organizationId } = workspace;

        const parameter = await this.parametersService.findOne({
            configKey: ParametersKey.CODE_REVIEW_CONFIG,
            team: { uuid: workspace.teamId },
            active: true,
        });
        const repositories = parameter?.configValue?.repositories;
        if (!Array.isArray(repositories)) {
            return skipped('no-code-review-settings');
        }
        const codeReviewConfigFromRepo = repositories.find(
            (candidate) => candidate?.id === repository.id,
        ) as RepositoryApprovalSettings | undefined;
        if (!codeReviewConfigFromRepo) {
            return skipped('repository-not-configured');
        }
        const teamAutomationId =
            request.teamAutomationId ??
            (await this.codeReviewTeamAutomationId(workspace.teamId));
        if (!teamAutomationId) {
            return skipped('no-team-automation');
        }

        const claim = await this.claimPullRequest(
            { organizationId, repositoryId: repository.id, prNumber },
            RECHECK_CLAIM_WAIT_MS,
        );
        if (!claim) {
            return skipped('busy');
        }
        // Counted from here: the wait for the claim is not this check's time.
        this.pass.reasonWriteDeadline =
            Date.now() + APPROVAL_REASON_WRITE_DEADLINE_MS;
        try {
            const ref =
                await this.automationExecutionService.findEligiblePullRequestRefForApproval(
                    teamAutomationId,
                    repository.id,
                    prNumber,
                );
            if (!ref) {
                return skipped('no-eligible-review');
            }
            const open = await this.openPullRequestForApproval(
                organizationId,
                ref,
                request.platformType,
            );
            if (!open) {
                return skipped('pull-request-not-open');
            }
            const { pr, forRestoreOnly } = open;
            // Only Kody's findings hold approval: another thread changes
            // nothing.
            if (
                trigger.kind === 'thread_resolved' &&
                trigger.commentId !== undefined &&
                !pr.suggestions?.some(
                    (suggestion) =>
                        String(suggestion?.comment?.id) ===
                        String(trigger.commentId),
                )
            ) {
                return skipped('not-a-kody-thread');
            }

            // As the cron does: an approval the host removed on a push comes
            // back first, and a PR read only for that needs nothing more.
            const connection = await this.scopeToRepositoryConnection(
                workspace,
                pr.repository,
            );
            const approved =
                (this.mayRestoreApproval(ref) &&
                    (await this.restoreApprovalRemovedOnPush({
                        organizationAndTeamData: connection,
                        pr,
                        teamAutomationId,
                        afterEvent: true,
                        configFor: this.configForPaths(
                            connection,
                            codeReviewConfigFromRepo,
                        ),
                    }))) ||
                (!forRestoreOnly &&
                    (await this.checkPullRequest({
                        workspace,
                        pr,
                        codeReviewConfigFromRepo,
                        teamAutomationId,
                        connectionByRepository: new Map([
                            [pr.repository.id, Promise.resolve(connection)],
                        ]),
                        configByRepository: new Map(),
                    })));
            await this.withdrawChangeRequestOf(
                workspace,
                pr,
                teamAutomationId,
                request.platformType,
            );
            return { outcome: approved ? 'approved' : 'not-approved' };
        } finally {
            await claim.release().catch(() => undefined);
        }
    }

    /**
     * One step of the cron's pass on a PR, holding the PR meanwhile: a PR a
     * re-check is deciding is left to it, and one whose claim can't be read
     * is done unclaimed, as before claims existed.
     */
    private async whileHoldingForPass<T>(
        target: {
            organizationId: string;
            repositoryId: string;
            prNumber: number;
        },
        step: () => Promise<T>,
    ): Promise<T | undefined> {
        let claim: Claim | null = null;
        try {
            claim = await this.claimPullRequest(target, 0);
            if (!claim) {
                this.logger.log({
                    message: `PR#${target.prNumber} left out of this approval pass: a re-check is deciding it`,
                    context: PullRequestApprovalCheckService.name,
                    metadata: target,
                });
                return undefined;
            }
        } catch (error) {
            this.logger.warn({
                message: `Could not claim PR#${target.prNumber} for its approval check; checking it unclaimed`,
                context: PullRequestApprovalCheckService.name,
                error,
                metadata: target,
            });
        }
        try {
            return await step();
        } finally {
            await claim?.release().catch(() => undefined);
        }
    }

    /**
     * Takes the PR for one check, waiting up to `waitMs` for a check another
     * process is running on it. Null when it stays taken.
     *
     * @throws when the lock table cannot be read
     */
    private async claimPullRequest(
        target: {
            organizationId: string;
            repositoryId: string;
            prNumber: number;
        },
        waitMs: number,
    ): Promise<Claim | null> {
        const key = `APPROVAL_CHECK:${target.organizationId}:${target.repositoryId}:${target.prNumber}`;
        const deadline = Date.now() + waitMs;
        for (;;) {
            const claim = await this.distributedLockService.claim(
                key,
                PR_CHECK_HOLD_MS,
            );
            if (claim || Date.now() >= deadline) {
                return claim;
            }
            await sleep(RECHECK_CLAIM_RETRY_MS);
        }
    }

    /**
     * The open PR as the cron reads it: with its delivered findings, or none.
     * A PR is stored once per repository id and number in an organization, so
     * one another host saved under the same pair is not this event's PR.
     */
    private async openPullRequestForApproval(
        organizationId: string,
        ref: EligibleApprovalRef,
        platformType: PlatformType,
    ): Promise<{
        pr: IPullRequestWithDeliveredSuggestions;
        /** Read for an approval to give back, not for the regular check. */
        forRestoreOnly: boolean;
    } | null> {
        const same = (pr: IPullRequestWithDeliveredSuggestions) =>
            pr?.repository?.id === ref.repositoryId &&
            pr?.number === ref.pullRequestNumber &&
            storedFor(pr, platformType);
        const withFindings =
            await this.pullRequestService.findPullRequestsWithDeliveredSuggestions(
                organizationId,
                [ref.pullRequestNumber],
                PullRequestState.OPENED,
                [
                    {
                        repositoryId: ref.repositoryId,
                        number: ref.pullRequestNumber,
                    },
                ],
            );
        const found = (withFindings ?? []).find(same);
        if (found) return { pr: found, forRestoreOnly: false };
        // A clean review is read only when it saved a decision, or for an
        // approval to give back (the cron's no-comment candidates).
        if (!ref.mayAllowNoComments && !this.mayRestoreApproval(ref)) {
            return null;
        }
        const withoutFindings =
            await this.pullRequestService.findPullRequestsWithoutDeliveredSuggestionsForApproval(
                organizationId,
                [
                    {
                        repositoryId: ref.repositoryId,
                        pullRequestNumber: ref.pullRequestNumber,
                    },
                ],
                PullRequestState.OPENED,
            );
        const clean = (withoutFindings ?? []).find(same);
        return clean
            ? { pr: clean, forRestoreOnly: !ref.mayAllowNoComments }
            : null;
    }

    /** Kody approved it, so the host may have removed that on a push. */
    private mayRestoreApproval(ref: EligibleApprovalRef): boolean {
        return ref.kodyApproved && !!this.pullRequestManager;
    }

    /** The settings for changed paths, where a directory has its own. */
    private configForPaths(
        organizationAndTeamData: OrganizationAndTeamData,
        repository: RepositoryApprovalSettings,
    ): (paths: string[]) => Promise<CodeReviewConfig> {
        return (paths) =>
            this.codeBaseConfigService.getConfig(
                organizationAndTeamData,
                { id: repository.id, name: repository.name },
                repository.directories?.length
                    ? paths.map((filename) => ({ filename }))
                    : [],
            );
    }

    private async codeReviewTeamAutomationId(
        teamId: string,
    ): Promise<string | undefined> {
        const [automation] =
            (await this.automationService.find({
                automationType: AutomationType.AUTOMATION_CODE_REVIEW,
            })) ?? [];
        if (!automation?.uuid) return undefined;
        const [teamAutomation] =
            (await this.teamAutomationService.find({
                team: { uuid: teamId },
                automation: { uuid: automation.uuid },
            })) ?? [];
        return teamAutomation?.uuid;
    }

    /** As the cron's sweep does for every PR that carries the request. */
    private async withdrawChangeRequestOf(
        workspace: OrganizationAndTeamData,
        pr: IPullRequestWithDeliveredSuggestions,
        teamAutomationId: string,
        platformType: PlatformType,
    ): Promise<void> {
        if (!this.ownChangeRequest) return;
        try {
            const [marked] =
                (await this.pullRequestService.findOpenPullRequestsWithKodyChangeRequest(
                    workspace.organizationId,
                    { repositoryId: pr.repository.id, number: pr.number },
                )) ?? [];
            if (!marked || !storedFor(marked, platformType)) return;
            await this.withdrawResolvedChangeRequest(
                `${workspace.organizationId}:${pr.repository.id}:${pr.number}`,
                workspace,
                marked,
                [teamAutomationId],
            );
        } catch (error) {
            this.logger.warn({
                message: `Could not look up Kody's change request on PR#${pr.number} after its approval re-check`,
                context: PullRequestApprovalCheckService.name,
                error,
                metadata: {
                    organizationId: workspace.organizationId,
                    repositoryId: pr.repository.id,
                    prNumber: pr.number,
                },
            });
        }
    }

    /**
     * Decides one PR: the settings that apply to it (by changed file where
     * its repository has directory settings), then the approval. True when
     * Kody approved it.
     */
    private async checkPullRequest(input: {
        workspace: OrganizationAndTeamData;
        pr: IPullRequestWithDeliveredSuggestions;
        codeReviewConfigFromRepo: RepositoryApprovalSettings;
        teamAutomationId: string;
        /** Shared by the PRs of one pass: one read per repository. */
        connectionByRepository: Map<string, Promise<OrganizationAndTeamData>>;
        configByRepository: Map<
            string,
            ReturnType<ICodeBaseConfigService['getConfig']>
        >;
    }): Promise<boolean> {
        const {
            workspace,
            pr,
            codeReviewConfigFromRepo,
            teamAutomationId,
            connectionByRepository,
            configByRepository,
        } = input;
        const { organizationId } = workspace;
        const repository = pr.repository;

        if (!connectionByRepository.has(repository.id)) {
            connectionByRepository.set(
                repository.id,
                this.scopeToRepositoryConnection(workspace, repository),
            );
        }
        const organizationAndTeamData = await connectionByRepository.get(
            repository.id,
        );

        let resolvedConfig: CodeReviewConfig | undefined;
        let currentPullRequest: PullRequest | null | undefined;
        let directoryChangedPaths: string[] | undefined;
        if (codeReviewConfigFromRepo.directories?.length) {
            const execution =
                await this.automationExecutionService.findLatestExecutionByFilters(
                    {
                        status: [
                            AutomationStatus.SUCCESS,
                            AutomationStatus.PARTIAL_ERROR,
                        ],
                        teamAutomation: {
                            uuid: teamAutomationId,
                        },
                        pullRequestNumber: pr.number,
                        repositoryId: repository.id,
                    },
                );
            const reviewedHead = this.getLastAnalyzedCommitSha(
                execution?.dataExecution?.lastAnalyzedCommit,
            );
            if (reviewedHead) {
                const reportMissingHead = async () =>
                    this.postConditionalApprovalReason(
                        {
                            organizationAndTeamData,
                            teamAutomationId: teamAutomationId,
                            repository: {
                                id: repository.id,
                                name: repository.name,
                            },
                            prNumber: pr.number,
                        },
                        pr.provider as PlatformType,
                        {
                            kind: 'hold',
                            reason: 'The source commit could not be verified from the Git provider. Automatic approval will be retried.',
                        },
                    );
                try {
                    currentPullRequest =
                        await this.codeManagementService.getPullRequest(
                            {
                                organizationAndTeamData,
                                repository: {
                                    id: repository.id,
                                    name: repository.name,
                                },
                                prNumber: pr.number,
                                includeLabels: true,
                            },
                            pr.provider as PlatformType,
                        );
                } catch (error) {
                    this.logger.warn({
                        message:
                            'Could not load PR for directory approval policy',
                        context: PullRequestApprovalCheckService.name,
                        error,
                        metadata: {
                            ...organizationAndTeamData,
                            repositoryId: repository.id,
                            prNumber: pr.number,
                        },
                    });
                    await reportMissingHead();
                    return false;
                }
                if (!currentPullRequest?.head?.sha) {
                    await reportMissingHead();
                    return false;
                }
                const currentHead = currentPullRequest?.head?.sha;
                if (currentHead && currentHead !== reviewedHead) {
                    return false;
                }
            }
            // A changed base can change the PR diff
            // without changing its head. When the
            // provider supplies both SHAs, the file
            // list is stable for that exact pair.
            // Otherwise retain the short TTL.
            const currentBase = currentPullRequest?.base?.sha;
            const stableVersion =
                reviewedHead &&
                currentPullRequest?.head?.sha === reviewedHead &&
                currentBase;
            const cacheKey = reviewedHead
                ? `${organizationId}:${repository.id}:${pr.number}:${reviewedHead}${stableVersion ? `:${currentBase}` : ''}`
                : null;
            const cached = cacheKey
                ? this.directoryFilesByReviewedHead.get(cacheKey)
                : undefined;
            let files =
                cached &&
                (stableVersion ||
                    Date.now() - cached.fetchedAt < DIRECTORY_FILE_CACHE_TTL_MS)
                    ? cached.files
                    : undefined;
            if (!files) {
                let liveFiles: Awaited<
                    ReturnType<CodeManagementService['getFilesByPullRequestId']>
                >;
                try {
                    liveFiles = await runWithBoundedTimeout(
                        this.codeManagementService.getFilesByPullRequestId(
                            {
                                organizationAndTeamData,
                                repository: {
                                    id: repository.id,
                                    name: repository.name,
                                },
                                prNumber: pr.number,
                                headSha: currentPullRequest?.head?.sha,
                                baseSha: currentPullRequest?.base?.sha,
                            },
                            pr.provider as PlatformType,
                        ),
                        APPROVAL_FILES_TIMEOUT_MS,
                        'approval directory files',
                    );
                } catch (error) {
                    this.logger.warn({
                        message:
                            'Could not load PR files for directory approval policy',
                        context: PullRequestApprovalCheckService.name,
                        error,
                        metadata: {
                            ...organizationAndTeamData,
                            repositoryId: repository.id,
                            prNumber: pr.number,
                            reviewedHead,
                            timeoutMs: APPROVAL_FILES_TIMEOUT_MS,
                        },
                    });
                    const failure = summarizeProviderError(error);
                    let reason =
                        'Changed files could not be verified from the Git provider. Automatic approval will be retried.';
                    if (failure.includes('bounded timeout')) {
                        reason =
                            'The Git provider timed out while loading changed files. Automatic approval will be retried.';
                    } else if (/^(401|403)\b/.test(failure)) {
                        reason =
                            'The Git provider denied access to changed files. Check the integration permissions before retrying automatic approval.';
                    } else if (/^429\b/.test(failure)) {
                        reason =
                            'The Git provider rate-limited the changed-file lookup. Automatic approval will be retried.';
                    }
                    await this.postConditionalApprovalReason(
                        {
                            organizationAndTeamData,
                            teamAutomationId: teamAutomationId,
                            repository: {
                                id: repository.id,
                                name: repository.name,
                            },
                            prNumber: pr.number,
                        },
                        pr.provider as PlatformType,
                        { kind: 'hold', reason },
                    );
                    return false;
                }
                files = liveFiles?.map((file) => ({
                    filename: file.filename ?? file.path,
                    previous_filename: file.previous_filename,
                }));
                if (cacheKey && files?.length) {
                    if (this.directoryFilesByReviewedHead.size >= 1000) {
                        const oldest = this.directoryFilesByReviewedHead
                            .keys()
                            .next().value;
                        if (oldest) {
                            this.directoryFilesByReviewedHead.delete(oldest);
                        }
                    }
                    this.directoryFilesByReviewedHead.set(cacheKey, {
                        files,
                        fetchedAt: Date.now(),
                    });
                }
            }
            if (!files?.length || files.some((file) => !file.filename)) {
                await this.postConditionalApprovalReason(
                    {
                        organizationAndTeamData,
                        teamAutomationId: teamAutomationId,
                        repository: {
                            id: repository.id,
                            name: repository.name,
                        },
                        prNumber: pr.number,
                    },
                    pr.provider as PlatformType,
                    {
                        kind: 'hold',
                        reason: !files?.length
                            ? 'The Git provider returned no changed files for this PR. Automatic approval is on hold until the file list can be verified.'
                            : 'The Git provider did not return a path for every changed file. Automatic approval is on hold until the file list can be verified.',
                    },
                );
                return false;
            }
            directoryChangedPaths = approvalPathsOf(files);
            resolvedConfig = await this.codeBaseConfigService.getConfig(
                organizationAndTeamData,
                repository,
                directoryChangedPaths.map((filename) => ({
                    filename,
                })),
            );
        } else {
            if (!configByRepository.has(codeReviewConfigFromRepo.id)) {
                configByRepository.set(
                    codeReviewConfigFromRepo.id,
                    this.codeBaseConfigService.getConfig(
                        organizationAndTeamData,
                        {
                            id: codeReviewConfigFromRepo.id,
                            name: codeReviewConfigFromRepo.name,
                        },
                        [],
                    ),
                );
            }
            resolvedConfig = await configByRepository.get(
                codeReviewConfigFromRepo.id,
            );
        }

        if (resolvedConfig?.pullRequestApprovalActive === false) {
            return false;
        }

        return this.shouldApprovePR({
            organizationAndTeamData,
            pr,
            codeReviewConfig: resolvedConfig,
            teamAutomationId: teamAutomationId,
            currentPullRequest,
            directoryChangedPaths,
        });
    }

    /** When a refused withdrawal is tried again, by organization, repository and PR. */
    private readonly changeRequestRefusals = new Map<
        string,
        { until: number; count: number; organizationId: string }
    >();

    private async scopeToRepositoryConnection(
        workspace: OrganizationAndTeamData,
        repository: { id: string; name?: string },
    ): Promise<OrganizationAndTeamData> {
        const integrationId = await this.codeManagementService.connectionIdFor(
            workspace,
            {
                id: repository.id,
                ...(repository.name ? { name: repository.name } : {}),
            },
        );
        if (!integrationId) {
            this.logger.warn({
                message:
                    'No single Git connection lists the repository; checking its PRs with the workspace scope',
                context: PullRequestApprovalCheckService.name,
                metadata: {
                    organizationId: workspace.organizationId,
                    teamId: workspace.teamId,
                    repositoryId: repository.id,
                },
            });
            return workspace;
        }
        return { ...workspace, integrationId };
    }

    private async withdrawResolvedChangeRequests(
        teams: Array<{ uuid: string; organization?: { uuid?: string } }>,
        parametersByTeam: Map<
            string,
            { configValue?: { repositories?: Array<{ id?: string }> } }
        >,
        teamAutomationsByTeam: Map<string, { uuid: string }>,
        teamLimit: <T>(task: () => Promise<T>) => Promise<T>,
        prLimit: <T>(task: () => Promise<T>) => Promise<T>,
    ): Promise<void> {
        // A repository may be reviewed by more than one team of its
        // organization: its PR is still judged once, against the reviews of
        // every one of them.
        const reviewersByRepository = new Map<
            string,
            { teamId: string; teamAutomationId: string }[]
        >();
        const organizationIds = new Set<string>();
        for (const team of teams) {
            const organizationId = team.organization?.uuid;
            const repositories = parametersByTeam.get(team.uuid)?.configValue
                ?.repositories;
            const teamAutomation = teamAutomationsByTeam.get(team.uuid);
            if (
                !organizationId ||
                !Array.isArray(repositories) ||
                !teamAutomation
            ) {
                continue;
            }
            organizationIds.add(organizationId);
            for (const repository of repositories) {
                const key = `${organizationId}:${repository?.id}`;
                const reviewers = reviewersByRepository.get(key) ?? [];
                reviewers.push({
                    teamId: team.uuid,
                    teamAutomationId: teamAutomation.uuid,
                });
                reviewersByRepository.set(key, reviewers);
            }
        }

        const listed = new Set<string>();
        const notListed = new Set<string>();
        await Promise.allSettled(
            [...organizationIds].map((organizationId) =>
                teamLimit(async () => {
                    let pullRequests: IPullRequestWithKodyChangeRequest[];
                    try {
                        pullRequests =
                            await this.pullRequestService.findOpenPullRequestsWithKodyChangeRequest(
                                organizationId,
                            );
                    } catch (error) {
                        notListed.add(organizationId);
                        this.logger.error({
                            message:
                                "Could not list the PRs carrying Kody's change request",
                            context: PullRequestApprovalCheckService.name,
                            error,
                            metadata: { organizationId },
                        });
                        return;
                    }
                    await Promise.allSettled(
                        pullRequests.map((pullRequest) => {
                            const repositoryKey = `${organizationId}:${pullRequest.repository?.id}`;
                            const reviewers =
                                reviewersByRepository.get(repositoryKey);
                            if (!reviewers) return undefined;
                            const key = `${repositoryKey}:${pullRequest.number}`;
                            listed.add(key);
                            return prLimit(() =>
                                this.withdrawResolvedChangeRequest(
                                    key,
                                    {
                                        organizationId,
                                        teamId: reviewers[0].teamId,
                                    },
                                    pullRequest,
                                    reviewers.map(
                                        (reviewer) => reviewer.teamAutomationId,
                                    ),
                                ),
                            );
                        }),
                    );
                }),
            ),
        );

        // A PR that left the list (closed, withdrawn, approved) has nothing
        // left to wait for. A list that could not be read says nothing about
        // its PRs, so their waits stand.
        for (const [key, refusal] of this.changeRequestRefusals) {
            if (!listed.has(key) && !notListed.has(refusal.organizationId)) {
                this.changeRequestRefusals.delete(key);
            }
        }
    }

    private async withdrawResolvedChangeRequest(
        key: string,
        organizationAndTeamData: OrganizationAndTeamData,
        pullRequest: IPullRequestWithKodyChangeRequest,
        teamAutomationIds: string[],
    ): Promise<void> {
        const refusal = this.changeRequestRefusals.get(key);
        if (refusal && refusal.until > Date.now()) {
            return;
        }
        try {
            await runWithBoundedTimeout(
                this.ownChangeRequest.withdrawIfResolved({
                    organizationAndTeamData,
                    pullRequest,
                    // A review still running may be about to request changes
                    // over a finding this pass has not seen.
                    isReviewRunning: async () =>
                        (
                            await Promise.all(
                                teamAutomationIds.map((teamAutomationId) =>
                                    this.hasInProgressReviewExecution({
                                        teamAutomationId,
                                        pullRequestNumber: pullRequest.number,
                                        repositoryId:
                                            pullRequest.repository?.id,
                                    }),
                                ),
                            )
                        ).some(Boolean),
                }),
                CHANGE_REQUEST_WITHDRAWAL_TIMEOUT_MS,
                'change request withdrawal',
            );
            this.changeRequestRefusals.delete(key);
        } catch (error) {
            const count = (refusal?.count ?? 0) + 1;
            const wait = calculateBackoffIntervalExact(count - 1, {
                baseInterval: CHANGE_REQUEST_REFUSAL_BACKOFF_MS,
                maxInterval: CHANGE_REQUEST_REFUSAL_BACKOFF_MAX_MS,
                multiplier: 4,
            });
            this.changeRequestRefusals.set(key, {
                until: Date.now() + wait,
                count,
                organizationId: organizationAndTeamData.organizationId,
            });
            this.logger.warn({
                message: `Could not withdraw Kody's change request on PR#${pullRequest.number} (attempt ${count}); next attempt in ${Math.round(wait / 60_000)} minutes`,
                context: PullRequestApprovalCheckService.name,
                error,
                metadata: {
                    organizationAndTeamData,
                    repositoryId: pullRequest.repository?.id,
                    prNumber: pullRequest.number,
                },
            });
        }
    }

    private async approveByNamedPolicy(input: {
        organizationAndTeamData: OrganizationAndTeamData;
        pr: IPullRequestWithDeliveredSuggestions;
        codeReviewConfig: CodeReviewConfig;
        teamAutomationId: string;
    }): Promise<boolean> {
        const {
            organizationAndTeamData,
            pr,
            codeReviewConfig,
            teamAutomationId,
        } = input;
        const request = {
            organizationAndTeamData,
            teamAutomationId,
            repository: pr.repository,
            prNumber: pr.number,
        };
        const platformType = pr.provider as PlatformType;
        // What this check decides lands on the run it judged, beside the review's
        // own `approvalDecision` (which the check reads and must not change), so
        // the app shows the decision the PR comment and GitHub now carry.
        let judged: { uuid?: string; dataExecution?: any } | undefined;
        const record = (decision: ApprovalDecision) =>
            this.recordRecheck(judged, decision);
        const hold = async (reason: string) => {
            const decision: ApprovalDecision = { kind: 'hold', reason };
            await record(decision);
            await this.postConditionalApprovalReason(
                request,
                platformType,
                decision,
            );
            return false;
        };
        try {
            if (!codeReviewConfig.pullRequestApprovalActive) return false;
            const status = await runWithBoundedTimeout(
                this.codeManagementService.getReviewStatusByPullRequest(
                    request,
                ),
                FINAL_PROVIDER_TIMEOUT_MS,
                'policy approval status',
            );
            // Policy edits never rewrite an existing approval. Only repair an
            // explanation whose delivery failed after our confirmed approval.
            if (status === PullRequestReviewState.APPROVED) {
                const failure = pr.approvalReasonDeliveryFailure;
                if (
                    failure?.decision === 'approve' &&
                    failure.reviewedHeadSha &&
                    failure.reviewedBaseSha
                ) {
                    try {
                        const live = await runWithBoundedTimeout(
                            this.codeManagementService.getPullRequest(
                                request,
                                platformType,
                            ),
                            FINAL_PROVIDER_TIMEOUT_MS,
                            'approval reason retry snapshot',
                        );
                        if (
                            live?.head?.sha === failure.reviewedHeadSha &&
                            live?.base?.sha === failure.reviewedBaseSha
                        ) {
                            await this.postConditionalApprovalReason(
                                request,
                                platformType,
                                {
                                    kind: 'approve',
                                    reason: failure.reason,
                                    reviewedHeadSha: failure.reviewedHeadSha,
                                    reviewedBaseSha: failure.reviewedBaseSha,
                                },
                                failure,
                            );
                        }
                    } catch (error) {
                        this.logger.warn({
                            message:
                                'Could not retry a confirmed approval reason',
                            context: PullRequestApprovalCheckService.name,
                            error,
                            metadata: {
                                organizationAndTeamData,
                                repositoryId: pr.repository.id,
                                prNumber: pr.number,
                            },
                        });
                    }
                }
                return false;
            }
            if (status == null || !this.approvalPolicies)
                return hold('Approval conditions could not be verified.');
            const latest =
                await this.automationExecutionService.findLatestExecutionByFilters(
                    {
                        teamAutomation: { uuid: teamAutomationId },
                        pullRequestNumber: pr.number,
                        repositoryId: pr.repository.id,
                    },
                );
            // A skipped or failed newest run is judged too, so the card and the
            // list say what the comment says. Never a run still in progress:
            // the pipeline writes that run's own data.
            if (
                latest &&
                latest.status !== AutomationStatus.PENDING &&
                latest.status !== AutomationStatus.IN_PROGRESS
            )
                judged = latest;
            if (!latest || !reviewExecutionAllowsApproval(latest))
                return hold('The latest review did not complete.');
            const data = latest.dataExecution;
            judged = latest;
            const reviewed = data?.approvalDecision as
                ApprovalDecision | undefined;
            const summary = data?.approvalReviewSummary;
            if (
                !summary?.complete ||
                !reviewed?.reviewedHeadSha ||
                !reviewed.reviewedBaseSha
            )
                return hold(
                    'Run a complete PR review before automatic approval.',
                );
            const live = await runWithBoundedTimeout(
                this.codeManagementService.getPullRequest(
                    { ...request, includeLabels: true },
                    platformType,
                ),
                FINAL_PROVIDER_TIMEOUT_MS,
                'policy PR snapshot',
            );
            // A read that returned nothing is unknown, not "the PR changed".
            if (!live?.head?.sha || !live?.base?.sha)
                return hold(
                    'Kody could not read the current PR from the Git provider.',
                );
            if (
                live.head.sha !== reviewed.reviewedHeadSha ||
                live.base.sha !== reviewed.reviewedBaseSha
            )
                return hold('The PR changed after it was reviewed.');
            // The review stored its decision but never recorded the commit it
            // analyzed (finalizing failed): the PR did not change, the review
            // did not complete.
            const analyzedSha = this.getLastAnalyzedCommitSha(
                data.lastAnalyzedCommit,
            );
            if (!analyzedSha)
                return hold(
                    'Run a complete PR review before automatic approval.',
                );
            if (analyzedSha !== reviewed.reviewedHeadSha)
                return hold('The PR changed after it was reviewed.');
            if (summary.prFindings > 0)
                return hold(
                    'PR-level findings require a new clean review before automatic approval.',
                );
            const findingsHold = await deliveredReviewFindingsHoldReason(
                pr.suggestions,
                summary,
                platformType,
                () =>
                    runWithBoundedTimeout(
                        platformType === PlatformType.GITHUB
                            ? this.codeManagementService.getPullRequestReviewThreads(
                                  request,
                                  platformType,
                              )
                            : this.codeManagementService.getPullRequestReviewComments(
                                  request,
                                  platformType,
                              ),
                        FINAL_PROVIDER_TIMEOUT_MS,
                        'policy review findings',
                    ),
            );
            if (findingsHold) return hold(findingsHold);
            // Labels, authors, files, line limits and sensitive paths decide
            // without risk: a PR they hold costs no risk reassessment.
            if (
                codeReviewConfig.riskAssessmentActive === true &&
                !(await this.sharedRiskIsCurrent({
                    organizationAndTeamData,
                    repositoryId: pr.repository.id,
                    prNumber: pr.number,
                    pullRequest: live,
                    config: codeReviewConfig,
                    risk: data.riskAssessment,
                }))
            ) {
                const fixed = await this.approvalPolicies.evaluate({
                    organizationAndTeamData,
                    repository: pr.repository,
                    pullRequest: { ...live, number: pr.number },
                    config: codeReviewConfig,
                    platformType,
                    reviewClean: true,
                    fixedConditionsOnly: true,
                });
                if (fixed.decision.kind !== 'approve') {
                    // As the full evaluation below reports it.
                    await record(fixed.decision);
                    await this.postConditionalApprovalReason(
                        request,
                        platformType,
                        fixed.decision,
                    );
                    return false;
                }
            }
            const lookup: SharedRiskLookup =
                codeReviewConfig.riskAssessmentActive === true
                    ? await this.currentSharedRisk({
                          organizationAndTeamData,
                          repository: pr.repository,
                          prNumber: pr.number,
                          pullRequest: live,
                          config: codeReviewConfig,
                          execution: latest,
                      })
                    : { risk: data.riskAssessment };
            if (lookup.deferred) return false;
            const risk = lookup.risk;
            if (codeReviewConfig.riskAssessmentActive === true && !risk)
                return hold(SHARED_RISK_STALE_REASON);
            const { decision, eligibility } =
                await this.approvalPolicies.evaluate({
                    organizationAndTeamData,
                    repository: pr.repository,
                    pullRequest: { ...live, number: pr.number },
                    config: codeReviewConfig,
                    platformType,
                    reviewClean: true,
                    risk,
                    heavy: data.heavy,
                    previousEligibility: data.approvalPolicyEligibility,
                });
            if (
                Object.keys(eligibility).length &&
                !isDeepStrictEqual(
                    withRationalePresence(data.approvalPolicyEligibility),
                    withRationalePresence(eligibility),
                )
            ) {
                data.approvalPolicyEligibility = eligibility;
                await this.automationExecutionService.update(
                    { uuid: latest.uuid },
                    { dataExecution: data },
                );
            }
            if (decision.kind !== 'approve') {
                await record(decision);
                await this.postConditionalApprovalReason(
                    request,
                    platformType,
                    decision,
                );
                return false;
            }
            if (
                await this.hasInProgressReviewExecution({
                    teamAutomationId,
                    pullRequestNumber: pr.number,
                    repositoryId: pr.repository.id,
                })
            )
                return false;
            // A failed or partial rerun that finished during policy evaluation also wins.
            const finalExecution =
                await this.automationExecutionService.findLatestExecutionByFilters(
                    {
                        teamAutomation: { uuid: teamAutomationId },
                        pullRequestNumber: pr.number,
                        repositoryId: pr.repository.id,
                    },
                );
            if (
                finalExecution?.uuid !== latest.uuid ||
                !reviewExecutionAllowsApproval(finalExecution)
            )
                return hold(
                    'A newer review must complete before automatic approval.',
                );
            const finalPr = await runWithBoundedTimeout(
                this.codeManagementService.getPullRequest(
                    { ...request, includeLabels: true },
                    platformType,
                ),
                FINAL_PROVIDER_TIMEOUT_MS,
                'policy final snapshot',
            );
            // A read that returned nothing is unknown, not "the PR changed".
            if (!finalPr?.head?.sha || !finalPr?.base?.sha)
                return hold(
                    'Kody could not read the current PR from the Git provider.',
                );
            if (
                finalPr.head.sha !== decision.reviewedHeadSha ||
                finalPr.base.sha !== decision.reviewedBaseSha ||
                approvalPrMetadataKey(finalPr) !== decision.reviewedMetadataKey
            )
                return hold(
                    'The PR changed while approval conditions were evaluated.',
                );
            const approvalAttemptAt = new Date().toISOString();
            let approveResult: unknown;
            let approveThrew = false;
            try {
                approveResult =
                    await this.codeManagementService.approvePullRequest(
                        { ...request, headSha: decision.reviewedHeadSha },
                        platformType,
                    );
            } catch (error) {
                approveThrew = true;
                this.logger.warn({
                    message: 'The provider refused the automatic approval',
                    context: PullRequestApprovalCheckService.name,
                    error,
                    metadata: {
                        organizationAndTeamData,
                        repositoryId: pr.repository.id,
                        prNumber: pr.number,
                    },
                });
            }
            // The host decides, after a clean call and after a throw alike (a
            // call that threw may have landed, and adapters that swallow a
            // refusal return null). Later passes stop at "already approved",
            // so a hold written because this read failed would never be
            // corrected: retry a failed read once, and keep the approval seen.
            const readStatus = () =>
                this.codeManagementService
                    .getReviewStatusByPullRequest(request)
                    .catch(() => undefined);
            let confirmed = await readStatus();
            if (!confirmed) confirmed = await readStatus();
            if (confirmed && confirmed !== PullRequestReviewState.APPROVED)
                return hold(
                    UNCONFIRMED_APPROVAL_REASON['provider-refused-retry'],
                );
            // Still unreadable: a clean call stays approved; a throw or a
            // swallowed null stays unconfirmed.
            if (!confirmed && (approveThrew || approveResult === null))
                return hold(
                    approveThrew
                        ? UNCONFIRMED_APPROVAL_REASON['unknown']
                        : 'The provider did not confirm automatic approval.',
                );
            await record(decision);
            await this.postConditionalApprovalReason(
                request,
                platformType,
                decision,
                undefined,
                approvalAttemptAt,
            );
            return true;
        } catch (error) {
            this.logger.warn({
                message: 'Approval policy verification failed',
                context: PullRequestApprovalCheckService.name,
                error,
                metadata: {
                    organizationAndTeamData,
                    repositoryId: pr.repository.id,
                    prNumber: pr.number,
                },
            });
            return hold('Approval conditions could not be verified.');
        }
    }

    /**
     * #3101: the Git provider took Kody's approval away on its own when the
     * branch moved (a push, a rebase, a lower stacked branch rewritten), and
     * the PR still holds exactly the code Kody reviewed and approved. The
     * approval comes back without a new review, after everything that can
     * change without the code changing is checked again: the findings, the
     * policies on the PR as it is now, and a risk assessment made for this
     * description and these settings. Returns whether it approved.
     */
    private async restoreApprovalRemovedOnPush(input: {
        organizationAndTeamData: OrganizationAndTeamData;
        pr: IPullRequestWithDeliveredSuggestions;
        teamAutomationId: string;
        /**
         * A thread or a label changed, so the answer may have too: the PR is
         * read on the host now, whenever it last was.
         */
        afterEvent?: boolean;
        /** The settings that apply to these changed paths. */
        configFor: (paths: string[]) => Promise<CodeReviewConfig>;
    }): Promise<boolean> {
        const { organizationAndTeamData, pr, teamAutomationId } = input;
        if (!this.pullRequestManager) return false;
        const platformType = pr.provider as PlatformType;
        // Forgejo cannot read the PR diff at an earlier head
        // (getPullRequestFilesAtCommit), so it can never show the code is the
        // one Kody reviewed: no host call is spent on it.
        if (platformType === PlatformType.FORGEJO) return false;
        const repository = { id: pr.repository.id, name: pr.repository.name };
        const request = {
            organizationAndTeamData,
            teamAutomationId,
            repository,
            prNumber: pr.number,
        };
        const metadata = {
            organizationAndTeamData,
            repositoryId: repository.id,
            prNumber: pr.number,
        };
        const skip = (reason: string, extra?: Record<string, unknown>) => {
            this.logger.log({
                message: `Kody's approval on PR#${pr.number} is not restored: ${reason}`,
                context: PullRequestApprovalCheckService.name,
                metadata: { ...metadata, ...extra },
            });
            return false;
        };
        // Set once the run is known: whatever the outcome, the PR is read on
        // the host again only after the cooldown.
        let pauseRun: (() => void) | undefined;
        try {
            const reviewed =
                await this.automationExecutionService.findLatestExecutionByFilters(
                    {
                        status: [
                            AutomationStatus.SUCCESS,
                            AutomationStatus.PARTIAL_ERROR,
                        ],
                        teamAutomation: { uuid: teamAutomationId },
                        pullRequestNumber: pr.number,
                        repositoryId: repository.id,
                    },
                );
            if (!reviewed || !reviewExecutionAllowsApproval(reviewed))
                return false;
            // One read of the PR on the host per run and cooldown: a PR whose
            // answer cannot change yet costs no provider call on every pass.
            // A push records a run (skipped when the code is the same), so the
            // newest run of any kind is in the key: a push ends the cooldown.
            const newestRun =
                await this.automationExecutionService.findLatestExecutionByFilters(
                    {
                        teamAutomation: { uuid: teamAutomationId },
                        pullRequestNumber: pr.number,
                        repositoryId: repository.id,
                    },
                );
            const runKey = `${organizationAndTeamData.organizationId}:${platformType}:${repository.id}:${pr.number}:${reviewed.uuid}:${newestRun?.uuid ?? ''}`;
            if (!input.afterEvent && this.restoreCoolingDown(runKey))
                return false;
            pauseRun = () =>
                this.pauseRestore(runKey, RESTORE_RECHECK_APPROVED_MS);
            // A setting refused on an earlier pass: until it changes, the
            // settings are read again, not the host. A push records a run and
            // ends it.
            const refusedBefore = this.restoreSettled.get(runKey);
            if (refusedBefore && refusedBefore.until > Date.now()) {
                const now = await input.configFor(refusedBefore.paths);
                if (
                    !now ||
                    now.reviewSettingsError ||
                    (await this.settingRefusal(
                        now,
                        platformType,
                        organizationAndTeamData,
                    ))
                )
                    return false;
            }
            this.restoreSettled.delete(runKey);
            // Any newer run that failed, or is still going, speaks for the PR,
            // even with skipped ones (the rebase changed nothing) after it.
            const reviewedIsNewest = async () =>
                (
                    await this.automationExecutionService.findLatestExecutionByFilters(
                        {
                            status: Object.values(AutomationStatus).filter(
                                (status) => status !== AutomationStatus.SKIPPED,
                            ),
                            teamAutomation: { uuid: teamAutomationId },
                            pullRequestNumber: pr.number,
                            repositoryId: repository.id,
                        },
                    )
                )?.uuid === reviewed.uuid;
            if (!(await reviewedIsNewest())) return false;
            const data = reviewed.dataExecution ?? {};
            const reviewedHead = this.getLastAnalyzedCommitSha(
                data.lastAnalyzedCommit,
            );
            const reviewedBase: string | undefined =
                data.reviewedBaseSha || undefined;
            if (!reviewedHead || !reviewedBase) return false;
            // Kody approved on this run: the review's own decision, the
            // approval check's, or an approval a later hold replaced. A hold
            // written after the push ("the PR changed") does not erase it.
            const decided = currentApprovalDecision(data);
            const recheck = data.approvalRecheck;
            const approvedHere =
                currentApprovalDecision({
                    approvalDecision: data.approvalDecision,
                })?.kind === 'approve' ||
                recheck?.kind === 'approve' ||
                !!recheck?.lastApproved ||
                (!data.approvalDecision &&
                    sameCommit(data.kodyApproved?.headSha, reviewedHead));
            if (!approvedHere) return false;
            // Where Kody's approval was last given, the review's own included:
            // an approval withdrawn there was not taken away by a push.
            const lastApproval = lastKodyApproval(data);

            const live = await runWithBoundedTimeout(
                this.codeManagementService.getPullRequest(
                    { ...request, includeLabels: true },
                    platformType,
                ),
                FINAL_PROVIDER_TIMEOUT_MS,
                'approval restore snapshot',
            );
            const headSha = live?.head?.sha;
            const baseSha = live?.base?.sha;
            if (!headSha || !baseSha) return false;
            // Nothing moved: the checks below this pass own the PR.
            if (
                sameCommit(headSha, reviewedHead) &&
                sameCommit(baseSha, reviewedBase)
            )
                return false;
            // Kody's last approval was at this very head: no push took it
            // away, Kody's account withdrew it. Only GitHub also dismisses
            // when the base alone moves; the other hosts reset on a push.
            if (
                sameCommit(lastApproval?.reviewedHeadSha, headSha) &&
                (platformType !== PlatformType.GITHUB ||
                    sameCommit(lastApproval?.reviewedBaseSha, baseSha))
            )
                return skip('the approval was withdrawn at the approved code');
            const checkKey = `${organizationAndTeamData.organizationId}:${platformType}:${repository.id}:${pr.number}:${reviewedHead}:${reviewedBase}:${headSha}:${baseSha}`;
            if (this.restoreCoolingDown(checkKey)) return false;
            const waitFor = (ms: number) => this.pauseRestore(checkKey, ms);
            if (
                await this.hasInProgressReviewExecution({
                    teamAutomationId,
                    pullRequestNumber: pr.number,
                    repositoryId: repository.id,
                })
            )
                return false;

            const proofKey = `${checkKey}:${reviewed.uuid}`;
            const proven = this.restoreProofs.get(proofKey);
            let interdiff =
                proven && proven.until > Date.now()
                    ? proven.interdiff
                    : undefined;
            if (!interdiff) {
                const state = await runWithBoundedTimeout(
                    this.codeManagementService.getOwnApprovalState(
                        {
                            ...request,
                            lastApprovedHeadSha: lastApproval?.reviewedHeadSha,
                        },
                        platformType,
                    ),
                    FINAL_PROVIDER_TIMEOUT_MS,
                    'approval restore history',
                );
                if (state !== 'removed-on-push') {
                    // A host may list the reset a few minutes after the push:
                    // a fresh answer is read again soon, a lasting one less
                    // and less often. Unread (Bitbucket Data Center never
                    // reads it) waits as long as a run does.
                    if (state)
                        waitFor(
                            state === 'approved'
                                ? RESTORE_RECHECK_APPROVED_MS
                                : this.growingWait(`${checkKey}:state`),
                        );
                    return false;
                }

                const read = await this.pullRequestManager.getRebaseInterdiff(
                    organizationAndTeamData,
                    pr.repository,
                    { ...live, number: pr.number },
                    reviewedHead,
                    reviewedBase,
                );
                if (!holdsReviewedCode(read)) {
                    // A diff that differs waits for the next push; an
                    // unreadable one (a host cap, a timeout) is read again
                    // later, each time a while longer, up to the settled wait.
                    waitFor(
                        read
                            ? RESTORE_RECHECK_SETTLED_MS
                            : this.growingWait(checkKey),
                    );
                    return skip(
                        read
                            ? 'the PR changed since the review'
                            : 'the PR diff could not be read',
                        {
                            reviewedHead,
                            reviewedBase,
                            headSha,
                            baseSha,
                            filesToReview: read?.files.length,
                            revertedFiles: read?.revertedFiles.length,
                            droppedFiles: read?.droppedFiles.length,
                            renamedFiles: read?.renamedFiles?.length,
                            statusChangedFiles:
                                read?.statusChangedFiles?.length,
                            incompleteFiles: read?.incompleteFiles?.length,
                            reshapedFiles: read?.reshapedFiles?.length,
                            currentFiles: read?.currentFiles?.length,
                        },
                    );
                }
                interdiff = read;
                this.keepRestoreProof(proofKey, read);
            }
            const changedPaths = approvalPathsOf(interdiff.currentFiles);
            const config = await input.configFor(changedPaths);
            // A settings read that failed is read again on the next pass.
            if (!config || config.reviewSettingsError) return false;
            const refusal = await this.settingRefusal(
                config,
                platformType,
                organizationAndTeamData,
            );
            if (refusal) {
                this.keepRestoreSettled(runKey, changedPaths);
                return skip(refusal);
            }

            const loadComments = () =>
                runWithBoundedTimeout(
                    platformType === PlatformType.GITHUB
                        ? this.codeManagementService.getPullRequestReviewThreads(
                              request,
                              platformType,
                          )
                        : this.codeManagementService.getPullRequestReviewComments(
                              request,
                              platformType,
                          ),
                    FINAL_PROVIDER_TIMEOUT_MS,
                    'approval restore findings',
                );
            const snapshot = { headSha, baseSha };
            const risk = riskAtSnapshot(
                data.riskAssessment,
                { headSha: reviewedHead, baseSha: reviewedBase },
                snapshot,
            );
            const riskStillHolds = async () =>
                config.riskAssessmentActive === true &&
                !(await this.sharedRiskIsCurrent({
                    organizationAndTeamData,
                    repositoryId: repository.id,
                    prNumber: pr.number,
                    pullRequest: live,
                    config,
                    risk,
                }));

            const named = usesNamedApprovalPolicies(config);
            const configured = approvalPolicyFromConfig(config);
            const policy = approvalPolicyForPlatform(configured, platformType);
            const policyActive = !!(
                policy?.labels?.length ||
                policy?.authors?.length ||
                policy?.assessRisk ||
                policy?.sensitivePaths?.length
            );
            let decision: ApprovalDecision;
            if (named) {
                if (!this.approvalPolicies) return false;
                const summary = data.approvalReviewSummary;
                if (!summary?.complete || summary.prFindings > 0)
                    return skip('the review has PR-level findings');
                const findingsHold = await deliveredReviewFindingsHoldReason(
                    pr.suggestions ?? [],
                    summary,
                    platformType,
                    loadComments,
                );
                if (findingsHold) return skip(findingsHold);
                if (await riskStillHolds())
                    return skip(
                        'the PR description or the risk settings changed',
                    );
                const evaluated = await this.approvalPolicies.evaluate({
                    organizationAndTeamData,
                    repository: pr.repository,
                    pullRequest: { ...live, number: pr.number },
                    config,
                    platformType,
                    reviewClean: true,
                    risk,
                    fullPrFiles: interdiff.currentFiles,
                    heavy: data.heavy,
                    previousEligibility: data.approvalPolicyEligibility,
                });
                if (evaluated.decision.kind !== 'approve')
                    return skip(evaluated.decision.reason);
                decision = evaluated.decision;
            } else {
                const delivered = (pr.suggestions ?? []).filter(
                    (suggestion) => suggestion?.comment?.id,
                );
                const findingsHold = await deliveredReviewFindingsHoldReason(
                    delivered,
                    { lineFindings: 0 },
                    platformType,
                    loadComments,
                );
                if (findingsHold) return skip(findingsHold);
                decision = {
                    kind: 'approve',
                    reason: APPROVAL_RESTORED_REASON,
                };
                // Risk is judged whenever it is on, whatever else the team set
                // (turning risk on already makes the policy active).
                const needsSharedRisk =
                    config.riskAssessmentActive === true &&
                    (config.riskAssessmentSource !== 'legacy' ||
                        !!data.riskAssessment);
                if (needsSharedRisk && (await riskStillHolds()))
                    return skip(
                        'the PR description or the risk settings changed',
                    );
                const veto = risk
                    ? riskApprovalVeto(
                          config.riskAssessmentActive === true,
                          risk,
                          { headSha, baseSha, description: live },
                      )
                    : undefined;
                if (veto) return skip(veto);
                if (policyActive) {
                    if (policy.labels?.length && !live.labels)
                        return skip('the PR labels could not be read');
                    const evaluated = evaluateReviewedHeadApproval({
                        approvalActive: true,
                        reviewedDecision: decided,
                        policy,
                        author:
                            live.user?.login ??
                            (live.user as { username?: string } | undefined)
                                ?.username,
                        labels: live.labels,
                        changedPaths,
                        reviewClean: true,
                        // Carried only once the shared risk it came from was
                        // found current; an older one may predate a change to
                        // the risk rules, and then the restore holds.
                        risk: needsSharedRisk
                            ? approvalRiskAtHead(data.approvalRisk, headSha)
                            : undefined,
                        currentHeadSha: headSha,
                    });
                    if (evaluated.kind !== 'approve')
                        return skip(evaluated.reason);
                    decision = {
                        ...evaluated,
                        reviewedHeadSha: headSha,
                        reviewedBaseSha: baseSha,
                        reviewedMetadataKey: approvalPrMetadataKey(live),
                    };
                }
            }

            // A rule that wants a person (scope, sensitive paths, risk) never
            // ends in an approval here; the check stays in case one ever does.
            if (decision.requiresHumanApproval)
                return skip('the PR needs a human approval');
            // The checks above take provider round trips: the PR must still be
            // the one they judged, and no newer run (a rerun on this head that
            // failed or found something) may have replaced this review.
            // Whenever the restore declines, the normal approval checks below
            // this pass judge the PR, and a new push gets a normal review.
            if (
                (await this.hasInProgressReviewExecution({
                    teamAutomationId,
                    pullRequestNumber: pr.number,
                    repositoryId: repository.id,
                })) ||
                !(await reviewedIsNewest())
            )
                return false;
            const finalPr = await runWithBoundedTimeout(
                this.codeManagementService.getPullRequest(
                    { ...request, includeLabels: true },
                    platformType,
                ),
                FINAL_PROVIDER_TIMEOUT_MS,
                'approval restore final snapshot',
            );
            if (
                finalPr?.head?.sha !== headSha ||
                finalPr?.base?.sha !== baseSha ||
                approvalPrMetadataKey(finalPr) !== approvalPrMetadataKey(live)
            )
                return false;

            const approvalAttemptAt = new Date().toISOString();
            try {
                await this.codeManagementService.approvePullRequest(
                    { ...request, headSha },
                    platformType,
                );
            } catch (error) {
                this.logger.warn({
                    message: `The provider refused to restore Kody's approval on PR#${pr.number}`,
                    context: PullRequestApprovalCheckService.name,
                    error,
                    metadata,
                });
            }
            const readStatus = () =>
                this.codeManagementService
                    .getReviewStatusByPullRequest(request, platformType)
                    .catch(() => undefined);
            let confirmed = await readStatus();
            if (!confirmed) confirmed = await readStatus();
            if (confirmed !== PullRequestReviewState.APPROVED) {
                // The approval may have landed unseen: the history is read
                // again before another one is given.
                this.restoreProofs.delete(proofKey);
                waitFor(RESTORE_RECHECK_APPROVED_MS);
                return skip('the provider did not confirm the approval');
            }
            // GitLab, Azure Repos and Bitbucket approve without a sha: a push
            // or a new run between the last read and the approval would leave
            // it on code no check judged. Then Kody withdraws it.
            const afterPr = await runWithBoundedTimeout(
                this.codeManagementService.getPullRequest(
                    request,
                    platformType,
                ),
                FINAL_PROVIDER_TIMEOUT_MS,
                'approval restore confirmation snapshot',
            ).catch(() => undefined);
            // A read that fails counts as moved: the approval is withdrawn.
            const stillNewest = await reviewedIsNewest().catch(() => false);
            if (
                afterPr?.head?.sha !== headSha ||
                afterPr?.base?.sha !== baseSha ||
                !stillNewest
            ) {
                await this.codeManagementService
                    .dismissOwnPullRequestApprovals({
                        ...request,
                        reason: 'The PR changed while Kody restored its approval.',
                    })
                    .catch((error) =>
                        this.logger.warn({
                            message: `Could not withdraw the approval restored on PR#${pr.number} after it changed`,
                            context: PullRequestApprovalCheckService.name,
                            error,
                            metadata,
                        }),
                    );
                return skip('the PR changed while the approval was restored');
            }
            const restoredDecision: ApprovalDecision = {
                ...decision,
                reviewedHeadSha: headSha,
                reviewedBaseSha: baseSha,
            };
            await this.recordRecheck(reviewed, restoredDecision);
            // The app shows the newest finished run: a skipped one after the
            // review may carry a hold from before the restore. Only a skipped
            // run takes the restored decision, never a review that finished
            // meanwhile with its own.
            const newestFinished =
                await this.automationExecutionService.findLatestExecutionByFilters(
                    {
                        status: [
                            AutomationStatus.SUCCESS,
                            AutomationStatus.PARTIAL_ERROR,
                            AutomationStatus.ERROR,
                            AutomationStatus.SKIPPED,
                        ],
                        teamAutomation: { uuid: teamAutomationId },
                        pullRequestNumber: pr.number,
                        repositoryId: repository.id,
                    },
                );
            if (
                newestFinished?.uuid &&
                newestFinished.uuid !== reviewed.uuid &&
                newestFinished.status === AutomationStatus.SKIPPED &&
                (await reviewedIsNewest())
            )
                await this.recordRecheck(newestFinished, restoredDecision);
            if (named || policyActive)
                await this.postConditionalApprovalReason(
                    request,
                    platformType,
                    restoredDecision,
                    undefined,
                    approvalAttemptAt,
                );
            this.logger.log({
                message: `Restored Kody's approval on PR#${pr.number}: the provider removed it when the branch moved, and the PR still holds the reviewed code`,
                context: PullRequestApprovalCheckService.name,
                metadata: {
                    ...metadata,
                    platformType,
                    reviewedHead,
                    reviewedBase,
                    headSha,
                    baseSha,
                },
            });
            return true;
        } catch (error) {
            this.logger.warn({
                message: `Could not check whether Kody's approval on PR#${pr.number} should be restored`,
                context: PullRequestApprovalCheckService.name,
                error,
                metadata,
            });
            // A failed read (a 429 included) waits like any other pass.
            return false;
        } finally {
            pauseRun?.();
        }
    }

    /**
     * Why the team's settings refuse a restore, whatever the PR holds: only a
     * change to the settings, or a push, lifts it.
     */
    private async settingRefusal(
        config: CodeReviewConfig,
        platformType: PlatformType,
        organizationAndTeamData: OrganizationAndTeamData,
    ): Promise<string | undefined> {
        if (!config.pullRequestApprovalActive) return 'approvals are off';
        if (usesNamedApprovalPolicies(config))
            return this.approvalPolicies
                ? undefined
                : 'approval policies are unavailable';
        const configured = approvalPolicyFromConfig(config);
        if (
            platformType === PlatformType.AZURE_REPOS &&
            configured.labels?.length
        )
            return 'Azure Repos cannot read PR labels';
        const policy = approvalPolicyForPlatform(configured, platformType);
        const policyActive = !!(
            policy?.labels?.length ||
            policy?.authors?.length ||
            policy?.assessRisk ||
            policy?.sensitivePaths?.length
        );
        if (
            policyActive &&
            !(await this.conditionalApprovalAccess.isEnabled(
                organizationAndTeamData,
            ))
        )
            return 'conditional approval is not enabled';
        return undefined;
    }

    private keepRestoreSettled(key: string, paths: string[]): void {
        if (this.restoreSettled.size >= 5000) this.restoreSettled.clear();
        this.restoreSettled.set(key, {
            until: Date.now() + RESTORE_RECHECK_SETTLED_MS,
            paths,
        });
    }

    private keepRestoreProof(
        key: string,
        interdiff: NonNullable<
            Awaited<
                ReturnType<IPullRequestManagerService['getRebaseInterdiff']>
            >
        >,
    ): void {
        const now = Date.now();
        if (this.restoreProofs.size >= 500)
            for (const [stored, proof] of this.restoreProofs)
                if (proof.until <= now) this.restoreProofs.delete(stored);
        if (this.restoreProofs.size >= 500)
            this.restoreProofs.delete(this.restoreProofs.keys().next().value);
        this.restoreProofs.set(key, {
            until: now + RESTORE_RECHECK_SETTLED_MS,
            interdiff,
        });
    }

    /** 12 minutes, doubling with each read of the same answer, up to 6 hours. */
    private growingWait(key: string): number {
        if (this.restoreUnreadable.size >= 5000) this.restoreUnreadable.clear();
        const failures = (this.restoreUnreadable.get(key) ?? 0) + 1;
        this.restoreUnreadable.set(key, failures);
        return Math.min(
            RESTORE_RECHECK_APPROVED_MS * 2 ** (failures - 1),
            RESTORE_RECHECK_SETTLED_MS,
        );
    }

    private restoreCoolingDown(key: string): boolean {
        return (this.restoreChecks.get(key) ?? 0) > Date.now();
    }

    private pauseRestore(key: string, ms: number): void {
        if (this.restoreChecks.size >= 5000) {
            const now = Date.now();
            for (const [stored, until] of this.restoreChecks)
                if (until <= now) this.restoreChecks.delete(stored);
            if (this.restoreChecks.size >= 5000)
                this.restoreChecks.delete(
                    this.restoreChecks.keys().next().value,
                );
        }
        const until = Date.now() + ms;
        // A longer pause set earlier on this key stays.
        if ((this.restoreChecks.get(key) ?? 0) < until)
            this.restoreChecks.set(key, until);
    }

    private async shouldApprovePR({
        organizationAndTeamData,
        pr,
        codeReviewConfig,
        teamAutomationId,
        currentPullRequest: preloadedPullRequest,
        directoryChangedPaths,
    }: {
        organizationAndTeamData: OrganizationAndTeamData;
        pr: IPullRequestWithDeliveredSuggestions;
        codeReviewConfig?: CodeReviewConfig;
        teamAutomationId: string;
        currentPullRequest?: PullRequest | null;
        directoryChangedPaths?: string[];
    }): Promise<boolean> {
        if (codeReviewConfig?.reviewSettingsError) {
            await this.postConditionalApprovalReason(
                {
                    organizationAndTeamData,
                    teamAutomationId,
                    repository: pr.repository,
                    prNumber: pr.number,
                },
                pr.provider as PlatformType,
                { kind: 'hold', reason: REVIEW_SETTINGS_HOLD_REASON },
            );
            return false;
        }
        if (usesNamedApprovalPolicies(codeReviewConfig))
            return this.approveByNamedPolicy({
                organizationAndTeamData,
                pr,
                codeReviewConfig,
                teamAutomationId,
            });
        const repository = pr?.repository;
        const prNumber = pr?.number;
        const platformType = pr?.provider as PlatformType;

        const codeManagementRequestData = {
            organizationAndTeamData,
            teamAutomationId,
            repository: {
                id: repository?.id,
                name: repository?.name,
            },
            prNumber: prNumber,
        };

        const configuredPolicy = codeReviewConfig
            ? approvalPolicyFromConfig(codeReviewConfig)
            : undefined;
        if (
            platformType === PlatformType.AZURE_REPOS &&
            configuredPolicy?.labels?.length
        ) {
            return false;
        }
        const policy = configuredPolicy
            ? approvalPolicyForPlatform(configuredPolicy, platformType)
            : undefined;
        const policyActive = !!(
            policy?.labels?.length ||
            policy?.authors?.length ||
            policy?.assessRisk ||
            policy?.sensitivePaths?.length
        );
        // A saved policy must never silently fall back to legacy approval
        // when its beta flag or paid entitlement is no longer available.
        if (
            policyActive &&
            !(await this.conditionalApprovalAccess.isEnabled(
                organizationAndTeamData,
            ))
        ) {
            return false;
        }
        let conditionalDecision: ApprovalDecision | undefined;
        const noSuggestions =
            Array.isArray(pr?.suggestions) && pr.suggestions.length === 0;
        const allowNoComments = policyActive && noSuggestions;
        if (noSuggestions && !allowNoComments) {
            return false;
        }
        const lastExecution =
            await this.automationExecutionService.findLatestExecutionByFilters({
                status: [
                    AutomationStatus.SUCCESS,
                    AutomationStatus.PARTIAL_ERROR,
                ],
                teamAutomation: { uuid: teamAutomationId },
                pullRequestNumber: prNumber,
                repositoryId: repository?.id,
            });
        // Read partial executions so a failed rerun cannot expose an older
        // successful judgment. A partial review cannot issue a new approval,
        // unless its only failure is the PR summary: the pipeline already
        // treats that one as non-blocking (#2408).
        const partialErrorBlocksApproval =
            partialReviewBlocksApproval(lastExecution);
        if (partialErrorBlocksApproval && !policyActive) {
            return false;
        }
        const lastAnalyzedCommitSha = this.getLastAnalyzedCommitSha(
            lastExecution?.dataExecution?.lastAnalyzedCommit,
        );
        let changedPaths: string[] = directoryChangedPaths ?? [];
        const reviewedDecision = lastExecution?.dataExecution?.approvalDecision;
        // Only pre-deploy legacy judgments may use the old head-bound result.
        // Independent choices and every new shared result require its snapshot.
        const needsSharedRisk =
            codeReviewConfig?.riskAssessmentActive === true &&
            (codeReviewConfig.riskAssessmentSource !== 'legacy' ||
                !!lastExecution?.dataExecution?.riskAssessment);
        if (
            allowNoComments &&
            (!['approve', 'hold', 'out-of-scope'].includes(
                reviewedDecision?.kind,
            ) ||
                reviewedDecision?.reason === 'The review is not clean.')
        ) {
            return false;
        }
        let currentPullRequest = preloadedPullRequest;

        if (lastAnalyzedCommitSha || policyActive) {
            if (!currentPullRequest) {
                currentPullRequest =
                    await this.codeManagementService.getPullRequest(
                        {
                            organizationAndTeamData,
                            repository: {
                                id: repository?.id,
                                name: repository?.name,
                            },
                            prNumber: prNumber,
                            includeLabels: !!policy?.labels?.length,
                        },
                        platformType,
                    );
            }

            const currentHeadSha =
                currentPullRequest?.head?.sha ||
                (currentPullRequest as any)?.headSha ||
                (currentPullRequest as any)?.head?.commit?.sha;

            if (currentHeadSha && currentHeadSha !== lastAnalyzedCommitSha) {
                this.logger.log({
                    message: `Skipping approval for PR#${prNumber} due to new commit since last reviewed commit`,
                    context: PullRequestApprovalCheckService.name,
                    metadata: {
                        organizationAndTeamData,
                        repository: {
                            id: repository?.id,
                            name: repository?.name,
                        },
                        prNumber,
                        lastAnalyzedCommitSha,
                        currentHeadSha,
                    },
                });

                return false;
            }

            if (policyActive) {
                if (
                    reviewedDecision?.reviewedBaseSha &&
                    currentPullRequest?.base?.sha !==
                        reviewedDecision.reviewedBaseSha
                ) {
                    await this.postConditionalApprovalReason(
                        codeManagementRequestData,
                        platformType,
                        {
                            kind: 'hold',
                            reason: 'The target branch changed after this PR was reviewed.',
                        },
                    );
                    return false;
                }
                // A conditional approval must have a saved successful review
                // and a live head. Do not infer either from a missing response.
                if (
                    !lastExecution ||
                    !lastAnalyzedCommitSha ||
                    !currentHeadSha ||
                    (policy?.labels?.length && !currentPullRequest?.labels)
                ) {
                    return false;
                }
                if (preloadedPullRequest && !preloadedPullRequest.base?.sha) {
                    await this.postConditionalApprovalReason(
                        codeManagementRequestData,
                        platformType,
                        {
                            kind: 'hold',
                            reason: 'The target branch commit could not be verified for the directory policy.',
                        },
                    );
                    return false;
                }
                if (partialErrorBlocksApproval) {
                    // The approval can succeed before publishing its explanation
                    // fails. Repair that comment only after verifying the host;
                    // a saved decision alone must never replay a partial review.
                    if (reviewedDecision?.kind === 'approve') {
                        const hostStatus = await runWithBoundedTimeout(
                            this.codeManagementService.getReviewStatusByPullRequest(
                                codeManagementRequestData,
                            ),
                            FINAL_PROVIDER_TIMEOUT_MS,
                            'approval provider-status lookup',
                        ).catch((error) => {
                            this.logger.warn({
                                message:
                                    'Could not verify approval for partial review reconciliation',
                                context: PullRequestApprovalCheckService.name,
                                error,
                                metadata: {
                                    organizationAndTeamData,
                                    repositoryId: repository?.id,
                                    prNumber,
                                },
                            });
                            return null;
                        });
                        if (hostStatus == null) return false;
                        if (hostStatus === PullRequestReviewState.APPROVED) {
                            await this.postConditionalApprovalReason(
                                codeManagementRequestData,
                                platformType,
                                reviewedDecision,
                            );
                            return false;
                        }
                    }
                    await this.postConditionalApprovalReason(
                        codeManagementRequestData,
                        platformType,
                        {
                            kind: 'hold',
                            reason:
                                reviewedDecision?.kind === 'hold'
                                    ? reviewedDecision.reason
                                    : 'The latest review did not complete successfully. A new successful review is required before automatic approval.',
                        },
                    );
                    return false;
                }
                if (policy.sensitivePaths?.length && !directoryChangedPaths) {
                    let files: Awaited<
                        ReturnType<
                            CodeManagementService['getFilesByPullRequestId']
                        >
                    >;
                    try {
                        files = await runWithBoundedTimeout(
                            this.codeManagementService.getFilesByPullRequestId(
                                {
                                    ...codeManagementRequestData,
                                    headSha: currentPullRequest?.head?.sha,
                                    baseSha: currentPullRequest?.base?.sha,
                                },
                                platformType,
                            ),
                            APPROVAL_FILES_TIMEOUT_MS,
                            'approval sensitive paths files',
                        );
                    } catch (error) {
                        this.logger.warn({
                            message:
                                'Could not load PR files for sensitive-path approval policy',
                            context: PullRequestApprovalCheckService.name,
                            error,
                            metadata: {
                                ...organizationAndTeamData,
                                repositoryId: repository?.id,
                                prNumber,
                                reviewedHead: currentHeadSha,
                                timeoutMs: APPROVAL_FILES_TIMEOUT_MS,
                            },
                        });
                        const unverified: ApprovalDecision = {
                            kind: 'hold',
                            reason: 'Changed files could not be verified for the sensitive-path policy. Automatic approval will be retried.',
                        };
                        await this.recordRecheck(lastExecution, unverified);
                        await this.postConditionalApprovalReason(
                            codeManagementRequestData,
                            platformType,
                            unverified,
                        );
                        return false;
                    }
                    if (
                        !files?.length ||
                        files.some((file) => !(file.filename ?? file.path))
                    ) {
                        const incomplete: ApprovalDecision = {
                            kind: 'hold',
                            reason: 'The Git provider returned an incomplete changed-file list for the sensitive-path policy. Automatic approval is on hold until the files can be verified.',
                        };
                        await this.recordRecheck(lastExecution, incomplete);
                        await this.postConditionalApprovalReason(
                            codeManagementRequestData,
                            platformType,
                            incomplete,
                        );
                        return false;
                    }
                    changedPaths = approvalPathsOf(files);
                }
                // A head approved while risk assessment was off keeps that
                // approval only if the host still shows it; asked only then.
                const approvedOnHost =
                    !!policy?.assessRisk &&
                    !lastExecution.dataExecution?.approvalRisk &&
                    reviewedDecision?.kind === 'approve' &&
                    (await runWithBoundedTimeout(
                        this.codeManagementService.getReviewStatusByPullRequest(
                            codeManagementRequestData,
                        ),
                        FINAL_PROVIDER_TIMEOUT_MS,
                        'approval provider-status lookup',
                    ).catch((error) => {
                        this.logger.warn({
                            message:
                                'Could not read whether the reviewed head is still approved',
                            context: PullRequestApprovalCheckService.name,
                            error,
                            metadata: {
                                organizationAndTeamData,
                                repositoryId: repository?.id,
                                prNumber,
                                reviewedHeadSha: lastAnalyzedCommitSha,
                                timeoutMs: FINAL_PROVIDER_TIMEOUT_MS,
                            },
                        });
                        return null;
                    })) === PullRequestReviewState.APPROVED;
                const reviewedHeadInput = {
                    approvalActive: true,
                    reviewedDecision,
                    approvedOnHost,
                    policy,
                    author:
                        currentPullRequest?.user?.login ??
                        (
                            currentPullRequest?.user as
                                { username?: string } | undefined
                        )?.username,
                    labels: currentPullRequest?.labels,
                    changedPaths,
                    reviewClean: true,
                    currentHeadSha,
                };
                // Scope, authors, labels and sensitive paths decide without
                // risk: a PR they hold costs no risk reassessment.
                if (needsSharedRisk && !approvedOnHost && policy?.assessRisk) {
                    const withoutRisk = evaluateReviewedHeadApproval({
                        ...reviewedHeadInput,
                        policy: { ...policy, assessRisk: false },
                    });
                    if (withoutRisk.kind !== 'approve') {
                        if (withoutRisk.kind === 'hold') {
                            await this.recordRecheck(
                                lastExecution,
                                withoutRisk,
                            );
                            await this.postConditionalApprovalReason(
                                codeManagementRequestData,
                                platformType,
                                withoutRisk,
                            );
                        }
                        return false;
                    }
                }
                const lookup: SharedRiskLookup =
                    needsSharedRisk && !approvedOnHost
                        ? await this.currentSharedRisk({
                              organizationAndTeamData,
                              repository,
                              prNumber,
                              pullRequest: currentPullRequest,
                              config: codeReviewConfig,
                              execution: lastExecution,
                          })
                        : { risk: lastExecution.dataExecution?.riskAssessment };
                if (lookup.deferred) return false;
                const sharedRisk = lookup.risk;
                if (needsSharedRisk && !approvedOnHost && !sharedRisk) {
                    await this.postConditionalApprovalReason(
                        codeManagementRequestData,
                        platformType,
                        { kind: 'hold', reason: SHARED_RISK_STALE_REASON },
                    );
                    return false;
                }
                const sharedVeto = sharedRisk
                    ? riskApprovalVeto(
                          codeReviewConfig?.riskAssessmentActive === true,
                          sharedRisk,
                          {
                              headSha: currentHeadSha,
                              baseSha: currentPullRequest?.base?.sha ?? '',
                              description: currentPullRequest ?? undefined,
                          },
                      )
                    : undefined;
                if (sharedVeto) {
                    const vetoed: ApprovalDecision = {
                        kind: 'hold',
                        reason: sharedVeto,
                    };
                    await this.recordRecheck(lastExecution, vetoed);
                    await this.postConditionalApprovalReason(
                        codeManagementRequestData,
                        platformType,
                        vetoed,
                    );
                    return false;
                }
                const decision = evaluateReviewedHeadApproval({
                    ...reviewedHeadInput,
                    risk: lastExecution.dataExecution?.approvalRisk,
                });
                conditionalDecision = decision;
                if (decision.kind !== 'approve') {
                    if (decision.kind === 'hold') {
                        await this.recordRecheck(lastExecution, decision);
                        await this.postConditionalApprovalReason(
                            codeManagementRequestData,
                            platformType,
                            decision,
                        );
                    }
                    this.logger.log({
                        message: `Holding cron approval for PR#${prNumber}: ${decision.reason}`,
                        context: PullRequestApprovalCheckService.name,
                    });
                    return false;
                }
                // A prior hold can become an approval only after another
                // review confirms that the now-changed policy is safe, or when
                // risk held it and this head, assessed again, is now low.
                if (
                    allowNoComments &&
                    reviewedDecision?.kind === 'hold' &&
                    !riskHoldCleared(reviewedDecision, sharedRisk)
                ) {
                    return false;
                }
            }
        }

        try {
            let reviewComments: any[];

            if (platformType === PlatformType.GITHUB) {
                reviewComments =
                    await this.codeManagementService.getPullRequestReviewThreads(
                        codeManagementRequestData,
                        PlatformType.GITHUB,
                    );
            } else {
                reviewComments =
                    await this.codeManagementService.getPullRequestReviewComments(
                        codeManagementRequestData,
                        platformType,
                    );
            }

            this.logger.log({
                message: `Review comments found for PR#${prNumber}`,
                context: PullRequestApprovalCheckService.name,
                metadata: {
                    reviewComments: reviewComments?.length,
                    organizationAndTeamData,
                    prNumber,
                    repository: {
                        name: repository?.name,
                        id: repository?.id,
                    },
                },
            });

            if (platformType === PlatformType.AZURE_REPOS) {
                reviewComments = reviewComments?.filter(
                    (comment) =>
                        comment?.commentType ===
                        AzureRepoCommentTypeString.CODE,
                );
            }

            // A finding the implementation check marked implemented is
            // closed, thread open or not (as in the named-policy hold).
            const delivered = (pr?.suggestions ?? []).filter(
                (s) => s?.comment?.id,
            );
            const deliveredCommentIds = new Set(
                delivered
                    .filter(
                        (s) =>
                            !resolvesSuggestionThread(
                                normalizeImplementationStatus(
                                    s.implementationStatus,
                                ),
                            ),
                    )
                    .map((s) => String(s.comment.id)),
            );
            // Every delivered finding was implemented: none is left to resolve,
            // so what the host lists does not matter.
            const everyFindingImplemented =
                delivered.length > 0 && deliveredCommentIds.size === 0;

            if (
                (!reviewComments || reviewComments.length < 1) &&
                !allowNoComments &&
                !everyFindingImplemented
            ) {
                return false;
            }
            reviewComments ??= [];

            if (pr?.suggestions && pr?.suggestions?.length > 0) {
                reviewComments = reviewComments.filter((comment) => {
                    const commentId = comment
                        ? hostCommentKey(comment, platformType)
                        : undefined;

                    return !!commentId && deliveredCommentIds.has(commentId);
                });

                this.logger.log({
                    message: `Filtered review comments by delivered suggestions for PR#${prNumber}`,
                    context: PullRequestApprovalCheckService.name,
                    metadata: {
                        totalDeliveredSuggestions: pr?.suggestions?.length,
                        implementedFindings:
                            delivered.length - deliveredCommentIds.size,
                        filteredReviewComments: reviewComments.length,
                        organizationAndTeamData,
                        prNumber,
                        repository: {
                            name: repository?.name,
                            id: repository?.id,
                        },
                    },
                });

                // A finding the host does not list counts as open, as in the
                // named-policy hold: a short page must not read as resolved.
                const listedCommentIds = new Set(
                    reviewComments.map((comment) =>
                        hostCommentKey(comment, platformType),
                    ),
                );
                const unlistedFindings = [...deliveredCommentIds].filter(
                    (id) => !listedCommentIds.has(id),
                );
                if (unlistedFindings.length > 0) {
                    this.logger.log({
                        message: `Open findings missing from the host's review comments for PR#${prNumber}; not approving`,
                        context: PullRequestApprovalCheckService.name,
                        metadata: {
                            unlistedFindings: unlistedFindings.length,
                            openFindings: deliveredCommentIds.size,
                            listedFindings: reviewComments.length,
                            platformType,
                            organizationAndTeamData,
                            prNumber,
                            repository: {
                                name: repository?.name,
                                id: repository?.id,
                            },
                        },
                    });
                    return false;
                }

                if (
                    (!reviewComments || reviewComments?.length < 1) &&
                    !everyFindingImplemented
                ) {
                    return false;
                }
            }

            const pullRequestMessagesConfig =
                await this.setPullRequestMessagesConfig(
                    repository,
                    organizationAndTeamData,
                    codeReviewConfig,
                );

            if (pullRequestMessagesConfig) {
                const startMessageContent =
                    pullRequestMessagesConfig?.startReviewMessage?.content;
                const endMessageContent =
                    pullRequestMessagesConfig?.endReviewMessage?.content;

                if (startMessageContent || endMessageContent) {
                    reviewComments = reviewComments?.filter((comment) => {
                        if (!comment?.body) {
                            return true;
                        }

                        const isStartMessage =
                            startMessageContent &&
                            comment.body === startMessageContent;
                        const isEndMessage =
                            endMessageContent &&
                            comment.body === endMessageContent;

                        return !isStartMessage && !isEndMessage;
                    });
                }
            }

            if (
                reviewComments.length < 1 &&
                !allowNoComments &&
                !everyFindingImplemented
            ) {
                return false;
            }

            const isEveryReviewCommentResolved = reviewComments?.every(
                (reviewComment) => reviewComment?.isResolved,
            );

            if (isEveryReviewCommentResolved) {
                const hasInProgressReview =
                    await this.hasInProgressReviewExecution({
                        teamAutomationId,
                        pullRequestNumber: prNumber,
                        repositoryId: repository?.id,
                    });

                if (hasInProgressReview) {
                    this.logger.log({
                        message:
                            'Skipping approval due to in-progress review execution in final check',
                        context: PullRequestApprovalCheckService.name,
                        metadata: {
                            organizationAndTeamData,
                            prNumber,
                            repository: {
                                name: repository?.name,
                                id: repository?.id,
                            },
                            teamAutomationId,
                        },
                    });
                    return false;
                }

                this.logger.log({
                    message: `Is every review comment resolved for PR#${prNumber}`,
                    context: PullRequestApprovalCheckService.name,
                    metadata: {
                        isEveryReviewCommentResolved,
                        organizationAndTeamData,
                        prNumber,
                        repository: {
                            name: repository?.name,
                            id: repository?.id,
                        },
                    },
                });

                if (conditionalDecision) {
                    const before = await runWithBoundedTimeout(
                        this.codeManagementService.getReviewStatusByPullRequest(
                            codeManagementRequestData,
                        ),
                        FINAL_PROVIDER_TIMEOUT_MS,
                        'approval provider-status lookup',
                    );
                    if (before == null) {
                        this.logger.warn({
                            message: 'Approval provider status unavailable',
                            context: PullRequestApprovalCheckService.name,
                            metadata: {
                                organizationAndTeamData,
                                repositoryId: repository?.id,
                                prNumber,
                                timeoutMs: FINAL_PROVIDER_TIMEOUT_MS,
                            },
                        });
                        return false;
                    }
                    if (before === PullRequestReviewState.APPROVED) {
                        // Approval may have succeeded while its reason comment
                        // failed. Retry the idempotent comment on later passes.
                        await this.postConditionalApprovalReason(
                            codeManagementRequestData,
                            platformType,
                            conditionalDecision,
                        );
                        return false;
                    }
                    // Comments and provider status checks can take time. A new
                    // commit or a removed scope label invalidates the decision
                    // made at the start of this cron pass.
                    const latestPullRequest = await runWithBoundedTimeout(
                        this.codeManagementService.getPullRequest(
                            {
                                ...codeManagementRequestData,
                                includeLabels: !!policy?.labels?.length,
                            },
                            platformType,
                        ),
                        FINAL_PROVIDER_TIMEOUT_MS,
                        'approval final PR refresh',
                    );
                    const latestHeadSha =
                        latestPullRequest?.head?.sha ||
                        (latestPullRequest as any)?.headSha ||
                        (latestPullRequest as any)?.head?.commit?.sha;
                    const directoryPolicyBaseSha =
                        reviewedDecision?.reviewedBaseSha ??
                        preloadedPullRequest?.base?.sha;
                    const directoryBaseChanged =
                        (!!preloadedPullRequest ||
                            !!reviewedDecision?.reviewedBaseSha) &&
                        (!directoryPolicyBaseSha ||
                            latestPullRequest?.base?.sha !==
                                directoryPolicyBaseSha);
                    if (
                        !latestHeadSha ||
                        latestHeadSha !== lastAnalyzedCommitSha ||
                        directoryBaseChanged ||
                        (policy?.labels?.length && !latestPullRequest?.labels)
                    ) {
                        if (directoryBaseChanged) {
                            await this.postConditionalApprovalReason(
                                codeManagementRequestData,
                                platformType,
                                {
                                    kind: 'hold',
                                    reason: 'The target branch changed while the directory policy was checked. Approval will be reconsidered on the next pass.',
                                },
                            );
                        }
                        return false;
                    }
                    const lookup: SharedRiskLookup = needsSharedRisk
                        ? await this.currentSharedRisk({
                              organizationAndTeamData,
                              repository,
                              prNumber,
                              pullRequest: latestPullRequest,
                              config: codeReviewConfig,
                              execution: lastExecution,
                          })
                        : {};
                    // An assessment made here ran after the head was read for
                    // the last time: it is stored, and the next pass approves
                    // after checking the head again.
                    if (lookup.deferred || lookup.reassessed) return false;
                    const sharedRisk = lookup.risk;
                    if (needsSharedRisk && !sharedRisk) {
                        await this.postConditionalApprovalReason(
                            codeManagementRequestData,
                            platformType,
                            { kind: 'hold', reason: SHARED_RISK_STALE_REASON },
                        );
                        return false;
                    }
                    // As on the other paths: the hold names the shared result,
                    // never the model's own rationale.
                    const sharedVeto = sharedRisk
                        ? riskApprovalVeto(true, sharedRisk, {
                              headSha: latestHeadSha,
                              baseSha: latestPullRequest?.base?.sha ?? '',
                              description: latestPullRequest ?? undefined,
                          })
                        : undefined;
                    if (sharedVeto) {
                        const vetoed: ApprovalDecision = {
                            kind: 'hold',
                            reason: sharedVeto,
                        };
                        await this.recordRecheck(lastExecution, vetoed);
                        await this.postConditionalApprovalReason(
                            codeManagementRequestData,
                            platformType,
                            vetoed,
                        );
                        return false;
                    }
                    conditionalDecision = {
                        ...evaluateReviewedHeadApproval({
                            approvalActive: true,
                            reviewedDecision,
                            policy,
                            author: latestPullRequest?.user?.login,
                            labels: latestPullRequest?.labels,
                            changedPaths,
                            reviewClean: true,
                            risk: lastExecution?.dataExecution?.approvalRisk,
                            currentHeadSha: latestHeadSha,
                        }),
                        reviewedHeadSha: latestHeadSha,
                        reviewedBaseSha: latestPullRequest?.base?.sha,
                        reviewedMetadataKey:
                            approvalPrMetadataKey(latestPullRequest),
                    };
                    if (conditionalDecision.kind !== 'approve') {
                        if (conditionalDecision.kind === 'hold') {
                            await this.recordRecheck(
                                lastExecution,
                                conditionalDecision,
                            );
                            await this.postConditionalApprovalReason(
                                codeManagementRequestData,
                                platformType,
                                conditionalDecision,
                            );
                        }
                        return false;
                    }
                }

                const approvalAttemptAt = new Date().toISOString();
                await this.codeManagementService.checkIfPullRequestShouldBeApproved(
                    {
                        organizationAndTeamData,
                        prNumber,
                        repository: {
                            name: repository?.name,
                            id: repository?.id,
                        },
                    },
                    platformType,
                );
                if (conditionalDecision?.kind === 'approve') {
                    const after =
                        await this.codeManagementService.getReviewStatusByPullRequest(
                            codeManagementRequestData,
                        );
                    if (after !== PullRequestReviewState.APPROVED) {
                        return false;
                    }
                    await this.recordRecheck(
                        lastExecution,
                        conditionalDecision,
                    );
                    await this.postConditionalApprovalReason(
                        codeManagementRequestData,
                        platformType,
                        conditionalDecision,
                        undefined,
                        approvalAttemptAt,
                    );
                } else if (
                    // Already recorded on an earlier pass: no second status lookup.
                    lastExecution?.dataExecution?.approvalRecheck?.kind !==
                        'approve' &&
                    (await this.codeManagementService.getReviewStatusByPullRequest(
                        codeManagementRequestData,
                    )) === PullRequestReviewState.APPROVED
                ) {
                    // Approved with no policy: every review thread is resolved.
                    // Recorded only once the provider shows the approval: several
                    // providers swallow a refused approval and return nothing.
                    await this.recordRecheck(lastExecution, {
                        kind: 'approve',
                        reason: 'Approved after every review thread was resolved.',
                    });
                }
                return true;
            }
        } catch (error) {
            this.logger.error({
                message: 'Error in shouldApprovePR',
                context: PullRequestApprovalCheckService.name,
                metadata: {
                    organizationAndTeamData,
                    platformType,
                    prNumber: pr.number,
                    repository: {
                        name: repository?.name,
                        id: repository?.id,
                    },
                },
                error,
            });

            return false;
        }
    }

    /**
     * Keeps the decision this check reached on the run it judged, beside the
     * review's own `approvalDecision` (which stays as the review stored it), so
     * the app shows what the PR comment and the provider carry now. Written only
     * when it differs from what is stored: a hold repeated every pass must not
     * rewrite the run (and move its `updatedAt`).
     */
    private async recordRecheck(
        execution: { uuid?: string; dataExecution?: any } | null | undefined,
        decision: ApprovalDecision,
    ): Promise<void> {
        if (!execution?.uuid) return;
        // A skipped run may have stored no data at all.
        const data = (execution.dataExecution ??= {});
        const previous = data.approvalRecheck;
        // A hold that replaces an approval, the check's or the review's own,
        // keeps where Kody approved: the approval restore reads it after a
        // push (#3101).
        const lastApproved =
            decision.kind === 'approve' ? undefined : lastKodyApproval(data);
        // Through JSON, so what is compared is what the database stores.
        const next = JSON.parse(
            JSON.stringify({
                lastApproved,
                kind: decision.kind,
                reason: decision.reason,
                matchedPolicy: decision.matchedPolicy,
                heldBy: decision.heldBy,
                requiresHumanApproval: decision.requiresHumanApproval,
                // What the verdict was reached on: a changed PR or policy
                // refreshes the stored justification even when the verdict
                // stays the same.
                reviewedHeadSha: decision.reviewedHeadSha,
                reviewedBaseSha: decision.reviewedBaseSha,
                reviewedMetadataKey: decision.reviewedMetadataKey,
                policies: decision.policies,
            }),
        );
        const { decidedAt: _decidedAt, ...stored } = data.approvalRecheck ?? {};
        // The model words an "insufficient-context" justification differently
        // on every pass: the verdict is what decides whether to rewrite.
        if (
            data.approvalRecheck &&
            isDeepStrictEqual(
                withRationalePresence(stored),
                withRationalePresence(next),
            )
        )
            return;
        try {
            data.approvalRecheck = {
                ...next,
                decidedAt: new Date().toISOString(),
            };
            await this.automationExecutionService.update(
                { uuid: execution.uuid },
                { dataExecution: data },
            );
        } catch (error) {
            this.logger.warn({
                message: 'Could not record the approval re-check',
                context: PullRequestApprovalCheckService.name,
                error,
            });
        }
    }

    private async postConditionalApprovalReason(
        request: {
            organizationAndTeamData: OrganizationAndTeamData;
            repository: { id: string; name: string };
            prNumber: number;
            teamAutomationId?: string;
        },
        platformType: PlatformType,
        decision: ApprovalDecision,
        expectedFailure?: IApprovalReasonDeliveryFailure,
        publicationAttemptAt?: string,
    ): Promise<void> {
        // A hold is recomputed on every run, so a late one waits for the next.
        // An approval's reason is not: it is always posted.
        if (
            decision.kind !== 'approve' &&
            Date.now() >= this.pass.reasonWriteDeadline
        ) {
            return;
        }
        const occurredAt = publicationAttemptAt ?? new Date().toISOString();
        const guard = {
            notAfter: occurredAt,
            ...(expectedFailure ? { expectedFailure } : {}),
        };
        let operation = 'getAllCommentsInPullRequest';
        try {
            const body = formatApprovalReasonComment(
                decision.kind === 'approve' ? 'approve' : 'hold',
                decision.reason,
            );
            // The lookup is only for keeping one reason comment current. A
            // timed-out read may finish later, but cannot post a comment: the
            // write happens only after this bounded await resolves.
            const comments = await runWithBoundedTimeout(
                this.codeManagementService.getAllCommentsInPullRequest(
                    { ...request, failOnError: true },
                    platformType,
                ),
                APPROVAL_REASON_LOOKUP_TIMEOUT_MS,
                'conditional approval comment lookup',
            );
            if (!Array.isArray(comments)) {
                throw new Error(
                    'Conditional approval comment lookup returned no result',
                );
            }
            const existing = comments?.find(isApprovalReasonComment);
            const commentId = [
                existing?.id,
                existing?.commentId,
                existing?.note_id,
            ].find(
                (candidate): candidate is number =>
                    typeof candidate === 'number',
            );
            if (typeof commentId === 'number') {
                const previous =
                    existing?.body ?? existing?.note ?? existing?.content;
                if (previous !== body) {
                    operation = 'updateIssueComment';
                    const updatedComment = await runWithBoundedTimeout(
                        this.codeManagementService.updateIssueComment(
                            {
                                ...request,
                                body,
                                commentId,
                                noteId: commentId,
                                threadId: existing?.threadId,
                            },
                            platformType,
                        ),
                        APPROVAL_REASON_WRITE_TIMEOUT_MS,
                        'conditional approval comment update',
                    );
                    if (updatedComment === null) {
                        throw new Error(
                            'Conditional approval comment update returned null',
                        );
                    }
                }
            } else {
                operation = 'createIssueComment';
                const createdComment = await runWithBoundedTimeout(
                    this.codeManagementService.createIssueComment(
                        { ...request, body },
                        platformType,
                    ),
                    APPROVAL_REASON_WRITE_TIMEOUT_MS,
                    'conditional approval comment create',
                );
                if (createdComment === null) {
                    throw new Error(
                        'Conditional approval comment create returned null',
                    );
                }
            }
            await this.recordApprovalReasonDelivery(request, null, guard);
            await this.recordDeliveredNote(request, decision);
        } catch (error) {
            this.logger.warn({
                message: 'Could not post conditional approval reason',
                context: PullRequestApprovalCheckService.name,
                error,
                metadata: {
                    organizationAndTeamData: request.organizationAndTeamData,
                    repositoryId: request.repository.id,
                    prNumber: request.prNumber,
                    operation,
                    lookupTimeoutMs: APPROVAL_REASON_LOOKUP_TIMEOUT_MS,
                    writeTimeoutMs: APPROVAL_REASON_WRITE_TIMEOUT_MS,
                },
            });
            await this.recordApprovalReasonDelivery(
                request,
                {
                    decision: decision.kind === 'approve' ? 'approve' : 'hold',
                    reason: decision.reason,
                    occurredAt: expectedFailure?.occurredAt ?? occurredAt,
                    ...(decision.kind === 'approve' &&
                    decision.reviewedHeadSha &&
                    decision.reviewedBaseSha
                        ? {
                              reviewedHeadSha: decision.reviewedHeadSha,
                              reviewedBaseSha: decision.reviewedBaseSha,
                          }
                        : {}),
                },
                guard,
            );
        }
    }

    /**
     * The comment now says this, so the PR page and the list must too: they
     * read the newest finished run's decision. Every note the check posts
     * passes through here, so none can leave the stored decision behind. The
     * write is a no-op when that run already holds the same decision.
     */
    private async recordDeliveredNote(
        request: {
            organizationAndTeamData: OrganizationAndTeamData;
            repository: { id: string; name: string };
            prNumber: number;
            teamAutomationId?: string;
        },
        decision: ApprovalDecision,
    ): Promise<void> {
        if (!request.teamAutomationId) return;
        try {
            const latest =
                await this.automationExecutionService.findLatestExecutionByFilters(
                    {
                        teamAutomation: { uuid: request.teamAutomationId },
                        pullRequestNumber: request.prNumber,
                        repositoryId: request.repository.id,
                    },
                );
            if (
                !latest ||
                latest.status === AutomationStatus.PENDING ||
                latest.status === AutomationStatus.IN_PROGRESS
            )
                return;
            if (decision.kind === 'hold') {
                // Holds written before the approval gates (changed-file
                // lookup, missing head, settings) say nothing about an
                // approval that already stands, and a run that never decided
                // belongs to a repo where automatic approval is off: the
                // note stays a comment, it must not become a badge.
                const data = latest.dataExecution as any;
                if (!data?.approvalDecision && !data?.approvalRecheck) return;
                const status = await runWithBoundedTimeout(
                    this.codeManagementService.getReviewStatusByPullRequest(
                        request,
                    ),
                    FINAL_PROVIDER_TIMEOUT_MS,
                    'approval status before recording a hold',
                );
                // GitLab, Azure, Bitbucket and Forgejo return null when the
                // read fails (a 429 on the same call that just failed), so an
                // unknown status is not proof that nothing is approved.
                if (
                    status == null ||
                    status === PullRequestReviewState.APPROVED
                )
                    return;
            }
            await this.recordRecheck(latest, decision);
        } catch (error) {
            this.logger.warn({
                message: 'Could not record the approval note on the run',
                context: PullRequestApprovalCheckService.name,
                error,
                metadata: {
                    repositoryId: request.repository.id,
                    prNumber: request.prNumber,
                },
            });
        }
    }

    private async recordApprovalReasonDelivery(
        request: {
            organizationAndTeamData: OrganizationAndTeamData;
            repository: { id: string; name: string };
            prNumber: number;
        },
        failure: IApprovalReasonDeliveryFailure | null,
        guard?: ApprovalReasonDeliveryGuard,
    ): Promise<void> {
        let organizationAndTeamData: OrganizationAndTeamData | undefined;
        let repositoryId: string | undefined;
        let prNumber: number | undefined;
        try {
            organizationAndTeamData = request.organizationAndTeamData;
            repositoryId = request.repository.id;
            prNumber = request.prNumber;
            const persisted =
                await this.pullRequestService.setApprovalReasonDeliveryFailure(
                    organizationAndTeamData.organizationId,
                    repositoryId,
                    prNumber,
                    failure,
                    guard,
                );
            if (!persisted) {
                this.logger.warn({
                    message:
                        'Approval reason delivery status was not changed: PR missing or notice superseded',
                    context: PullRequestApprovalCheckService.name,
                    metadata: {
                        organizationAndTeamData,
                        repositoryId,
                        prNumber,
                    },
                });
            }
        } catch (error) {
            this.logger.error({
                message:
                    'Could not persist conditional approval delivery status',
                context: PullRequestApprovalCheckService.name,
                error,
                metadata: {
                    organizationAndTeamData,
                    repositoryId,
                    prNumber,
                },
            });
        }
    }

    private async hasInProgressReviewExecution({
        teamAutomationId,
        pullRequestNumber,
        repositoryId,
    }: {
        teamAutomationId: string;
        pullRequestNumber: number;
        repositoryId?: string;
    }): Promise<boolean> {
        if (!teamAutomationId || typeof pullRequestNumber !== 'number') {
            return false;
        }

        const inProgressExecutions = await this.automationExecutionService.find(
            {
                teamAutomation: { uuid: teamAutomationId },
                pullRequestNumber,
                ...(repositoryId ? { repositoryId } : {}),
                status: AutomationStatus.IN_PROGRESS,
            },
        );

        return (
            Array.isArray(inProgressExecutions) &&
            inProgressExecutions.length > 0
        );
    }

    private getLastAnalyzedCommitSha(lastAnalyzedCommit?: any): string | null {
        if (!lastAnalyzedCommit) {
            return null;
        }

        if (typeof lastAnalyzedCommit === 'string') {
            return lastAnalyzedCommit;
        }

        if (typeof lastAnalyzedCommit === 'object') {
            if (lastAnalyzedCommit.sha) {
                return lastAnalyzedCommit.sha;
            }
            if (lastAnalyzedCommit.commitSha) {
                return lastAnalyzedCommit.commitSha;
            }
            if (lastAnalyzedCommit.commit?.sha) {
                return lastAnalyzedCommit.commit.sha;
            }
        }

        return null;
    }

    private async setPullRequestMessagesConfig(
        repository: {
            id: string;
            name: string;
        },
        organizationAndTeamData: OrganizationAndTeamData,
        codeReviewConfig?: CodeReviewConfig,
    ): Promise<IPullRequestMessages | null> {
        if (!repository?.id || !organizationAndTeamData?.organizationId) {
            this.logger.warn({
                message:
                    'Missing required data for pull request messages config',
                context: PullRequestApprovalCheckService.name,
                metadata: {
                    hasRepositoryId: !!repository?.id,
                    hasOrganizationId:
                        !!organizationAndTeamData?.organizationId,
                },
            });
            return null;
        }

        const repositoryId = repository.id;
        const organizationId = organizationAndTeamData.organizationId;
        const directoryId = codeReviewConfig?.directoryId;
        const configLevel = codeReviewConfig?.configLevel;

        // Generate cache key based on lookup hierarchy
        const cacheKey = `${organizationId}:${repositoryId}:${directoryId || 'null'}:${configLevel || 'null'}`;

        // Check cache first
        if (this.pass.pullRequestMessages.has(cacheKey)) {
            return this.pass.pullRequestMessages.get(cacheKey);
        }

        let pullRequestMessagesConfig = null;

        // Hierarchical fallback: DIRECTORY → REPOSITORY → GLOBAL
        if (configLevel === ConfigLevel.DIRECTORY) {
            if (!directoryId) {
                this.logger.warn({
                    message:
                        'Directory configLevel missing directoryId, skipping DIRECTORY lookup',
                    context: PullRequestApprovalCheckService.name,
                    metadata: { repositoryId, organizationId },
                });
            } else {
                pullRequestMessagesConfig =
                    await this.pullRequestMessagesService.findOne({
                        organizationId,
                        repositoryId,
                        directoryId,
                        configLevel: ConfigLevel.DIRECTORY,
                    });
            }
        }

        if (!pullRequestMessagesConfig) {
            pullRequestMessagesConfig =
                await this.pullRequestMessagesService.findOne({
                    organizationId,
                    repositoryId,
                    configLevel: ConfigLevel.REPOSITORY,
                });
        }

        if (!pullRequestMessagesConfig) {
            pullRequestMessagesConfig =
                await this.pullRequestMessagesService.findOne({
                    organizationId,
                    configLevel: ConfigLevel.GLOBAL,
                });
        }

        // Store in cache (even if null)
        this.pass.pullRequestMessages.set(cacheKey, pullRequestMessagesConfig);

        return pullRequestMessagesConfig;
    }
}
