import { CloneParamsResolverService } from '../services/clone-params-resolver.service';
import { createLogger } from '@libs/core/log/logger';
import { Inject, Injectable, Optional } from '@nestjs/common';
import { FeatureGateService } from '@libs/feature-gate';
import {
    IOrganizationService,
    ORGANIZATION_SERVICE_TOKEN,
} from '@libs/organization/domain/organization/contracts/organization.service.contract';
import type { SandboxInstance } from '@libs/sandbox/domain/contracts/sandbox.provider';
import { findFixedEgressIpUnavailable } from '@libs/sandbox/domain/egress-plan';
import { isRepositoryAccessFailure } from '@libs/sandbox/domain/repository-access-failure';
import {
    CustomAgentCliProvisioning,
    planRuntimeCliInstalls,
    provisionCustomAgentClis,
} from '@libs/code-review/infrastructure/agents/custom-agent-cli/custom-agent-cli.provisioner';
import {
    ignoredFilesForCustomAgents,
    selectCustomAgents,
} from '@libs/code-review/infrastructure/agents/custom-agents/custom-agent-scope';

import {
    ISandboxLeaseManager,
    SANDBOX_LEASE_MANAGER_TOKEN,
    SandboxCircuitOpenError,
    SandboxCapacityTimeoutError,
    SandboxWaitAbortedError,
    SandboxInvalidatedError,
} from '@libs/sandbox/domain/contracts/sandbox-lease-manager.contract';
import { BasePipelineStage } from '@libs/core/infrastructure/pipeline/abstracts/base-stage.abstract';
import { StageVisibility } from '@libs/core/infrastructure/pipeline/enums/stage-visibility.enum';
import { CodeReviewPipelineContext } from '../context/code-review-pipeline.context';
import { CliReviewPipelineContext } from '@libs/cli-review/pipeline/context/cli-review-pipeline.context';
import { ULTRA_RUN_LEASE_TTL_MS } from '@libs/ee/ultra-review/ultra-review.executor';

/**
 * After the review's last read of the checkout, only keep the sandbox warm for
 * 30 seconds. Either `@kody` arrives in a hot window (likely seconds after the
 * review comment lands) — and benefits from warm-resume — or the user takes
 * their time and comes back well past the lease TTL anyway, where cold-start
 * is unavoidable.
 * The sandbox keeps running, and billing, through the window, so 30s rather
 * than the default 5 min. (A paused E2B sandbox bills no compute and holds no
 * concurrent slot; this window is spent running, not paused.)
 */
const REVIEW_IDLE_TIMEOUT_MS = 30_000;

/** Why there is no sandbox when the Git host refused the integration. */
const REPOSITORY_ACCESS_DETAIL =
    "The Git host refused Kodus's credentials for this repository: check that the Git integration is still connected and can read this repository.";

/**
 * Creates and stores a sandbox instance in the pipeline context.
 *
 * Extracted from CollectCrossFileContextStage so that the sandbox can be
 * shared across multiple downstream stages (agent review, safeguard, etc.)
 * without coupling sandbox lifecycle to cross-file context collection.
 *
 * After plan 01-04: delegates to SandboxLeaseManager instead of calling
 * ISandboxProvider directly. Cleanup closes the lease (release) rather than
 * killing the sandbox — enabling E2B pause/resume across reviews of the same PR.
 */
@Injectable()
export class CreateSandboxStage extends BasePipelineStage<CodeReviewPipelineContext> {
    readonly stageName = 'CreateSandboxStage';
    readonly label = 'Preparing Sandbox';
    readonly visibility = StageVisibility.SECONDARY;

    private readonly logger = createLogger(CreateSandboxStage.name);

    constructor(
        @Inject(SANDBOX_LEASE_MANAGER_TOKEN)
        private readonly leaseManager: ISandboxLeaseManager,
        private readonly cloneParamsResolver: CloneParamsResolverService,
        // Optional so specs that build the stage by hand keep compiling;
        // without them no team CLI is installed.
        @Optional()
        private readonly featureGate?: FeatureGateService,
        @Optional()
        @Inject(ORGANIZATION_SERVICE_TOKEN)
        private readonly organizationService?: IOrganizationService,
    ) {
        super();
    }

    protected async executeStage(
        context: CodeReviewPipelineContext,
    ): Promise<CodeReviewPipelineContext> {
        // Skip if sandbox already exists (e.g. created by CollectCrossFileContext in v2)
        if (context.sandboxHandle) {
            this.logger.log({
                message: 'Sandbox already exists in context, skipping creation',
                context: this.stageName,
            });
            return context;
        }

        const isCliMode = context.origin === 'cli';
        const cliContext = isCliMode
            ? (context as unknown as CliReviewPipelineContext)
            : undefined;
        const label = isCliMode
            ? `branch ${cliContext?.gitContext?.branch ?? 'unknown'}`
            : `PR#${context?.pullRequest?.number}`;

        // Trial mode: we still try to spin a sandbox so the agent can use
        // tools instead of falling back to single-shot self-contained mode.
        // For public repos this works with no auth at all; for private
        // repos the user can pass a personal access token via
        // `--github-pat`. If the clone fails (no auth + private), the
        // catch block below logs and falls through to self-contained
        // mode — same UX as before, just opt-in upgraded for public repos.

        // Guard: skip if no changed files, counting the ignored ones a custom
        // agent still reviews (#2172)
        if (
            !context?.changedFiles?.length &&
            !ignoredFilesForCustomAgents(context, context?.ignoredFileChanges)
                .length
        ) {
            this.logger.log({
                message: `Skipping sandbox creation: no changed files for ${label}`,
                context: this.stageName,
            });
            return context;
        }

        // Guard (CLI): skip if no git remote available
        if (isCliMode && !cliContext?.gitContext?.remote) {
            this.logger.log({
                message: `Skipping sandbox creation: no git remote in CLI context`,
                context: this.stageName,
            });
            return context;
        }

        // Build a stable per-PR key for lease coordination.
        // CLI mode uses branch name instead of PR number.
        const prKey = isCliMode
            ? `${context.organizationAndTeamData?.organizationId}:${context.repository?.id}:cli:${cliContext?.gitContext?.branch ?? 'unknown'}`
            : `${context.organizationAndTeamData?.organizationId}:${context.repository?.id}:${context.pullRequest?.number}`;

        try {
            const cloneInfo = await this.cloneParamsResolver.resolve(
                context,
                cliContext,
            );
            if (!cloneInfo) {
                this.logger.warn({
                    message: `resolveCloneParams returned null for ${label}`,
                    context: this.stageName,
                });
                return context;
            }

            this.logger.log({
                message: `Acquiring sandbox lease for ${label}`,
                context: this.stageName,
                metadata: {
                    prKey,
                    cloneUrl: cloneInfo.url,
                    platform: cloneInfo.platform,
                    branch: cloneInfo.branch,
                    prNumber: cloneInfo.prNumber,
                    hasAuthToken: !!cloneInfo.authToken,
                },
            });

            // The lease manager owns retry+backoff for the underlying provider
            // call (one retry, none on timeouts) and a circuit breaker that
            // fails fast while sandbox infra is degraded. If acquire() throws
            // here the review continues self-contained.
            // An Ultra review's Kody Rules run as long as its models do.
            const { sandbox, leaseId } = await this.leaseManager.acquire(
                prKey,
                'review',
                context.ultra ? ULTRA_RUN_LEASE_TTL_MS : undefined,
                {
                    cloneUrl: cloneInfo.url,
                    authToken: cloneInfo.authToken,
                    authUsername: cloneInfo.authUsername,
                    branch: cloneInfo.branch,
                    baseBranch: cloneInfo.baseBranch,
                    prNumber: cloneInfo.prNumber,
                    platform: cloneInfo.platform,
                    checkoutSha: cloneInfo.checkoutSha,
                    unifiedDiff: cliContext?.cliRawDiff,
                    sandboxMetadata: { stage: 'review' },
                    // Only the Kody Runtime sandbox uses it: it installs these
                    // before its egress seal (it has no root and no network after).
                    ...(isCliMode ? {} : this.runtimeCliInstalls(context)),
                    organizationId:
                        context.organizationAndTeamData?.organizationId,
                    teamId: context.organizationAndTeamData?.teamId,
                },
                // A review waits for capacity as long as its job lives
                { signal: context.parentSignal },
            );

            // Override cleanup so it releases the lease (pause) rather than
            // killing the sandbox. 30s idle window — see
            // REVIEW_IDLE_TIMEOUT_MS rationale. Releases once: AgentReviewStage
            // releases after its last read of the checkout (#2628), an Ultra
            // review after its last run, and the observer's call at pipeline
            // end is the fallback for a review that never got there. Every
            // call shares that one release and its outcome. A failed one is
            // not retried: release() is not idempotent (the lease count is a
            // plain decrement), so a retry could take a co-holder's count; the
            // lease TTL reaper frees it.
            let release: Promise<void> | undefined;
            sandbox.cleanup = () =>
                (release ??= this.leaseManager.release(leaseId, {
                    idleMs: REVIEW_IDLE_TIMEOUT_MS,
                }));

            this.logger.log({
                message: `Sandbox lease acquired for ${label} (type=${sandbox.type}, baseBranch=${sandbox.baseBranch || 'none'})`,
                context: this.stageName,
                metadata: {
                    sandboxType: sandbox.type,
                    baseBranch: sandbox.baseBranch,
                    leaseId,
                },
            });

            // A Kodus CLI review reads local changes the sandbox does not
            // hold (it checks out the pushed branch), so a CLI there would
            // report on other code. Not run; the review says so.
            const customAgentClis = await this.provisionCustomAgentClis(
                context,
                sandbox,
                isCliMode
                    ? 'not run on Kodus CLI reviews: the sandbox holds the pushed branch, not the local changes'
                    : undefined,
            );

            return this.updateContext(context, (draft) => {
                draft.sandboxHandle = sandbox;
                if (customAgentClis) draft.customAgentClis = customAgentClis;
                draft.getFreshCloneParams = async () => {
                    const freshCloneInfo =
                        await this.cloneParamsResolver.resolve(
                            context,
                            cliContext,
                        );
                    if (!freshCloneInfo) {
                        throw new Error(
                            'Failed to resolve fresh clone parameters',
                        );
                    }
                    return {
                        cloneUrl: freshCloneInfo.url,
                        authToken: freshCloneInfo.authToken,
                        authUsername: freshCloneInfo.authUsername,
                        branch: freshCloneInfo.branch,
                        baseBranch: freshCloneInfo.baseBranch,
                        prNumber: freshCloneInfo.prNumber,
                        platform: freshCloneInfo.platform,
                        checkoutSha: freshCloneInfo.checkoutSha,
                        unifiedDiff: cliContext?.cliRawDiff,
                        sandboxMetadata: { stage: 'agent-review-renewed' },
                        organizationId:
                            context.organizationAndTeamData?.organizationId,
                        teamId: context.organizationAndTeamData?.teamId,
                    };
                };
            });
        } catch (err) {
            // A mid-acquire invalidation is a SUPERSEDE, not a failure: the PR
            // was closed or force-pushed, so this review is moot (a force-push
            // re-triggers a fresh review on the new head). Log it as such
            // instead of a false "all retries exhausted" error that pollutes
            // error rates / alerts. The review still continues self-contained.
            if (err instanceof SandboxInvalidatedError) {
                this.logger.warn({
                    message: `Sandbox lease superseded for ${label} (PR closed or force-pushed) — continuing without it`,
                    context: this.stageName,
                    metadata: {
                        organizationAndTeamData:
                            context?.organizationAndTeamData,
                        prNumber: context?.pullRequest?.number,
                    },
                });
                return this.updateContext(context, (draft) => {
                    draft.sandboxSuperseded = true;
                });
            }
            // Breaker open: an outage already reported by the failures that
            // opened it. One warn per review, not an error per review.
            if (err instanceof SandboxCircuitOpenError) {
                this.logger.warn({
                    message: `Sandbox creation circuit open for ${label}, continuing without it`,
                    context: this.stageName,
                    metadata: {
                        organizationAndTeamData:
                            context.organizationAndTeamData,
                        prNumber: context.pullRequest?.number,
                    },
                });
                return context;
            }
            // The job timed out while the review waited in line for a
            // sandbox (a worker slot or room in the E2B plan). The review
            // never skips its sandbox for lack of capacity; it only stops
            // waiting once its job is gone.
            // The wait for capacity outlasted SANDBOX_QUEUE_MAX_WAIT_MS: the
            // review goes on without a sandbox and the SANDBOX_UNAVAILABLE
            // warning says why, instead of a generic checkout failure.
            if (err instanceof SandboxCapacityTimeoutError) {
                const minutes = Math.max(1, Math.round(err.waitedMs / 60_000));
                this.logger.warn({
                    message: `No sandbox capacity for ${label} after ${err.waitedMs}ms (${err.waitingFor}); continuing without it`,
                    context: this.stageName,
                    metadata: {
                        organizationAndTeamData:
                            context?.organizationAndTeamData,
                        prNumber: context?.pullRequest?.number,
                        waitedMs: err.waitedMs,
                    },
                });
                return this.updateContext(context, (draft) => {
                    draft.sandboxUnavailableReason = `no sandbox capacity: waited about ${minutes} min for ${err.waitingFor}`;
                });
            }
            if (err instanceof SandboxWaitAbortedError) {
                this.logger.warn({
                    message: `Job aborted while ${label} waited for a sandbox`,
                    context: this.stageName,
                    metadata: {
                        organizationAndTeamData:
                            context?.organizationAndTeamData,
                        prNumber: context?.pullRequest?.number,
                    },
                });
                // Not a clean run: whatever follows has no sandbox
                return this.updateContext(context, (draft) => {
                    if (!draft.errors) draft.errors = [];
                    draft.errors.push({
                        pipelineId: context.pipelineMetadata?.pipelineId,
                        stage: this.stageName,
                        error: err,
                        severity: 'partial',
                        metadata: {
                            waitedMs: err.waitedMs,
                            prNumber: context.pullRequest?.number,
                        },
                    });
                });
            }
            // The team's Git host refused Kodus's shared network and the team
            // cannot use the fixed IP (plan or its own switch): theirs to act
            // on, not an outage. The review says why it has no checkout.
            const egressBlocked = findFixedEgressIpUnavailable(err);
            if (egressBlocked) {
                this.logger.warn({
                    message: `No sandbox for ${label}: the Git host refused Kodus's shared network (${egressBlocked.reason}, ${egressBlocked.blockedBy}), continuing without it`,
                    context: this.stageName,
                    metadata: {
                        organizationAndTeamData:
                            context?.organizationAndTeamData,
                        prNumber: context?.pullRequest?.number,
                        reason: egressBlocked.reason,
                        blockedBy: egressBlocked.blockedBy,
                    },
                });
                return this.updateContext(context, (draft) => {
                    draft.sandboxUnavailableDetail = egressBlocked.message;
                    draft.sandboxUnavailableCause = 'git_host_blocked';
                });
            }
            // The host refused the integration's credentials, or will not show
            // the repository to them: theirs to fix, so the review says so.
            const accessRefused = isRepositoryAccessFailure(err);
            this.logger.error({
                message: `Failed to acquire sandbox lease for ${label} (all retries exhausted), continuing without it`,
                context: this.stageName,
                error: err,
                metadata: {
                    organizationAndTeamData: context?.organizationAndTeamData,
                    prNumber: context?.pullRequest?.number,
                    cause: accessRefused ? 'repository_access' : undefined,
                },
            });
            if (accessRefused) {
                return this.updateContext(context, (draft) => {
                    draft.sandboxUnavailableCause = 'repository_access';
                    draft.sandboxUnavailableDetail = REPOSITORY_ACCESS_DETAIL;
                });
            }
            return context;
        }
    }

    private runtimeCliInstalls(context: CodeReviewPipelineContext) {
        const cliInstalls = planRuntimeCliInstalls({
            agents: context.codeReviewConfig?.customAgents,
            onlyCustomAgent: context.onlyCustomAgent,
            riskAssessment: context.riskAssessment,
            pullRequest: context.pullRequest,
            changedFiles: (context.changedFiles ?? [])
                .map((file) => file?.filename)
                .filter(Boolean),
            ignoredFiles: (context.ignoredFileChanges ?? [])
                .filter((file) => file?.status !== 'removed')
                .map((file) => file?.filename)
                .filter(Boolean),
        });
        return cliInstalls.length ? { cliInstalls } : {};
    }

    /**
     * Install the team CLIs of the custom agents that will run (#2172), before
     * any agent or secret touches the sandbox. E2B installs them as root here, the Kody Runtime before its seal; on the
     * local sandbox the review gets a warning per CLI instead. A failure here
     * never fails the review.
     */
    private async provisionCustomAgentClis(
        context: CodeReviewPipelineContext,
        sandbox: SandboxInstance,
        skipReason?: string,
    ): Promise<CustomAgentCliProvisioning | undefined> {
        const agents = selectCustomAgents(
            context.codeReviewConfig?.customAgents,
            context.onlyCustomAgent,
            context.riskAssessment,
            context.pullRequest,
        );
        if (
            !agents.some(
                (agent) =>
                    (agent?.enabled || context.onlyCustomAgent) &&
                    agent?.tools?.cli?.length,
            )
        ) {
            return undefined;
        }

        const org = context.organizationAndTeamData;
        const logContext = {
            organizationId: org?.organizationId,
            teamId: org?.teamId,
            repositoryId: context.repository?.id,
            repositoryName: context.repository?.name,
            prNumber: context.pullRequest?.number,
        };
        try {
            const provisioning = await provisionCustomAgentClis({
                logContext,
                sandbox,
                agents,
                onlyCustomAgent: context.onlyCustomAgent,
                riskAssessment: context.riskAssessment,
                pullRequest: context.pullRequest,
                skipReason,
                changedFiles: (context.changedFiles ?? [])
                    .map((file) => file?.filename)
                    .filter(Boolean),
                ignoredFiles: (context.ignoredFileChanges ?? [])
                    .filter((file) => file?.status !== 'removed')
                    .map((file) => file?.filename)
                    .filter(Boolean),
            });
            this.logger.log({
                message: `Custom agent CLIs ready: ${Object.values(
                    provisioning.byAgentId,
                ).reduce(
                    (n, list) => n + list.length,
                    0,
                )} installed, ${provisioning.warnings.length} failed`,
                context: this.stageName,
                metadata: logContext,
            });
            return provisioning;
        } catch (error) {
            this.logger.error({
                message: 'Custom agent CLI provisioning failed',
                context: this.stageName,
                error,
                metadata: logContext,
            });
            return undefined;
        }
    }
}
