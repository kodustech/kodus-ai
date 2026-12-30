import { createLogger } from '@libs/core/log/logger';
import { reviewCommandAccess } from '@libs/platform/application/services/commenter-access';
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
import {
    forgejoWebhookSource,
    getMappedPlatform,
} from '@libs/common/utils/webhooks';
import { PlatformType } from '@libs/core/domain/enums/platform-type.enum';
import { PullRequestState } from '@libs/core/domain/enums/pullRequestState.enum';
import { PullRequestClosedEvent } from '@libs/core/domain/events/pull-request-closed.event';
import { EnqueueCodeReviewJobUseCase } from '@libs/core/workflow/application/use-cases/enqueue-code-review-job.use-case';
import { GenerateIssuesFromPrClosedUseCase } from '@libs/issues/application/use-cases/generate-issues-from-pr-closed.use-case';
import { WebhookContextService } from '@libs/platform/application/services/webhook-context.service';
import { ChatWithKodyFromGitUseCase } from '@libs/platform/application/use-cases/codeManagement/chatWithKodyFromGit.use-case';
import {
    IWebhookEventHandler,
    IWebhookEventParams,
} from '@libs/platform/domain/platformIntegrations/interfaces/webhook-event-handler.interface';
import {
    IWebhookForgejoPushEvent,
    WebhookForgejoCommentAction,
    WebhookForgejoEvent,
    WebhookForgejoHookIssueAction,
} from '@libs/platform/domain/platformIntegrations/types/webhooks/webhooks-forgejo.type';
import { SavePullRequestUseCase } from '@libs/platformData/application/use-cases/pullRequests/save.use-case';
import { Inject, Injectable, Optional } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import {
    IOutboxMessageRepository,
    OUTBOX_MESSAGE_REPOSITORY_TOKEN,
} from '@libs/core/workflow/domain/contracts/outbox-message.repository.contract';
import {
    SANDBOX_INVALIDATE_ROUTING_KEY,
    SandboxInvalidatePayload,
} from '@libs/sandbox/domain/events/sandbox-invalidate.event';
import { CodeManagementService } from '../../adapters/services/codeManagement.service';
import {
    RUNTIME_PULL_REQUEST_GATE_TOKEN,
    type RuntimePullRequestGate,
} from '@libs/runtime-publish/domain/pull-request-observation-gate';
import {
    RuntimeWebhookEvents,
    type RuntimePullRequestEvent,
} from '../runtime-webhook-events';
import { defaultBranchPushOf } from '../github/default-branch-push';
import {
    APPROVAL_RECHECK_TOKEN,
    type IApprovalRecheck,
} from '@libs/code-review/domain/approval/approval-recheck.contract';

/** Forgejo's pull_request actions as the Runtime names them (Forgejo says `synchronized`). */
const RUNTIME_PULL_REQUEST_EVENTS: Record<string, RuntimePullRequestEvent> = {
    opened: 'opened',
    reopened: 'reopened',
    synchronized: 'synchronize',
    closed: 'closed',
};

/** Sent as `pull_request` events, X-Forgejo-Event-Type `pull_request_label`. */
const LABEL_ACTIONS: string[] = [
    WebhookForgejoHookIssueAction.LABEL_UPDATED,
    WebhookForgejoHookIssueAction.LABEL_CLEARED,
];

/** Forgejo's default WIP prefixes (setting `[repository.pull-request] WORK_IN_PROGRESS_PREFIXES`). */
const WIP_TITLE = /^\s*(?:wip:|\[wip\])/i;

/**
 * Forgejo has no ready_for_review action: a draft is a PR whose title starts
 * with a WIP prefix, and dropping it is an `edited` event whose `changes.title.from`
 * had the prefix and whose PR is no longer a draft.
 */
function isReadyForReviewEdit(payload: any): boolean {
    const from = payload?.changes?.title?.from;
    return (
        payload?.action === WebhookForgejoHookIssueAction.EDITED &&
        typeof from === 'string' &&
        WIP_TITLE.test(from) &&
        payload?.pull_request?.draft === false
    );
}

/** Forgejo users carry no bot flag; a `[bot]` login is the only sign of one. */
const isBotLogin = (login: unknown) =>
    typeof login === 'string' && /\[bot\]$/i.test(login);

/**
 * Handler for Forgejo/Gitea webhook events.
 * Processes pull request, comment, and push events.
 */
@Injectable()
export class ForgejoPullRequestHandler implements IWebhookEventHandler {
    private readonly logger = createLogger(ForgejoPullRequestHandler.name);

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
        @Optional()
        private readonly enqueueAstGraphUpdateOnMergedUseCase?: EnqueueAstGraphUpdateOnMergedUseCase,
        // Provided only where Kody Runtime is on (RuntimePullRequestGateModule);
        // without it nothing is written for the Runtime.
        @Optional()
        @Inject(RUNTIME_PULL_REQUEST_GATE_TOKEN)
        private readonly runtimeGate?: RuntimePullRequestGate,
        // Provided where the webhook jobs run (the code-review worker);
        // elsewhere the approval cron picks label changes up.
        @Optional()
        @Inject(APPROVAL_RECHECK_TOKEN)
        private readonly approvalRecheck?: IApprovalRecheck,
    ) {}

    public canHandle(params: IWebhookEventParams): boolean {
        if (params.platformType !== PlatformType.FORGEJO) {
            return false;
        }

        const supportedEvents: string[] = [
            WebhookForgejoEvent.PULL_REQUEST,
            WebhookForgejoEvent.ISSUE_COMMENT,
            WebhookForgejoEvent.PULL_REQUEST_REVIEW_COMMENT,
            WebhookForgejoEvent.PUSH,
        ];

        if (!supportedEvents.includes(params.event)) {
            return false;
        }

        if (params.event === WebhookForgejoEvent.PULL_REQUEST) {
            if (LABEL_ACTIONS.includes(params.payload?.action)) {
                return !!this.approvalRecheck;
            }
            const allowedActions = [
                WebhookForgejoHookIssueAction.OPENED,
                WebhookForgejoHookIssueAction.SYNCHRONIZED,
                WebhookForgejoHookIssueAction.CLOSED,
                WebhookForgejoHookIssueAction.REOPENED,
            ] as const;

            return (
                allowedActions.includes(params.payload?.action) ||
                // Only the Runtime reads a draft turning ready.
                (!!this.runtimeGate && isReadyForReviewEdit(params.payload))
            );
        }

        return true;
    }

    public async execute(params: IWebhookEventParams): Promise<void> {
        const { event } = params;

        switch (event) {
            case WebhookForgejoEvent.PULL_REQUEST:
                if (LABEL_ACTIONS.includes(params.payload?.action)) {
                    await this.recheckApproval(params);
                } else if (isReadyForReviewEdit(params.payload)) {
                    await this.handleReadyForReview(params);
                } else {
                    await this.handlePullRequest(params);
                }
                break;
            case WebhookForgejoEvent.PUSH:
                await this.handlePush(params);
                break;
            case WebhookForgejoEvent.ISSUE_COMMENT:
            case WebhookForgejoEvent.PULL_REQUEST_REVIEW_COMMENT:
                await this.handleComment(params);
                break;
            default:
                this.logger.warn({
                    message: `Unsupported Forgejo event: ${event}`,
                    context: ForgejoPullRequestHandler.name,
                });
                return;
        }
    }

    /**
     * A label change can be what an approval was waiting for: the PR is
     * decided again now instead of at the next cron pass.
     */
    private async recheckApproval(params: IWebhookEventParams): Promise<void> {
        const { payload } = params;
        const pullRequest = payload?.pull_request;
        if (!this.approvalRecheck || !pullRequest?.number) return;
        if (pullRequest.state && pullRequest.state !== 'open') return;
        const repositoryId = String(payload?.repository?.id);
        const context = await this.webhookContextService.getContext(
            PlatformType.FORGEJO,
            repositoryId,
            { ...forgejoWebhookSource(payload), signature: params.signature },
        );
        if (!context?.organizationAndTeamData) return;

        await this.approvalRecheck.recheck({
            platformType: PlatformType.FORGEJO,
            organizationAndTeamData: context.organizationAndTeamData,
            teamAutomationId: context.teamAutomationId,
            // Forgejo addresses a repository by owner/name.
            repository: {
                id: repositoryId,
                name: payload?.repository?.full_name,
            },
            prNumber: pullRequest.number,
            trigger: { kind: 'labels_changed' },
            correlationId: params.correlationId,
        });
    }

    private async handlePullRequest(
        params: IWebhookEventParams,
    ): Promise<void> {
        // TODO: swap to using typed payload but Partial<Repository> is typed as string instead of int
        // const payload = params.payload as IWebhookForgejoPullRequestEvent;
        // const event = params.event;
        const { payload, event } = params;

        const prNumber = payload?.pull_request?.number || payload?.number;
        const prUrl = payload?.pull_request?.html_url;

        this.logger.log({
            context: ForgejoPullRequestHandler.name,
            serviceName: ForgejoPullRequestHandler.name,
            metadata: { prNumber, prUrl, action: payload?.action },
            message: `Processing Forgejo 'pull_request' event for PR #${prNumber} (${prUrl || 'URL not found'})`,
        });

        const repository = {
            id: String(payload?.repository?.id),
            name: payload?.repository?.full_name,
        };

        const context = await this.webhookContextService.getContext(
            PlatformType.FORGEJO,
            String(payload?.repository?.id),
            {
                ...forgejoWebhookSource(payload),
                signature: params.signature,
            },
        );

        // If no active automation found, complete the webhook processing immediately
        if (!context?.organizationAndTeamData) {
            this.logger.log({
                message: `No active automation found for repository, completing webhook processing`,
                context: ForgejoPullRequestHandler.name,
                metadata: {
                    prNumber,
                    repositoryId: String(payload?.repository?.id),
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

            const runtimeEvent = RUNTIME_PULL_REQUEST_EVENTS[payload?.action];
            if (runtimeEvent) {
                await this.recordPullRequestEventForRuntime({
                    organizationAndTeamData: context.organizationAndTeamData,
                    payload,
                    prNumber,
                    event: runtimeEvent,
                    correlationId: params.correlationId,
                });
            }

            if (this.enqueueCodeReviewJobUseCase) {
                this.enqueueCodeReviewJobUseCase
                    .execute({
                        codeManagementPayload: payload,
                        event: event,
                        platformType: PlatformType.FORGEJO,
                        organizationAndTeamData:
                            context.organizationAndTeamData,
                        correlationId: params.correlationId,
                        teamAutomationId: context.teamAutomationId,
                    })
                    .then((jobId) => {
                        this.logger.log({
                            message:
                                'Code review job enqueued for asynchronous processing',
                            context: ForgejoPullRequestHandler.name,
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
                            context: ForgejoPullRequestHandler.name,
                            error,
                            metadata: {
                                prNumber,
                                repositoryId: repository.id,
                            },
                        });
                    });
            }

            if (
                payload?.action === WebhookForgejoHookIssueAction.SYNCHRONIZED
            ) {
                this.enqueueImplementationCheckUseCase
                    .execute({
                        payload: payload,
                        event: event,
                        organizationAndTeamData:
                            context.organizationAndTeamData,
                        repository: {
                            id: repository.id,
                            name: repository.name,
                        },
                        platformType: PlatformType.FORGEJO,
                        pullRequestNumber: payload?.pull_request?.number,
                        commitSha: payload?.pull_request?.head?.sha,
                        trigger: payload?.action,
                    })
                    .catch((e) => {
                        this.logger.error({
                            message: 'Failed to enqueue implementation check',
                            context: ForgejoPullRequestHandler.name,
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

                // Forgejo `synchronized` pull_request webhooks do not include
                // the previous head SHA. Force-push invalidation runs from the
                // branch `push` event, which provides both `before` and `after`.
            }

            if (payload?.action === WebhookForgejoHookIssueAction.CLOSED) {
                this.generateIssuesFromPrClosedUseCase.execute({
                    ...params,
                    organizationAndTeamData: context?.organizationAndTeamData,
                });

                // Durable sandbox invalidation via outbox (SBX-05).
                // Written in the same DB transaction context so it survives worker crashes.
                const prKey = `${context.organizationAndTeamData.organizationId}:${repository.id}:${payload?.pull_request?.number}`;
                this.outboxRepository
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
                            context: ForgejoPullRequestHandler.name,
                            error: err instanceof Error ? err : undefined,
                            metadata: { prKey },
                        });
                    });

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
                                        },
                                        prNumber: payload?.pull_request?.number,
                                    },
                                );

                            this.enqueueAstGraphUpdateOnMergedUseCase
                                ?.execute({
                                    prNumber: payload?.pull_request?.number,
                                    repoExternalId: repository.id,
                                    repoName: repository.name,
                                    platform: PlatformType.FORGEJO,
                                    baseBranch: baseRef,
                                    newSha: payload?.pull_request
                                        ?.merge_commit_sha,
                                    organizationAndTeamData:
                                        context.organizationAndTeamData,
                                })
                                .catch((e) => {
                                    this.logger.warn({
                                        message: `[AST-GRAPH] Failed to enqueue graph update after PR merge`,
                                        context: ForgejoPullRequestHandler.name,
                                        error: e,
                                    });
                                });
                        }
                    } catch (e) {
                        this.logger.error({
                            message: 'Failed to sync Kody Rules after PR merge',
                            context: ForgejoPullRequestHandler.name,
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
                context: ForgejoPullRequestHandler.name,
                serviceName: ForgejoPullRequestHandler.name,
                metadata: {
                    prNumber,
                    prUrl,
                    ...context,
                },
                message: `Error processing Forgejo pull request #${prNumber}: ${error.message}`,
                error,
            });
            throw error;
        }
    }
    private async handlePush(params: IWebhookEventParams): Promise<void> {
        // Forgejo push webhooks are the only event carrying both previous and
        // current branch heads, so use them to map the branch back to open PRs
        // and detect force-pushes.
        const payload = params.payload as IWebhookForgejoPushEvent;

        await this.recordDefaultBranchPushForRuntime(params);

        const repository = {
            id: String(payload?.repository?.id || ''),
            name:
                payload?.repository?.full_name ||
                payload?.repository?.name ||
                '',
        };
        const branchName = this.normalizeBranchName(payload?.ref);

        if (
            !repository.id ||
            !repository.name ||
            !branchName ||
            !payload?.before ||
            !payload?.after ||
            payload.before === '0000000000000000000000000000000000000000' ||
            payload.after === '0000000000000000000000000000000000000000' ||
            payload.before === payload.after
        ) {
            return;
        }

        const context = await this.webhookContextService.getContext(
            PlatformType.FORGEJO,
            repository.id,
            {
                ...forgejoWebhookSource(payload),
                signature: params.signature,
            },
        );
        if (!context?.organizationAndTeamData) {
            return;
        }

        const openPullRequests = await this.codeManagement.getPullRequests(
            {
                organizationAndTeamData: context.organizationAndTeamData,
                repository,
                filters: {
                    state: PullRequestState.OPENED,
                    branch: branchName,
                },
            },
            PlatformType.FORGEJO,
        );

        for (const pullRequest of openPullRequests ?? []) {
            if (!pullRequest?.number) {
                continue;
            }

            const currentHeadSha = pullRequest.head?.sha;
            if (currentHeadSha && currentHeadSha !== payload.after) {
                continue;
            }

            try {
                const commits =
                    await this.codeManagement.getCommitsForPullRequestForCodeReview(
                        {
                            organizationAndTeamData:
                                context.organizationAndTeamData,
                            repository,
                            prNumber: pullRequest.number,
                        },
                        PlatformType.FORGEJO,
                    );

                const stillContainsPreviousHead = (commits ?? []).some(
                    (commit) => commit?.sha === payload.before,
                );
                if (stillContainsPreviousHead) {
                    continue;
                }

                const prKey = `${context.organizationAndTeamData.organizationId}:${repository.id}:${pullRequest.number}`;
                await this.outboxRepository.create({
                    jobId: undefined,
                    exchange: 'sandbox.events',
                    routingKey: SANDBOX_INVALIDATE_ROUTING_KEY,
                    payload: {
                        prKey,
                        reason: 'force_pushed',
                    } satisfies SandboxInvalidatePayload,
                });
            } catch (error) {
                this.logger.warn({
                    message:
                        '[SBX-05] Failed to evaluate Forgejo push invalidation',
                    context: ForgejoPullRequestHandler.name,
                    error: error instanceof Error ? error : undefined,
                    metadata: {
                        repositoryId: repository.id,
                        pullRequestNumber: pullRequest.number,
                        previousHeadSha: payload.before,
                        currentHeadSha: payload.after,
                    },
                });
            }
        }
    }

    private normalizeBranchName(ref: string | undefined): string {
        if (!ref?.startsWith('refs/heads/')) {
            return '';
        }

        return ref.slice('refs/heads/'.length);
    }

    /**
     * Process comment events from Forgejo
     */
    private async handleComment(params: IWebhookEventParams): Promise<void> {
        // TODO: swap to using typed payload but Partial<Repository> is typed as string instead of int
        // const payload = params.payload as IWebhookForgejoIssueCommentEvent;
        // const event = params.event;
        const { payload, event } = params;

        const prNumber = payload?.pull_request?.id;

        try {
            // Extract comment data
            const mappedPlatform = getMappedPlatform(PlatformType.FORGEJO);

            if (!mappedPlatform) {
                this.logger.error({
                    message: 'Could not get mapped platform for Forgejo.',
                    serviceName: ForgejoPullRequestHandler.name,
                    metadata: {
                        prNumber,
                    },
                    context: ForgejoPullRequestHandler.name,
                });
                return;
            }

            const comment = mappedPlatform.mapComment({ payload });

            if (
                !comment ||
                !comment.body ||
                payload?.action === WebhookForgejoCommentAction.DELETED
            ) {
                this.logger.debug({
                    message:
                        'Comment body empty or action is deleted, skipping.',
                    serviceName: ForgejoPullRequestHandler.name,
                    metadata: {
                        prNumber,
                    },
                    context: ForgejoPullRequestHandler.name,
                });
                return;
            }

            // `@kody runtime` goes to the Runtime trigger, not to a review or
            // the chat, on a repository in a Runtime environment: only a new
            // comment asks (an edit does not run it again), and never Kody's
            // own. Anywhere else it stays a chat mention.
            const runtimeCtx = isRuntimeCommand(comment.body)
                ? await this.runtime.commandContext(
                      String(payload?.repository?.id ?? ''),
                      {
                          ...forgejoWebhookSource(payload),
                          signature: params.signature,
                      },
                  )
                : undefined;
            if (runtimeCtx) {
                const number =
                    payload?.issue?.number ?? payload?.pull_request?.number;
                const isPullRequest =
                    payload?.is_pull === true ||
                    !!payload?.issue?.pull_request ||
                    !!payload?.pull_request;
                if (
                    payload?.action === WebhookForgejoCommentAction.CREATED &&
                    number &&
                    isPullRequest &&
                    // Kody's own Runtime comments carry this marker.
                    !/<!--\s*kody-runtime:/i.test(comment.body) &&
                    !isBotLogin(payload?.sender?.login)
                ) {
                    await this.recordPullRequestEventForRuntime({
                        organizationAndTeamData: runtimeCtx,
                        payload,
                        prNumber: number,
                        event: 'comment',
                        commenter: {
                            id: payload?.sender?.id?.toString(),
                            login: payload?.sender?.login,
                        },
                        commentId: payload?.comment?.id,
                        ...runtimeCommandOptions(comment.body),
                        correlationId: params.correlationId,
                    });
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

            if (isStartCommand && !hasMarker) {
                this.logger.log({
                    message: `@kody start command detected in Forgejo comment for PR#${pullRequest?.number}`,
                    serviceName: ForgejoPullRequestHandler.name,
                    metadata: {
                        prNumber,
                    },
                    context: ForgejoPullRequestHandler.name,
                });

                let pullRequestData = null;
                if (
                    payload?.pull_request &&
                    payload?.issue &&
                    payload?.issue?.number
                ) {
                    const repository = {
                        id: String(payload?.repository?.id),
                        name: payload?.repository?.full_name,
                    };

                    const userGitId = payload?.sender?.id?.toString();

                    const context = await this.webhookContextService.getContext(
                        PlatformType.FORGEJO,
                        String(repository.id),
                        {
                            ...forgejoWebhookSource(payload),
                            signature: params.signature,
                        },
                    );

                    if (!context?.organizationAndTeamData) {
                        this.logger.warn({
                            message: `No active code review found for PR #${payload.issue.number} via command`,
                            context: ForgejoPullRequestHandler.name,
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
                                serviceName: ForgejoPullRequestHandler.name,
                                metadata: {
                                    prNumber,
                                    repository,
                                },
                                context: ForgejoPullRequestHandler.name,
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

                    await this.savePullRequestUseCase.execute(updatedParams);

                    if (
                        this.enqueueCodeReviewJobUseCase &&
                        context?.organizationAndTeamData
                    ) {
                        const jobId =
                            await this.enqueueCodeReviewJobUseCase.execute({
                                codeManagementPayload: updatedParams.payload,
                                event: event,
                                platformType: PlatformType.FORGEJO,
                                organizationAndTeamData:
                                    context?.organizationAndTeamData,
                                teamAutomationId: context.teamAutomationId,
                                correlationId: params.correlationId,
                            });

                        this.logger.log({
                            message:
                                'Code review job enqueued from command for asynchronous processing',
                            context: ForgejoPullRequestHandler.name,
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
                isKodyMentionNonReview(comment.body)
            ) {
                this.chatWithKodyFromGitUseCase.execute(params);
                return;
            }
        } catch (error) {
            this.logger.error({
                message: 'Error processing Forgejo pull request comment',
                serviceName: ForgejoPullRequestHandler.name,
                metadata: {
                    prNumber,
                },
                context: ForgejoPullRequestHandler.name,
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
            platform: PlatformType.FORGEJO,
        });
        return this.runtimeEvents;
    }

    private runtimeEvents?: RuntimeWebhookEvents;

    /** A draft PR whose WIP prefix was dropped: only the Runtime reads it, never a review. */
    private async handleReadyForReview(
        params: IWebhookEventParams,
    ): Promise<void> {
        const { payload } = params;
        if (!this.runtime.enabled) return;
        const context = await this.webhookContextService.getContext(
            PlatformType.FORGEJO,
            String(payload?.repository?.id),
            { ...forgejoWebhookSource(payload), signature: params.signature },
        );
        if (!context?.organizationAndTeamData) return;
        await this.recordPullRequestEventForRuntime({
            organizationAndTeamData: context.organizationAndTeamData,
            payload,
            prNumber: payload?.pull_request?.number || payload?.number,
            event: 'ready_for_review',
            correlationId: params.correlationId,
        });
    }

    /** A push to the repository's default branch, for the Runtime (R6). */
    private async recordDefaultBranchPushForRuntime(
        params: IWebhookEventParams,
    ): Promise<void> {
        const push = defaultBranchPushOf(params.event, params.payload);
        const repository = params.payload?.repository;
        if (
            !this.runtime.enabled ||
            !push ||
            !repository?.id ||
            !repository?.full_name
        ) {
            return;
        }
        await this.runtime.recordDefaultBranchPush({
            platform: PlatformType.FORGEJO,
            // The product stores a Forgejo repository as owner/repo.
            repository: {
                id: String(repository.id),
                name: repository.full_name,
                fullName: repository.full_name,
            },
            branch: push.branch,
            headSha: push.after,
            correlationId: params.correlationId,
            source: {
                ...forgejoWebhookSource(params.payload),
                signature: params.signature,
            },
        });
    }

    private async recordPullRequestEventForRuntime(input: {
        organizationAndTeamData: { organizationId?: string; teamId?: string };
        payload: any;
        prNumber: number;
        event: RuntimePullRequestEvent;
        commenter?: { id?: string; login?: string };
        commentId?: unknown;
        flows?: true;
        /** `@kody proof legacy`: the environments the comment names. */
        environments?: string[];
        correlationId?: string;
    }): Promise<void> {
        if (!this.runtime.enabled) return;
        const { payload } = input;
        // An issue_comment carries the PR as `issue` (head sha absent): the trigger reads the head back.
        const pr = payload?.pull_request ?? payload?.issue;
        const fullName = payload?.repository?.full_name;
        await this.runtime.recordPullRequestEvent({
            organizationAndTeamData: input.organizationAndTeamData,
            repository: {
                id: String(payload?.repository?.id ?? ''),
                name: fullName,
                ...(fullName ? { fullName } : {}),
            },
            prNumber: input.prNumber,
            event: input.event,
            headSha: payload?.pull_request?.head?.sha,
            draft: payload?.pull_request?.draft,
            labels: (Array.isArray(pr?.labels) ? pr.labels : []).map(
                (l: { name?: unknown }) => l?.name as string,
            ),
            ...(pr?.user
                ? {
                      author: {
                          login: pr.user.login,
                          isBot: isBotLogin(pr.user.login),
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
