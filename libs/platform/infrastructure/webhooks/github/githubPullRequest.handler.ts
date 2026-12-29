import {
    reviewProviderHost,
    HumanReviewReconciliationService,
} from '@libs/platform/application/services/human-review-reconciliation.service';
import { classifyGitHubError } from '@libs/core/workflow/domain/errors/classify-github-error';
import { reviewCommandAccess } from '@libs/platform/application/services/commenter-access';
import { isRateLimitError } from '@libs/core/workflow/domain/errors/rate-limit.error';
import { webhookSignaturePolicy } from '@libs/common/utils/webhooks/webhookSignature';
import { createLogger } from '@libs/core/log/logger';
import { EnqueueAstGraphUpdateOnMergedUseCase } from '@libs/code-review/application/use-cases/enqueue-ast-graph-update-on-merged.use-case';
import { EnqueueImplementationCheckUseCase } from '@libs/code-review/application/use-cases/enqueue-implementation-check.use-case';
import {
    hasReviewMarker,
    isForceReviewCommand,
    runtimeCommandOptions,
    isRuntimeCommand,
    isKodyMentionNonReview,
    isReviewCommand,
    parseReviewDirective,
    requestedReviewModeOf,
    parseCustomAgentCommand,
} from '@libs/common/utils/codeManagement/codeCommentMarkers';
import { isNewThreadReply } from '@libs/common/utils/codeManagement/threadReply';
import {
    getMappedPlatform,
    githubWebhookSource,
} from '@libs/common/utils/webhooks';
import { PlatformType } from '@libs/core/domain/enums/platform-type.enum';
import { PullRequestClosedEvent } from '@libs/core/domain/events/pull-request-closed.event';
import { EnqueueCodeReviewJobUseCase } from '@libs/core/workflow/application/use-cases/enqueue-code-review-job.use-case';
import { GenerateIssuesFromPrClosedUseCase } from '@libs/issues/application/use-cases/generate-issues-from-pr-closed.use-case';
import { WebhookContextService } from '@libs/platform/application/services/webhook-context.service';
import { ChatWithKodyFromGitUseCase } from '@libs/platform/application/use-cases/codeManagement/chatWithKodyFromGit.use-case';
import {
    IWebhookEventHandler,
    IWebhookEventParams,
} from '@libs/platform/domain/platformIntegrations/interfaces/webhook-event-handler.interface';
import { SavePullRequestUseCase } from '@libs/platformData/application/use-cases/pullRequests/save.use-case';
import { Inject, Injectable, Optional } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { CodeManagementService } from '../../adapters/services/codeManagement.service';
import { CarryReviewCheckToMergeQueueUseCase } from '@libs/platform/application/use-cases/codeManagement/carry-review-check-to-merge-queue.use-case';
import { defaultBranchPushOf } from './default-branch-push';
import { isMergeQueuePush } from './merge-queue-ref';
import {
    IOutboxMessageRepository,
    OUTBOX_MESSAGE_REPOSITORY_TOKEN,
} from '@libs/core/workflow/domain/contracts/outbox-message.repository.contract';
import {
    SANDBOX_INVALIDATE_ROUTING_KEY,
    SandboxInvalidatePayload,
} from '@libs/sandbox/domain/events/sandbox-invalidate.event';
import {
    RuntimeWebhookEvents,
    type RuntimePullRequestEvent,
} from '../runtime-webhook-events';
import {
    RUNTIME_PULL_REQUEST_GATE_TOKEN,
    type RuntimePullRequestGate,
} from '@libs/runtime-publish/domain/pull-request-observation-gate';
import { SyncAllRepositoriesUseCase } from '@libs/platform/application/use-cases/codeManagement/sync-all-repositories.use-case';
import { isNewRepositoryEvent } from './new-repository-event';
import { isCurrentApproval, requestedReviewerOf } from './review-request';
import type { HostAccount } from '@libs/platform/domain/platformIntegrations/interfaces/code-management.interface';
import { PullRequestReviewState } from '@libs/platform/domain/platformIntegrations/types/codeManagement/pullRequests.type';

import {
    APPROVAL_RECHECK_TOKEN,
    type ApprovalRecheckTrigger,
    type IApprovalRecheck,
} from '@libs/code-review/domain/approval/approval-recheck.contract';

const LABEL_ACTIONS = ['labeled', 'unlabeled'];

/**
 * Handler for GitHub webhook events.
 * Processes both pull request and comment events.
 */
@Injectable()
export class GitHubPullRequestHandler implements IWebhookEventHandler {
    private readonly logger = createLogger(GitHubPullRequestHandler.name);
    constructor(
        private readonly savePullRequestUseCase: SavePullRequestUseCase,
        private readonly webhookContextService: WebhookContextService,
        private readonly chatWithKodyFromGitUseCase: ChatWithKodyFromGitUseCase,
        private readonly codeManagement: CodeManagementService,
        private readonly generateIssuesFromPrClosedUseCase: GenerateIssuesFromPrClosedUseCase,
        private readonly eventEmitter: EventEmitter2,
        private readonly enqueueCodeReviewJobUseCase: EnqueueCodeReviewJobUseCase,
        private readonly enqueueImplementationCheckUseCase: EnqueueImplementationCheckUseCase,
        @Inject(OUTBOX_MESSAGE_REPOSITORY_TOKEN)
        private readonly outboxRepository: IOutboxMessageRepository,
        private readonly carryReviewCheckToMergeQueueUseCase: CarryReviewCheckToMergeQueueUseCase,
        private readonly syncAllRepositoriesUseCase: SyncAllRepositoriesUseCase,
        @Optional()
        private readonly enqueueAstGraphUpdateOnMergedUseCase?: EnqueueAstGraphUpdateOnMergedUseCase,
        private readonly humanReviewReconciliation?: HumanReviewReconciliationService,
        // Provided only where Kody Runtime is on (RuntimePullRequestGateModule);
        // without it no pull request event is written for the Runtime.
        @Optional()
        @Inject(RUNTIME_PULL_REQUEST_GATE_TOKEN)
        private readonly runtimeGate?: RuntimePullRequestGate,
        // Provided where the webhook jobs run (the code-review worker);
        // elsewhere the approval cron picks these changes up.
        @Optional()
        @Inject(APPROVAL_RECHECK_TOKEN)
        private readonly approvalRecheck?: IApprovalRecheck,
    ) {}

    public canHandle(params: IWebhookEventParams): boolean {
        // Verify if the event is from GitHub
        if (params.platformType !== PlatformType.GITHUB) {
            return false;
        }

        if (isNewRepositoryEvent(params.event, params.payload)) {
            return true;
        }

        // Pushes are handled for merge queue branches, to report Kody's check
        // on the commit the queue tests, and, where the Runtime is on, for the
        // default branch and explicitly configured environment branches.
        if (params.event === 'push') {
            return (
                isMergeQueuePush(params.event, params.payload) ||
                (!!this.runtimeGate &&
                    defaultBranchPushOf(params.event, params.payload, !!this.runtimeGate?.shouldRecordPush) !== null)
            );
        }

        // Verify if the event is one of the supported events
        if (params.event === 'pull_request_review') {
            return isCurrentApproval(params.payload);
        }
        if (params.event === 'pull_request_review_thread') {
            return (
                !!this.approvalRecheck && params.payload?.action === 'resolved'
            );
        }
        if (
            params.event === 'pull_request' &&
            LABEL_ACTIONS.includes(params.payload?.action)
        ) {
            return !!this.approvalRecheck;
        }
        const supportedEvents = [
            'pull_request',
            'issue_comment',
            'pull_request_review_comment',
        ];
        if (!supportedEvents.includes(params.event)) {
            return false;
        }

        // Verify if the event is a pull_request and check the action type
        if (params.event === 'pull_request') {
            // These actions are allowed to be processed by this handler
            const allowedActions = [
                'opened',
                'synchronize',
                'closed',
                'reopened',
                'ready_for_review',
            ];

            // If the action is in the allowed list, we can process it
            return (
                allowedActions.includes(params.payload?.action) ||
                !!requestedReviewerOf(params.event, params.payload)
            );
        }

        // If all checks pass, return true
        return true;
    }

    public async execute(params: IWebhookEventParams): Promise<void> {
        const { event } = params;

        if (isNewRepositoryEvent(event, params.payload)) {
            const installationId = params.payload?.installation?.id;
            // Only the GitHub App sends these, and it signs what it sends.
            // They name an installation and no repository, so no
            // integration is looked up that could judge the delivery.
            if (params.signature?.kind !== 'github-app') {
                this.logger.warn({
                    message: webhookSignaturePolicy.enforced
                        ? 'New repository event refused: not signed by the GitHub App'
                        : 'New repository event would be refused: not signed by the GitHub App',
                    context: GitHubPullRequestHandler.name,
                    metadata: { event, installationId },
                });
                if (webhookSignaturePolicy.enforced) {
                    return;
                }
            }
            if (installationId) {
                await this.syncAllRepositoriesUseCase.syncInstallation(
                    String(installationId),
                );
            }
            return;
        }

        switch (event) {
            case 'pull_request_review': {
                const { payload } = params;
                if (!isCurrentApproval(payload) || !payload.repository?.id) return;
                const repository = {
                    id: String(payload.repository.id),
                    name: payload.repository.name,
                    fullName: payload.repository.full_name,
                };
                const context = await this.webhookContextService.getContext(
                    PlatformType.GITHUB,
                    repository.id,
                    {
                        ...githubWebhookSource(payload),
                        signature: params.signature,
                    },
                );
                if (!context?.organizationAndTeamData || !this.runtimeGate) return;
                // An unsigned delivery is a hint. Only GitHub can attest to the review and revision.
                const reviewNodeId = payload.review.node_id;
                if (typeof reviewNodeId !== 'string' || !reviewNodeId || reviewNodeId.length > 256) return;
                const { organizationId } = context.organizationAndTeamData;
                if (!organizationId || !(await this.runtimeGate.shouldRecord({ organizationId, repositoryId: repository.id }))) return;
                const approved = await this.codeManagement.hasCurrentApproval({
                    organizationAndTeamData: context.organizationAndTeamData,
                    repository,
                    prNumber: payload.pull_request.number,
                    reviewNodeId,
                    headSha: payload.pull_request.head.sha,
                }, PlatformType.GITHUB);
                if (approved == null) {
                    this.logger.warn({
                        message: 'GitHub approval verification unavailable',
                        context: GitHubPullRequestHandler.name,
                        metadata: { repositoryId: repository.id, prNumber: payload.pull_request.number },
                    });
                    return;
                }
                if (!approved) return;
                await this.recordPullRequestEventForRuntime({
                    organizationAndTeamData: context.organizationAndTeamData,
                    repository,
                    prNumber: payload.pull_request.number,
                    event: 'approved',
                    pullRequest: payload.pull_request,
                    correlationId: params.correlationId,
                });
                return;
            }
            case 'pull_request_review_thread':
                await this.recheckApproval(params, {
                    kind: 'thread_resolved',
                    commentId: firstThreadCommentId(params.payload),
                });
                break;
            case 'pull_request': {
                if (LABEL_ACTIONS.includes(params.payload?.action)) {
                    await this.recheckApproval(params, {
                        kind: 'labels_changed',
                    });
                    break;
                }
                const requestedReviewer = requestedReviewerOf(
                    event,
                    params.payload,
                );
                if (requestedReviewer) {
                    await this.handleReviewRequested(params, requestedReviewer);
                } else {
                    await this.handlePullRequest(params);
                }
                break;
            }
            case 'issue_comment':
            case 'pull_request_review_comment':
                await this.handleComment(params);
                break;
            case 'push':
                if (isMergeQueuePush(event, params.payload)) {
                    await this.carryReviewCheckToMergeQueueUseCase.execute(
                        params,
                    );
                } else {
                    await this.recordDefaultBranchPushForRuntime(params);
                }
                break;
            default:
                this.logger.warn({
                    message: `Unsupported GitHub event: ${event}`,
                    context: GitHubPullRequestHandler.name,
                });
                return;
        }
    }

    /**
     * "Re-request review" on Kody is `@kody start-review` as a click: it
     * resumes a paused PR, runs a manual-mode review and retries a failed one.
     * GitHub shows that button for user accounts only, so the click exists
     * where Kody reviews as one (a personal access token), not as the App.
     * It is a RE-request only on a PR Kody already reviewed. GitHub sends the
     * same event when an account is asked for the first time (CODEOWNERS, a
     * reviewer picked while opening the PR), and there the `opened` event
     * already decides whether a review runs.
     */
    private async handleReviewRequested(
        params: IWebhookEventParams,
        requestedReviewer: HostAccount,
    ): Promise<void> {
        const { payload, event } = params;
        const prNumber = payload?.pull_request?.number || payload?.number;
        const repository = {
            id: String(payload?.repository?.id),
            name: payload?.repository?.name,
            // GitHub addresses the repository by its own owner, which a
            // token integration's recorded account may not be.
            fullName: payload?.repository?.full_name,
        };
        const metadata = { prNumber, repositoryId: repository.id };

        const context = await this.webhookContextService.getContext(
            PlatformType.GITHUB,
            repository.id,
            { ...githubWebhookSource(payload), signature: params.signature },
        );
        if (!context?.organizationAndTeamData) {
            return;
        }
        const { organizationAndTeamData } = context;

        try {
            const forKody = await this.codeManagement.isOwnAccount(
                { organizationAndTeamData, account: requestedReviewer },
                PlatformType.GITHUB,
            );
            if (!forKody) {
                return;
            }
            const reviewed =
                await this.codeManagement.getReviewStatusByPullRequest({
                    organizationAndTeamData,
                    repository,
                    prNumber,
                });
            if (!reviewed || reviewed === PullRequestReviewState.NONE) {
                return;
            }
        } catch (error) {
            // A rate limit lifts: the event goes back to the queue, so the
            // click is not lost.
            const classified = classifyGitHubError(error);
            if (isRateLimitError(classified)) throw classified;
            // Anything else would fail the same way again, and nearly every
            // review request is for somebody else.
            this.logger.warn({
                message: `Could not tell whether the review requested on PR#${prNumber} is for Kody`,
                context: GitHubPullRequestHandler.name,
                error,
                metadata,
            });
            return;
        }

        this.logger.log({
            message: `Review re-requested from Kody on PR#${prNumber}`,
            context: GitHubPullRequestHandler.name,
            metadata,
        });

        // Saved as the event it is: a faked `synchronize` would refetch the
        // PR's files and commits, and nothing was pushed.
        await this.savePullRequestUseCase.execute({
            ...params,
            organizationAndTeamData: context?.organizationAndTeamData,
        });
        const jobId = await this.enqueueCodeReviewJobUseCase.execute({
            codeManagementPayload: {
                ...payload,
                action: 'synchronize',
                origin: 'command',
            },
            event,
            platformType: PlatformType.GITHUB,
            organizationAndTeamData,
            teamAutomationId: context.teamAutomationId,
            correlationId: params.correlationId,
        });
        this.logger.log({
            message:
                'Code review job enqueued from a review re-request for asynchronous processing',
            context: GitHubPullRequestHandler.name,
            metadata: { ...metadata, jobId },
        });
    }

    /**
     * A resolved thread or a label change can be what an approval was
     * waiting for: the PR is decided again now instead of at the next cron
     * pass. Every label change counts, whoever made it: a check never changes
     * labels, so one made by Kody's account cannot start a loop.
     */
    private async recheckApproval(
        params: IWebhookEventParams,
        trigger: ApprovalRecheckTrigger,
    ): Promise<void> {
        const { payload } = params;
        const pullRequest = payload?.pull_request;
        if (!this.approvalRecheck || !pullRequest?.number) return;
        if (pullRequest.state && pullRequest.state !== 'open') return;
        const repository = {
            id: String(payload?.repository?.id),
            name: payload?.repository?.name,
        };
        const context = await this.webhookContextService.getContext(
            PlatformType.GITHUB,
            repository.id,
            { ...githubWebhookSource(payload), signature: params.signature },
        );
        if (!context?.organizationAndTeamData) return;
        const { organizationAndTeamData } = context;

        await this.approvalRecheck.recheck({
            platformType: PlatformType.GITHUB,
            organizationAndTeamData,
            teamAutomationId: context.teamAutomationId,
            repository,
            prNumber: pullRequest.number,
            trigger,
            correlationId: params.correlationId,
        });
    }

    private async handlePullRequest(
        params: IWebhookEventParams,
    ): Promise<void> {
        const { payload, event } = params;

        const prNumber = payload?.pull_request?.number || payload?.number;
        const prUrl = payload?.pull_request?.html_url;

        // TODO: melhorar log
        this.logger.log({
            context: GitHubPullRequestHandler.name,
            serviceName: GitHubPullRequestHandler.name,
            metadata: {
                prNumber,
                prUrl,
            },
            message: `Processing GitHub 'pull_request' event for PR #${prNumber} (${prUrl || 'URL not found'})`,
        });

        const repository = {
            id: String(payload?.repository?.id),
            name: payload?.repository?.name,
            fullName: payload?.repository?.full_name,
        };

        const context = await this.webhookContextService.getContext(
            PlatformType.GITHUB,
            String(payload?.repository?.id),
            {
                ...githubWebhookSource(payload),
                signature: params.signature,
            },
        );

        // If no active automation found, complete the webhook processing immediately
        if (!context?.organizationAndTeamData) {
            this.logger.log({
                message: `No active automation found for repository, completing webhook processing`,
                context: GitHubPullRequestHandler.name,
                metadata: {
                    prNumber,
                    repositoryId: repository.id,
                    repositoryName: repository.name,
                },
            });
            return;
        }

        try {
            await this.savePullRequestUseCase.execute({
                ...params,
                organizationAndTeamData: context?.organizationAndTeamData,
            });

            await this.recordPullRequestEventForRuntime({
                organizationAndTeamData: context.organizationAndTeamData,
                repository,
                prNumber,
                event: payload?.action,
                pullRequest: payload?.pull_request,
                correlationId: params.correlationId,
            });

            const providerHost = reviewProviderHost(prUrl);
            if (
                providerHost &&
                ['synchronize', 'reopened', 'closed'].includes(payload.action)
            ) {
                await this.humanReviewReconciliation?.refresh(
                    {
                        providerHost,
                        repository,
                        prNumber,
                        organizationAndTeamData:
                            context.organizationAndTeamData,
                        teamAutomationId: context.teamAutomationId,
                    },
                    payload.action === 'reopened',
                    true,
                );
            }
            if (this.enqueueCodeReviewJobUseCase) {
                this.enqueueCodeReviewJobUseCase
                    .execute({
                        codeManagementPayload: payload,
                        event: event,
                        platformType: PlatformType.GITHUB,
                        organizationAndTeamData:
                            context.organizationAndTeamData,
                        correlationId: params.correlationId,
                        teamAutomationId: context.teamAutomationId,
                    })
                    .then((jobId) => {
                        this.logger.log({
                            message:
                                'Code review job enqueued for asynchronous processing',
                            context: GitHubPullRequestHandler.name,
                            metadata: {
                                jobId,
                                prNumber,
                                repositoryId: repository.id,
                                ...context,
                            },
                        });
                    })
                    .catch((error) => {
                        this.logger.error({
                            message: 'Failed to enqueue code review job',
                            context: GitHubPullRequestHandler.name,
                            error,
                            metadata: {
                                prNumber,
                                repositoryId: repository.id,
                            },
                        });
                    });
            }

            if (payload?.action === 'synchronize') {
                this.enqueueImplementationCheckUseCase
                    .execute({
                        payload: payload,
                        event: event,
                        organizationAndTeamData:
                            context.organizationAndTeamData,
                        repository: {
                            id: repository.id,
                            name: repository.name,
                            fullName: repository.fullName,
                        },
                        platformType: PlatformType.GITHUB,
                        pullRequestNumber: payload?.pull_request?.number,
                        commitSha: payload?.after || payload?.head?.sha,
                        trigger: payload?.action,
                    })
                    .catch((e) => {
                        this.logger.error({
                            message: 'Failed to enqueue implementation check',
                            context: GitHubPullRequestHandler.name,
                            error: e,
                            metadata: {
                                organizationAndTeamData:
                                    context.organizationAndTeamData,
                                repository,
                                pullRequestNumber:
                                    payload?.pull_request?.number,
                            },
                        });
                    });

                const previousHeadSha = payload?.before;
                const currentHeadSha =
                    payload?.after || payload?.pull_request?.head?.sha;

                if (
                    previousHeadSha &&
                    currentHeadSha &&
                    previousHeadSha !== currentHeadSha
                ) {
                    try {
                        const commits =
                            await this.codeManagement.getCommitsForPullRequestForCodeReview(
                                {
                                    organizationAndTeamData:
                                        context.organizationAndTeamData,
                                    repository: {
                                        id: repository.id,
                                        name: repository.name,
                                        fullName: repository.fullName,
                                    },
                                    prNumber: payload?.pull_request?.number,
                                },
                            );

                        const stillContainsPreviousHead = (commits ?? []).some(
                            (commit) => commit?.sha === previousHeadSha,
                        );

                        if (!stillContainsPreviousHead) {
                            const prKey = `${context.organizationAndTeamData.organizationId}:${repository.id}:${payload?.pull_request?.number}`;
                            await this.outboxRepository.create({
                                jobId: undefined,
                                exchange: 'sandbox.events',
                                routingKey: SANDBOX_INVALIDATE_ROUTING_KEY,
                                payload: {
                                    prKey,
                                    reason: 'force_pushed',
                                } satisfies SandboxInvalidatePayload,
                            });
                        }
                    } catch (err) {
                        this.logger.warn({
                            message:
                                '[SBX-05] Failed to evaluate GitHub force-push heuristic',
                            context: GitHubPullRequestHandler.name,
                            error: err instanceof Error ? err : undefined,
                            metadata: {
                                repositoryId: repository.id,
                                pullRequestNumber:
                                    payload?.pull_request?.number,
                                previousHeadSha,
                                currentHeadSha,
                            },
                        });
                    }
                }
            }

            if (payload?.action === 'closed') {
                this.generateIssuesFromPrClosedUseCase.execute({
                    ...params,
                    organizationAndTeamData: context?.organizationAndTeamData,
                });

                // Durable sandbox invalidation via outbox (SBX-05).
                // Written in the same DB transaction context so it survives worker crashes.
                const prKey = `${context.organizationAndTeamData.organizationId}:${repository.id}:${payload?.pull_request?.number}`;
                await this.outboxRepository
                    .create({
                        jobId: undefined,
                        exchange: 'sandbox.events',
                        routingKey: SANDBOX_INVALIDATE_ROUTING_KEY,
                        payload: {
                            prKey,
                            reason: 'pr_closed',
                        } satisfies SandboxInvalidatePayload,
                    })
                    .catch((err) => {
                        this.logger.warn({
                            message:
                                '[SBX-05] Failed to write sandbox invalidation outbox message',
                            context: GitHubPullRequestHandler.name,
                            error: err instanceof Error ? err : undefined,
                            metadata: { prKey },
                        });
                    });

                // GitHub does not expose a first-class force-push flag on synchronize.
                // A best-effort heuristic now runs in the synchronize path by checking
                // whether payload.before is still present in the PR commit list.

                // If merged into default branch, trigger Kody Rules sync for main
                const merged = payload?.pull_request?.merged === true;
                const baseRef = payload?.pull_request?.base?.ref;

                let changedFiles:
                    | Array<{
                          filename: string;
                          previous_filename?: string;
                          status: string;
                      }>
                    | undefined;

                if (merged && baseRef) {
                    try {
                        const defaultBranch =
                            await this.codeManagement.getDefaultBranch({
                                organizationAndTeamData:
                                    context.organizationAndTeamData,
                                repository: {
                                    id: repository.id,
                                    name: repository.name,
                                    fullName: repository.fullName,
                                },
                            });
                        if (baseRef !== defaultBranch) {
                            changedFiles = undefined;
                        } else {
                            changedFiles =
                                await this.codeManagement.getFilesByPullRequestId(
                                    {
                                        organizationAndTeamData:
                                            context.organizationAndTeamData,
                                        repository: {
                                            id: repository.id,
                                            name: repository.name,
                                            fullName: repository.fullName,
                                        },
                                        prNumber: payload?.pull_request?.number,
                                    },
                                );

                            this.enqueueAstGraphUpdateOnMergedUseCase
                                ?.execute({
                                    prNumber: payload?.pull_request?.number,
                                    repoExternalId: repository.id,
                                    repoName: repository.name,
                                    platform: PlatformType.GITHUB,
                                    baseBranch: baseRef,
                                    newSha: payload?.pull_request
                                        ?.merge_commit_sha,
                                    organizationAndTeamData:
                                        context.organizationAndTeamData,
                                })
                                .catch((e) => {
                                    this.logger.warn({
                                        message: `[AST-GRAPH] Failed to enqueue graph update after PR#${prNumber} merge`,
                                        context: GitHubPullRequestHandler.name,
                                        error: e,
                                    });
                                });
                        }
                    } catch (e) {
                        this.logger.error({
                            message: 'Failed to sync Kody Rules after PR merge',
                            context: GitHubPullRequestHandler.name,
                            error: e,
                            metadata: {
                                organizationAndTeamData:
                                    context.organizationAndTeamData,
                                repository,
                                pullRequestNumber:
                                    payload?.pull_request?.number,
                            },
                        });
                    }
                }

                if (context.organizationAndTeamData) {
                    this.eventEmitter.emit(
                        'pull-request.closed',
                        new PullRequestClosedEvent(
                            context.organizationAndTeamData,
                            repository,
                            payload?.pull_request?.number,
                            changedFiles || [],
                            merged,
                        ),
                    );
                }
            }

            return;
        } catch (error) {
            this.logger.error({
                context: GitHubPullRequestHandler.name,
                serviceName: GitHubPullRequestHandler.name,
                metadata: {
                    prNumber,
                    prUrl,
                    ...context,
                },
                message: `Error processing GitHub pull request #${prNumber}: ${error.message}`,
                error,
            });
            throw error;
        }
    }

    /**
     * Process comment events from GitHub
     */
    private async handleComment(params: IWebhookEventParams): Promise<void> {
        const { payload, event } = params;
        const prNumber = payload?.object_attributes?.iid;

        try {
            // Extract comment data
            const mappedPlatform = getMappedPlatform(PlatformType.GITHUB);

            if (!mappedPlatform) {
                this.logger.error({
                    message: 'Could not get mapped platform for GitHub.',
                    serviceName: GitHubPullRequestHandler.name,
                    metadata: {
                        prNumber,
                    },
                    context: GitHubPullRequestHandler.name,
                });
                return;
            }

            const comment = mappedPlatform.mapComment({ payload });

            if (!comment || !comment.body || payload?.action === 'deleted') {
                this.logger.debug({
                    message:
                        'Comment body empty or action is deleted, skipping.',
                    serviceName: GitHubPullRequestHandler.name,
                    metadata: {
                        prNumber,
                    },
                    context: GitHubPullRequestHandler.name,
                });
                return;
            }

            // `@kody runtime` goes to the Runtime trigger (PR 2), not to a
            // review, on a repository in a Runtime environment: only a new
            // comment asks (an edit does not run it again). Anywhere else it
            // stays what it was before the Runtime, a chat mention.
            const runtimeCtx = isRuntimeCommand(comment.body)
                ? await this.runtimeCommandContext(payload, params.signature)
                : undefined;
            if (runtimeCtx) {
                if (
                    payload?.action === 'created' &&
                    payload?.sender?.type !== 'Bot'
                ) {
                    const repositoryId = String(payload?.repository?.id);
                    const number =
                        payload?.issue?.number ?? payload?.pull_request?.number;
                    const isPullRequest =
                        !!payload?.pull_request ||
                        !!payload?.issue?.pull_request;
                    if (number && isPullRequest) {
                        await this.recordPullRequestEventForRuntime({
                            organizationAndTeamData: runtimeCtx,
                            repository: {
                                id: repositoryId,
                                name: payload?.repository?.name,
                                fullName: payload?.repository?.full_name,
                            },
                            prNumber: number,
                            event: 'comment',
                            pullRequest: payload?.pull_request,
                            commenter: {
                                id: payload?.sender?.id?.toString(),
                                login: payload?.sender?.login,
                            },
                            commentId: payload?.comment?.id,
                            ...runtimeCommandOptions(comment.body),
                            correlationId: params.correlationId,
                        });
                    }
                }
                return;
            }

            // `@kody -v <agent>` reviews the PR again with that custom agent only.

            const customAgentSlug = parseCustomAgentCommand(comment.body);

            const isStartCommand =
                isReviewCommand(comment.body) || !!customAgentSlug;
            const isForceCommand = isForceReviewCommand(comment.body);
            const hasMarker = hasReviewMarker(comment.body);

            const pullRequest = mappedPlatform.mapPullRequest({ payload });

            // If it is a start-review command and does not have the review marker
            if (isStartCommand && !hasMarker) {
                this.logger.log({
                    message: `@kody start command detected in GitHub comment for PR#${pullRequest?.number}`,
                    serviceName: GitHubPullRequestHandler.name,
                    metadata: {
                        prNumber,
                    },
                    context: GitHubPullRequestHandler.name,
                });

                // Logic to fetch PR details for GitHub issue_comment
                let pullRequestData = null;
                if (
                    !payload?.pull_request &&
                    payload?.issue &&
                    payload?.issue?.number
                ) {
                    const repository = {
                        id: payload.repository.id,
                        name: payload.repository.name,
                        fullName: payload.repository.full_name,
                    };

                    const userGitId = payload?.sender?.id?.toString();

                    const context = await this.webhookContextService.getContext(
                        PlatformType.GITHUB,
                        String(repository.id),
                        {
                            ...githubWebhookSource(payload),
                            signature: params.signature,
                        },
                    );

                    if (!context?.organizationAndTeamData) {
                        this.logger.warn({
                            message: `No active code review found for PR #${payload.issue.number} via command`,
                            context: GitHubPullRequestHandler.name,
                            metadata: {
                                repository,
                                prNumber: payload.issue.number,
                                userGitId,
                            },
                        });
                        return;
                    }

                    if (context?.organizationAndTeamData) {
                        const data = await this.codeManagement.getPullRequest({
                            organizationAndTeamData:
                                context.organizationAndTeamData,
                            repository,
                            prNumber: payload.issue.number,
                        });

                        if (!data) {
                            this.logger.error({
                                message: `Could not fetch pull request details for PR#${payload.issue.number} in repository ${repository.name}`,
                                serviceName: GitHubPullRequestHandler.name,
                                metadata: {
                                    prNumber,
                                    repository,
                                },
                                context: GitHubPullRequestHandler.name,
                            });
                            return;
                        }

                        pullRequestData = {
                            ...data,
                            pull_request: {
                                ...data,
                                repository: {
                                    id: repository.id,
                                    name: repository.name,
                                    fullName: repository.fullName,
                                },
                                head: {
                                    ref: data?.head?.ref,
                                    sha: data?.head?.sha,
                                    repo: {
                                        fullName: data?.head?.repo?.fullName,
                                    },
                                },
                                base: {
                                    ref: data?.base?.ref,
                                    sha: data?.base?.sha,
                                    repo: {
                                        fullName: data?.base?.repo?.fullName,
                                        defaultBranch:
                                            data?.base?.repo?.defaultBranch,
                                    },
                                },
                                title: data?.title,
                                body: data?.body,
                                user: {
                                    id: data?.user?.id,
                                    login: data?.user?.login,
                                    name: data?.user?.name,
                                },
                                isDraft: data?.isDraft ?? false,
                            },
                        };
                    }

                    // Prepare params for the use cases
                    const updatedParams = {
                        ...params,
                        organizationAndTeamData:
                            context?.organizationAndTeamData,
                        payload: {
                            ...payload,
                            action: 'synchronize',
                            origin: isForceCommand
                                ? 'command-force'
                                : 'command',
                            triggerCommentId: comment?.id,
                            reviewDirective: parseReviewDirective(comment.body),
                            requestedReviewMode: requestedReviewModeOf(
                                comment.body,
                            ),
                            requestedReviewModeAccess:
                                await reviewCommandAccess(
                                    this.codeManagement,
                                    params,
                                    context?.organizationAndTeamData,
                                    requestedReviewModeOf(comment.body),
                                ),
                            onlyCustomAgent: customAgentSlug,
                            pull_request:
                                pullRequestData ||
                                pullRequest ||
                                payload?.pull_request,
                        },
                    };

                    // Execute the necessary use cases
                    await this.savePullRequestUseCase.execute(updatedParams);

                    if (
                        this.enqueueCodeReviewJobUseCase &&
                        context?.organizationAndTeamData
                    ) {
                        const jobId =
                            await this.enqueueCodeReviewJobUseCase.execute({
                                codeManagementPayload: updatedParams.payload,
                                event: event,
                                platformType: PlatformType.GITHUB,
                                organizationAndTeamData:
                                    context?.organizationAndTeamData,
                                teamAutomationId: context.teamAutomationId,
                                correlationId: params.correlationId,
                            });

                        this.logger.log({
                            message:
                                'Code review job enqueued from command for asynchronous processing',
                            context: GitHubPullRequestHandler.name,
                            metadata: {
                                jobId,
                                prNumber,
                            },
                        });
                    }
                }
                return;
            }

            if (
                (event === 'pull_request_review_comment' ||
                    event === 'issue_comment') &&
                !hasMarker &&
                !isStartCommand &&
                (isKodyMentionNonReview(comment.body) ||
                    isNewThreadReply(PlatformType.GITHUB, event, payload))
            ) {
                this.chatWithKodyFromGitUseCase.execute(params);
                return;
            }
        } catch (error) {
            this.logger.error({
                message: 'Error processing GitHub pull request comment',
                serviceName: GitHubPullRequestHandler.name,
                metadata: {
                    prNumber,
                },
                context: GitHubPullRequestHandler.name,
                error,
            });
        }
    }

    /** The Runtime's outbox writes (runtime-webhook-events.ts), shared by every platform's handler. */
    private get runtime(): RuntimeWebhookEvents {
        this.runtimeEvents ??= new RuntimeWebhookEvents({
            gate: this.runtimeGate,
            outbox: this.outboxRepository,
            context: this.webhookContextService,
            platform: PlatformType.GITHUB,
        });
        return this.runtimeEvents;
    }

    private runtimeEvents?: RuntimeWebhookEvents;

    private async runtimeCommandContext(
        payload: any,
        signature: IWebhookEventParams['signature'],
    ): Promise<{ organizationId?: string; teamId?: string } | undefined> {
        return this.runtime.commandContext(
            String(payload?.repository?.id ?? ''),
            {
                ...githubWebhookSource(payload),
                signature,
            },
        );
    }

    /** Forward a candidate push to the Runtime gate. */
    private async recordDefaultBranchPushForRuntime(
        params: IWebhookEventParams,
    ): Promise<void> {
        const push = defaultBranchPushOf(params.event, params.payload, !!this.runtimeGate?.shouldRecordPush);
        const repository = params.payload?.repository;
        if (
            !this.runtime.enabled ||
            !push ||
            !repository?.id ||
            !repository?.name
        ) {
            return;
        }
        await this.runtime.recordDefaultBranchPush({
            platform: PlatformType.GITHUB,
            repository: {
                id: String(repository.id),
                name: repository.name,
                ...(repository.full_name
                    ? { fullName: repository.full_name }
                    : {}),
            },
            defaultBranch: push.branch === repository.default_branch,
            branch: push.branch,
            headSha: push.after,
            correlationId: params.correlationId,
            source: {
                ...githubWebhookSource(params.payload),
                signature: params.signature,
            },
        });
    }

    private async recordPullRequestEventForRuntime(input: {
        organizationAndTeamData: { organizationId?: string; teamId?: string };
        repository: { id: string; name?: string; fullName?: string };
        prNumber: number;
        event: string;
        pullRequest?: any;
        commenter?: { id?: string; login?: string };
        commentId?: unknown;
        /** `@kody proof --all`: a Proof Flows run is asked beside the Proof Run. */
        flows?: true;
        /** `@kody proof legacy`: the environments the comment names. */
        environments?: string[];
        /** The webhook job's correlation id: the Run's trace continues it (traceparentFor). */
        correlationId?: string;
    }): Promise<void> {
        const pr = input.pullRequest;
        await this.runtime.recordPullRequestEvent({
            organizationAndTeamData: input.organizationAndTeamData,
            repository: input.repository,
            prNumber: input.prNumber,
            event: input.event as RuntimePullRequestEvent,
            headSha: pr?.head?.sha,
            draft: pr?.draft,
            labels: (Array.isArray(pr?.labels) ? pr.labels : []).map(
                (l: { name?: unknown }) => l?.name as string,
            ),
            ...(pr?.user
                ? {
                      author: {
                          login: pr.user.login,
                          isBot: pr.user.type === 'Bot',
                      },
                  }
                : {}),
            commenter: input.commenter,
            commentId: input.commentId,
            flows: input.flows,
            environments: input.environments,
            correlationId: input.correlationId,
        });
    }
}

/** The REST id of a review thread's first comment: Kody's, on Kody's threads. */
function firstThreadCommentId(payload: {
    thread?: { comments?: Array<{ id?: number | string }> };
}): string | undefined {
    const id = payload?.thread?.comments?.[0]?.id;
    return id == null ? undefined : String(id);
}
