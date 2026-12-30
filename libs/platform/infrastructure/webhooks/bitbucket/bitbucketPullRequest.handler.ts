import { createLogger } from '@libs/core/log/logger';
import { reviewCommandAccess } from '@libs/platform/application/services/commenter-access';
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

import { EnqueueAstGraphUpdateOnMergedUseCase } from '@libs/code-review/application/use-cases/enqueue-ast-graph-update-on-merged.use-case';
import { EnqueueImplementationCheckUseCase } from '@libs/code-review/application/use-cases/enqueue-implementation-check.use-case';
import {
    isForceReviewCommand,
    isKodyMentionNonReview,
    runtimeCommandOptions,
    isRuntimeCommand,
    isReviewCommand,
    parseReviewDirective,
    requestedReviewModeOf,
    parseCustomAgentCommand,
} from '@libs/common/utils/codeManagement/codeCommentMarkers';
import { isNewThreadReply } from '@libs/common/utils/codeManagement/threadReply';
import {
    bitbucketWebhookSource,
    getMappedPlatform,
} from '@libs/common/utils/webhooks';
import { PlatformType } from '@libs/core/domain/enums/platform-type.enum';
import { PullRequestClosedEvent } from '@libs/core/domain/events/pull-request-closed.event';
import { EnqueueCodeReviewJobUseCase } from '@libs/core/workflow/application/use-cases/enqueue-code-review-job.use-case';
import { GenerateIssuesFromPrClosedUseCase } from '@libs/issues/application/use-cases/generate-issues-from-pr-closed.use-case';
import { WebhookContextService } from '@libs/platform/application/services/webhook-context.service';
import { codeHostCredentialRefusal } from '@libs/platform/infrastructure/adapters/services/code-host-credential-refusal';
import { ChatWithKodyFromGitUseCase } from '@libs/platform/application/use-cases/codeManagement/chatWithKodyFromGit.use-case';
import {
    IWebhookEventHandler,
    IWebhookEventParams,
} from '@libs/platform/domain/platformIntegrations/interfaces/webhook-event-handler.interface';
import {
    IWebhookBitbucketDataCenterPullRequestEvent,
    IWebhookBitbucketPullRequestEvent,
} from '@libs/platform/domain/platformIntegrations/types/webhooks/webhooks-bitbucket.type';
import { SavePullRequestUseCase } from '@libs/platformData/application/use-cases/pullRequests/save.use-case';
import {
    IPullRequestsService,
    PULL_REQUESTS_SERVICE_TOKEN,
} from '@libs/platformData/domain/pullRequests/contracts/pullRequests.service.contracts';
import { CodeManagementService } from '../../adapters/services/codeManagement.service';
import { isKodyAuthoredBody } from '@libs/common/utils/kody-identifiers';
import {
    RUNTIME_PULL_REQUEST_GATE_TOKEN,
    type RuntimePullRequestGate,
} from '@libs/runtime-publish/domain/pull-request-observation-gate';
import {
    RuntimeWebhookEvents,
    type RuntimePullRequestEvent,
} from '../runtime-webhook-events';
import {
    APPROVAL_RECHECK_TOKEN,
    type IApprovalRecheck,
} from '@libs/code-review/domain/approval/approval-recheck.contract';

/** The Runtime event of a pull request webhook (Cloud and Data Center); undefined when it is none. */
const RUNTIME_PR_EVENTS: Record<string, RuntimePullRequestEvent> = {
    'pullrequest:created': 'opened',
    'pullrequest:updated': 'synchronize',
    'pullrequest:fulfilled': 'closed',
    'pullrequest:rejected': 'closed',
    'pr:opened': 'opened',
    'pr:from_ref_updated': 'synchronize',
    'pr:merged': 'closed',
    'pr:declined': 'closed',
};

/** The Runtime's facts of a Bitbucket pull request (Cloud `pullrequest`, Data Center `pullRequest` normalized to it). */
export function bitbucketRuntimePullRequestFacts(payload: any): {
    headSha?: string;
    draft?: boolean;
    author?: { login?: string; isBot: boolean };
} {
    const pr = payload?.pullrequest;
    if (payload?.isDataCenterEvent) {
        const user = pr?.author?.user;
        return {
            headSha: pr?.fromRef?.latestCommit,
            ...(typeof pr?.draft === 'boolean' ? { draft: pr.draft } : {}),
            ...(user
                ? {
                      author: {
                          login: user.name ?? user.slug,
                          isBot: user.type === 'SERVICE',
                      },
                  }
                : {}),
        };
    }
    const author = pr?.author;
    return {
        // Cloud abbreviates it (12 chars): the recorder then omits it and the trigger reads the head back.
        headSha: pr?.source?.commit?.hash,
        ...(typeof pr?.draft === 'boolean' ? { draft: pr.draft } : {}),
        ...(author
            ? {
                  author: {
                      login: author.account_id ?? author.nickname,
                      isBot: author.type === 'app_user',
                  },
              }
            : {}),
    };
}

/**
 * The commit a merge produced. On Data Center `toRef.latestCommit` is the
 * target tip before the merge, which a graph build can already contain while
 * missing the merge itself, so it must not stand in for the merge commit.
 */
export function bitbucketMergeCommitSha(payload: any): string | undefined {
    return payload?.isDataCenterEvent
        ? payload?.pullrequest?.properties?.mergeCommit?.id
        : payload?.pullrequest?.merge_commit?.hash;
}

/**
 * Handler for Bitbucket webhook events.
 * Processes both pull request and comment events.
 */
@Injectable()
export class BitbucketPullRequestHandler implements IWebhookEventHandler {
    private readonly logger = createLogger(BitbucketPullRequestHandler.name);
    constructor(
        private readonly webhookContextService: WebhookContextService,
        @Inject(PULL_REQUESTS_SERVICE_TOKEN)
        private readonly pullRequestsService: IPullRequestsService,
        private readonly savePullRequestUseCase: SavePullRequestUseCase,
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
        // elsewhere the approval cron picks resolved comments up.
        @Optional()
        @Inject(APPROVAL_RECHECK_TOKEN)
        private readonly approvalRecheck?: IApprovalRecheck,
    ) {}

    /**
     * Checks if this handler can process the given webhook event.
     * @param params The webhook event parameters.
     * @returns True if this handler can process the event, false otherwise.
     */
    public canHandle(params: IWebhookEventParams): boolean {
        return (
            params.platformType === PlatformType.BITBUCKET &&
            ([
                // cloud events
                'pullrequest:created',
                'pullrequest:updated',
                'pullrequest:fulfilled',
                'pullrequest:rejected',
                'pullrequest:comment_created',

                // data center events
                'pr:opened',
                'pr:modified',
                'pr:reviewer:updated',
                'pr:comment:added',
                'pr:merged',
                'pr:declined',
            ].includes(params.event) ||
                // Only the approval re-check reads a resolved comment (Cloud;
                // Data Center sends no such event).
                (!!this.approvalRecheck &&
                    params.event === 'pullrequest:comment_resolved') ||
                // Only the Runtime reads these: new commits on a Data Center
                // PR, and pushes (the default branch's environment setup).
                (!!this.runtimeGate &&
                    [
                        'pr:from_ref_updated',
                        'repo:push',
                        'repo:refs_changed',
                    ].includes(params.event)))
        );
    }

    /**
     * Processes Bitbucket webhook events.
     * @param params The webhook event parameters.
     */
    public async execute(params: IWebhookEventParams): Promise<void> {
        const { event } = params;

        switch (event) {
            case 'pullrequest:comment_created':
            case 'pr:comment:added':
                await this.handleComment(params);
                break;
            case 'pullrequest:created':
            case 'pr:opened':
            case 'pullrequest:updated':
            case 'pr:modified':
            case 'pullrequest:fulfilled':
            case 'pr:merged':
            case 'pullrequest:rejected':
            case 'pr:declined':
                await this.handlePullRequest(params);
                break;
            case 'pullrequest:comment_resolved':
                await this.recheckApproval(params);
                break;
            case 'pr:from_ref_updated':
                await this.recordDataCenterSourceUpdateForRuntime(params);
                break;
            case 'repo:push':
            case 'repo:refs_changed':
                await this.recordDefaultBranchPushForRuntime(params);
                break;
            default:
                this.logger.warn({
                    message: `Unsupported Bitbucket event: ${event}`,
                    serviceName: BitbucketPullRequestHandler.name,
                    context: BitbucketPullRequestHandler.name,
                    metadata: {
                        event,
                    },
                });
        }
    }

    /**
     * A resolved comment can be what an approval was waiting for: the PR is
     * decided again now instead of at the next cron pass.
     */
    private async recheckApproval(params: IWebhookEventParams): Promise<void> {
        const { payload } = params;
        const pullRequest = payload?.pullrequest;
        if (!this.approvalRecheck || !pullRequest?.id) return;
        if (pullRequest.state && pullRequest.state !== 'OPEN') return;
        const repositoryId = String(payload?.repository?.uuid ?? '').replace(
            /[{}]/g,
            '',
        );
        const context = await this.webhookContextService.getContext(
            PlatformType.BITBUCKET,
            repositoryId,
            { ...bitbucketWebhookSource(payload), signature: params.signature },
        );
        if (!context?.organizationAndTeamData) return;

        const commentId = payload?.comment?.id;
        await this.approvalRecheck.recheck({
            platformType: PlatformType.BITBUCKET,
            organizationAndTeamData: context.organizationAndTeamData,
            teamAutomationId: context.teamAutomationId,
            repository: { id: repositoryId, name: payload?.repository?.name },
            prNumber: pullRequest.id,
            trigger: {
                kind: 'thread_resolved',
                commentId: commentId == null ? undefined : String(commentId),
            },
            correlationId: params.correlationId,
        });
    }

    private async handlePullRequest(
        params: IWebhookEventParams,
    ): Promise<void> {
        const { payload, event } = params;
        const isDataCenterEvent = payload?.isDataCenterEvent ?? false;

        const mappedPlatform = getMappedPlatform(PlatformType.BITBUCKET);
        const mappedPR = mappedPlatform?.mapPullRequest({
            payload,
        });
        const mappedRepo = mappedPlatform?.mapRepository({
            payload,
        });

        const prId = mappedPR?.number ?? payload?.pullrequest?.id;
        const prUrl =
            mappedPR?.url ??
            (isDataCenterEvent ? '' : payload?.pullrequest?.links?.html?.href);

        this.logger.log({
            context: BitbucketPullRequestHandler.name,
            serviceName: BitbucketPullRequestHandler.name,
            metadata: {
                prId,
                prUrl,
                event,
            },
            message: `Processing Bitbucket '${event}' event for PR #${prId} (${
                prUrl || 'URL not found'
            })`,
        });

        const repository = {
            id: (mappedRepo?.id ?? payload?.repository?.uuid)?.replace(
                /[{}]/g,
                '',
            ),
            name: mappedRepo?.name ?? payload?.repository?.name,
            fullName: mappedRepo?.fullName ?? payload?.repository?.full_name,
        };

        const context = await this.webhookContextService.getContext(
            PlatformType.BITBUCKET,
            String(repository.id),
            {
                ...bitbucketWebhookSource(payload),
                signature: params.signature,
            },
        );

        // If no active automation found, complete the webhook processing immediately
        if (!context?.organizationAndTeamData) {
            this.logger.log({
                message: `No active automation found for repository, completing webhook processing`,
                context: BitbucketPullRequestHandler.name,
                metadata: {
                    prId,
                    repositoryId: repository.id,
                    repositoryName: repository.name,
                },
            });
            return;
        }

        await this.recordPullRequestEventForRuntime(
            params,
            context.organizationAndTeamData,
            repository,
            prId,
        );

        try {
            // Check if we should trigger code review based on the PR event
            const shouldTrigger = await this.shouldTriggerCodeReview(params);

            if (shouldTrigger) {
                await this.savePullRequestUseCase.execute({
                    ...params,
                    organizationAndTeamData: context?.organizationAndTeamData,
                });

                const action =
                    mappedPlatform?.mapAction({ payload, event }) ?? event;
                const isOpened =
                    action === 'OPENED' ||
                    event === 'pullrequest:created' ||
                    event === 'pr:opened';
                const isUpdated =
                    action === 'UPDATED' ||
                    event === 'pullrequest:updated' ||
                    event === 'pr:modified';

                // For created/updated events, also trigger automation
                if (isOpened || isUpdated) {
                    if (isUpdated) {
                        if (context.organizationAndTeamData) {
                            this.enqueueImplementationCheckUseCase
                                .execute({
                                    payload: payload,
                                    event: event,
                                    platformType: PlatformType.BITBUCKET,
                                    organizationAndTeamData:
                                        context.organizationAndTeamData,
                                    repository: {
                                        id: repository.id,
                                        name: repository.name,
                                    },
                                    pullRequestNumber: prId,
                                    commitSha: isDataCenterEvent
                                        ? payload?.pullrequest?.fromRef
                                              ?.latestCommit
                                        : payload?.pullrequest?.source?.commit
                                              ?.hash,
                                    trigger: 'synchronize',
                                })
                                .catch((e) => {
                                    this.logger.error({
                                        message:
                                            'Failed to enqueue implementation check',
                                        context:
                                            BitbucketPullRequestHandler.name,
                                        error: e,
                                        metadata: {
                                            repository,
                                            pullRequestNumber: prId,
                                            organizationAndTeamData:
                                                context.organizationAndTeamData,
                                        },
                                    });
                                });
                        }
                    }

                    if (
                        this.enqueueCodeReviewJobUseCase &&
                        context.organizationAndTeamData
                    ) {
                        this.enqueueCodeReviewJobUseCase
                            .execute({
                                codeManagementPayload: params.payload,
                                event: params.event,
                                platformType: PlatformType.BITBUCKET,
                                organizationAndTeamData:
                                    context.organizationAndTeamData,
                                correlationId: params.correlationId,
                                teamAutomationId: context.teamAutomationId,
                            })
                            .then((jobId) => {
                                this.logger.log({
                                    message:
                                        'Code review job enqueued for asynchronous processing',
                                    context: BitbucketPullRequestHandler.name,
                                    metadata: {
                                        jobId,
                                        prId,
                                        repositoryId: repository.id,
                                    },
                                });
                            })
                            .catch((error) => {
                                this.logger.error({
                                    message:
                                        'Failed to enqueue code review job',
                                    context: BitbucketPullRequestHandler.name,
                                    error,
                                    metadata: {
                                        prId,
                                        repositoryId: repository.id,
                                        organizationAndTeamData:
                                            context.organizationAndTeamData,
                                    },
                                });
                            });
                    } else {
                        this.logger.log({
                            message:
                                'Skipping code review job enqueue (missing org/team or enqueue use case)',
                            context: BitbucketPullRequestHandler.name,
                            metadata: {
                                ...context,
                                hasOrgAndTeam:
                                    !!context.organizationAndTeamData,
                                prId,
                                repositoryId: repository.id,
                            },
                        });
                    }
                }
            } else {
                // For events that don't trigger code review, just save the state
                const pullRequest = await this.savePullRequestUseCase.execute({
                    ...params,
                    organizationAndTeamData: context?.organizationAndTeamData,
                });

                if (pullRequest && pullRequest.status === 'closed') {
                    this.generateIssuesFromPrClosedUseCase.execute({
                        ...params,
                        organizationAndTeamData:
                            context?.organizationAndTeamData,
                    });

                    // Durable sandbox invalidation via outbox (SBX-05).
                    const prKey = `${context.organizationAndTeamData.organizationId}:${repository.id}:${payload?.pullrequest?.id}`;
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
                                context: BitbucketPullRequestHandler.name,
                                error: err instanceof Error ? err : undefined,
                                metadata: { prKey },
                            });
                        });

                    // TODO(SBX-05): Bitbucket 'pullrequest:updated' events do not distinguish
                    // force-push from regular push — no force-push outbox write is added here.

                    const merged = payload?.pullrequest?.state === 'MERGED';

                    let changedFiles:
                        | Array<{
                              filename: string;
                              previous_filename?: string;
                              status: string;
                          }>
                        | undefined;

                    if (merged) {
                        try {
                            if (context.organizationAndTeamData) {
                                const baseRef =
                                    mappedPR?.base?.ref ??
                                    payload?.pullrequest?.destination?.branch
                                        ?.name;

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
                                                prNumber: prId,
                                            },
                                        );

                                    this.enqueueAstGraphUpdateOnMergedUseCase
                                        ?.execute({
                                            prNumber: prId,
                                            repoExternalId: repository.id,
                                            repoName: repository.name,
                                            platform: PlatformType.BITBUCKET,
                                            baseBranch: baseRef,
                                            newSha: bitbucketMergeCommitSha(
                                                payload,
                                            ),
                                            organizationAndTeamData:
                                                context.organizationAndTeamData,
                                        })
                                        .catch((e) => {
                                            this.logger.warn({
                                                message: `[AST-GRAPH] Failed to enqueue graph update after PR merge`,
                                                context:
                                                    BitbucketPullRequestHandler.name,
                                                error: e,
                                            });
                                        });
                                }
                            }
                        } catch (e) {
                            this.logger.error({
                                message:
                                    'Failed to sync Kody Rules after PR merge',
                                context: BitbucketPullRequestHandler.name,
                                error: e,
                                metadata: {
                                    organizationAndTeamData:
                                        context.organizationAndTeamData,
                                    repository,
                                    pullRequestNumber: prId,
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
                                prId,
                                changedFiles || [],
                                merged,
                            ),
                        );
                    }
                }
            }
        } catch (error) {
            this.logger.error({
                context: BitbucketPullRequestHandler.name,
                serviceName: BitbucketPullRequestHandler.name,
                message: `Error processing Bitbucket pull request #${prId}: ${error.message}`,
                metadata: {
                    prId,
                    prUrl,
                    event,
                },
                error,
            });
            throw error;
        }
    }

    private async handleComment(params: IWebhookEventParams): Promise<void> {
        const { payload } = params;
        const isDataCenterEvent = payload?.isDataCenterEvent ?? false;

        // Initialize mapper early
        const mappedPlatform = getMappedPlatform(PlatformType.BITBUCKET);

        if (!mappedPlatform) {
            this.logger.error({
                message: 'Could not get mapped platform for Bitbucket.',
                serviceName: BitbucketPullRequestHandler.name,
                metadata: {
                    prId: payload?.pullrequest?.id,
                },
                context: BitbucketPullRequestHandler.name,
            });
            return;
        }

        // Use mapper to extract PR and Repository data safely
        const mappedPR = mappedPlatform.mapPullRequest({
            payload,
        });
        const mappedRepo = mappedPlatform.mapRepository({
            payload,
        });

        // Safely extract PR ID
        const prId = mappedPR?.number ?? payload?.pullrequest?.id;

        // Extract and format Repository ID/Name with strict Cloud fallbacks to guarantee 0% regression
        const rawRepoId =
            mappedRepo?.id ??
            (isDataCenterEvent
                ? payload?.pullrequest?.toRef?.repository?.id?.toString()
                : payload?.repository?.uuid);

        const repository = {
            id: rawRepoId?.replace(/[{}]/g, ''),
            name:
                mappedRepo?.name ??
                (isDataCenterEvent
                    ? payload?.pullrequest?.toRef?.repository?.name
                    : payload?.repository?.name),
        };

        const context = await this.webhookContextService.getContext(
            PlatformType.BITBUCKET,
            String(repository.id),
            {
                ...bitbucketWebhookSource(payload),
                signature: params.signature,
            },
        );

        try {
            // Map the comment (handles both DC and Cloud via your updated mapper)
            const comment = mappedPlatform.mapComment({
                payload,
            });

            if (!comment || !comment.body || payload?.action === 'deleted') {
                this.logger.debug({
                    message:
                        'Comment body empty or action is deleted, skipping.',
                    serviceName: BitbucketPullRequestHandler.name,
                    metadata: {
                        prId,
                    },
                    context: BitbucketPullRequestHandler.name,
                });
                return;
            }

            // `@kody runtime` goes to the Runtime trigger, not to a review or
            // the chat, on a repository in a Runtime environment. Each comment
            // webhook is a new comment (edits are other events); a bot's or
            // Kody's own comment never asks.
            const runtimeCtx = isRuntimeCommand(comment.body)
                ? await this.runtime.commandContext(
                      String(repository.id ?? ''),
                      {
                          ...bitbucketWebhookSource(payload),
                          signature: params.signature,
                      },
                  )
                : undefined;
            if (runtimeCtx) {
                const commenter = isDataCenterEvent
                    ? payload?.comment?.author
                    : payload?.actor;
                const isBot = isDataCenterEvent
                    ? commenter?.type === 'SERVICE'
                    : commenter?.type === 'app_user';
                if (commenter && !isBot && !isKodyAuthoredBody(comment.body)) {
                    await this.runtime.recordPullRequestEvent({
                        organizationAndTeamData: runtimeCtx,
                        repository: {
                            id: String(repository.id),
                            name: repository.name,
                            ...(mappedRepo?.fullName
                                ? { fullName: mappedRepo.fullName }
                                : {}),
                        },
                        prNumber: Number(prId),
                        event: 'comment',
                        ...bitbucketRuntimePullRequestFacts(payload),
                        commenter: isDataCenterEvent
                            ? {
                                  id: commenter.id?.toString(),
                                  login: commenter.name ?? commenter.slug,
                              }
                            : {
                                  id: commenter.uuid?.replace(/[{}]/g, ''),
                                  login:
                                      commenter.account_id ??
                                      commenter.nickname,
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

            // Bitbucket-specific: Verify if the comment is a review marker (emoji or API generated)
            const emojiPattern = /(?:👍|👎)/u;
            const apiGeneratedPattern = /(?:kody code-review)/i;
            const hasMarker =
                emojiPattern.test(comment.body) ||
                apiGeneratedPattern.test(comment.body);

            if (isStartCommand && !hasMarker) {
                this.logger.log({
                    message: `@kody start command detected in Bitbucket comment for PR#${prId}`,
                    serviceName: BitbucketPullRequestHandler.name,
                    metadata: {
                        prId,
                    },
                    context: BitbucketPullRequestHandler.name,
                });

                const updatedParams = {
                    ...params,
                    organizationAndTeamData: context?.organizationAndTeamData,
                    payload: {
                        ...payload,
                        action: 'synchronize',
                        origin: isForceCommand ? 'command-force' : 'command',
                        triggerCommentId: comment?.id,
                        reviewDirective: parseReviewDirective(comment.body),
                        requestedReviewMode: requestedReviewModeOf(
                            comment.body,
                        ),
                        requestedReviewModeAccess: await reviewCommandAccess(
                            this.codeManagement,
                            params,
                            context?.organizationAndTeamData,
                            requestedReviewModeOf(comment.body),
                        ),
                        onlyCustomAgent: customAgentSlug,
                    },
                };

                await this.savePullRequestUseCase.execute(updatedParams);
                if (context?.organizationAndTeamData) {
                    await this.enqueueCodeReviewJobUseCase.execute({
                        codeManagementPayload: updatedParams.payload,
                        event: updatedParams.event,
                        platformType: PlatformType.BITBUCKET,
                        organizationAndTeamData:
                            context.organizationAndTeamData,
                        correlationId: params.correlationId,
                        teamAutomationId: context.teamAutomationId,
                    });
                }
                return;
            }

            if (
                !isStartCommand &&
                !hasMarker &&
                (isKodyMentionNonReview(comment.body) ||
                    isNewThreadReply(
                        PlatformType.BITBUCKET,
                        params.event,
                        payload,
                    ))
            ) {
                this.chatWithKodyFromGitUseCase.execute(params);
                return;
            }
        } catch (error) {
            this.logger.error({
                context: BitbucketPullRequestHandler.name,
                serviceName: BitbucketPullRequestHandler.name,
                message: `Error processing Bitbucket comment for PR #${prId}: ${error.message}`,
                error,
                metadata: {
                    prId,
                },
            });
            throw error;
        }
    }

    /**
     * Determines if code review should be triggered based on the pull request payload.
     * @param params The webhook event parameters.
     * @returns True if code review should be triggered, false otherwise.
     */
    private async shouldTriggerCodeReview(
        params: IWebhookEventParams,
    ): Promise<boolean> {
        const { event, payload, platformType } = params;

        // Verify if it's a valid pull request event
        if (!this.isBitbucketPullRequestEvent(payload)) {
            return false;
        }

        const pullrequest = payload.pullrequest;
        const mappedPlatform = getMappedPlatform(PlatformType.BITBUCKET);
        const mappedRepo = mappedPlatform?.mapRepository({
            payload,
        });

        const repoId = (
            mappedRepo?.id ?? (payload as any)?.repository?.uuid
        )?.replace(/[{}]/g, '');
        const repoName = mappedRepo?.name ?? (payload as any)?.repository?.name;

        const context = await this.webhookContextService.getContext(
            platformType,
            repoId,
            {
                ...bitbucketWebhookSource(payload),
                signature: params.signature,
            },
        );

        const organizationAndTeamData = context?.organizationAndTeamData;

        if (!organizationAndTeamData) {
            this.logger.debug({
                message: `No integration configs found for repository ${repoName} (${repoId})`,
                context: BitbucketPullRequestHandler.name,
                serviceName: BitbucketPullRequestHandler.name,
                metadata: {
                    repositoryName: repoName,
                    repositoryId: repoId,
                    platformType,
                    prNumber: pullrequest.id,
                },
            });
            return false;
        }

        const action = mappedPlatform?.mapAction({ payload, event }) ?? event;
        const isUpdated =
            action === 'UPDATED' ||
            event === 'pullrequest:updated' ||
            event === 'pr:modified';

        if (isUpdated) {
            try {
                const pullRequestCommits =
                    await this.codeManagement.getCommitsForPullRequestForCodeReview(
                        {
                            organizationAndTeamData,
                            repository: {
                                id: repoId,
                                name: repoName,
                            },
                            prNumber: pullrequest.id,
                        },
                    );

                const storedPR =
                    await this.pullRequestsService.findByNumberAndRepositoryName(
                        pullrequest.id,
                        repoName,
                        organizationAndTeamData,
                    );

                const isDraft = pullrequest.draft ?? false;
                const wasDraft = storedPR?.isDraft ?? false;

                if (pullrequest.state === 'OPEN' && wasDraft && !isDraft) {
                    return true;
                }

                // null when Bitbucket failed the call (already logged by the
                // service); without commits there is nothing to compare, so the
                // open PR falls through to a review like any other update.
                if (
                    storedPR &&
                    pullrequest.state === 'OPEN' &&
                    pullRequestCommits?.length
                ) {
                    const prCommit =
                        pullRequestCommits[pullRequestCommits.length - 1];
                    const storedPRCommitHashes = storedPR?.commits?.map(
                        (commit) => commit.sha,
                    );
                    if (storedPRCommitHashes?.includes(prCommit?.sha)) {
                        return false;
                    }
                }
            } catch (error) {
                // A refused credential is expected here until the workspace
                // reconnects; the review run records it and tells the owners.
                const refusal = codeHostCredentialRefusal(error);
                const entry = {
                    message: `Error checking PR commits: ${error.message}`,
                    context: BitbucketPullRequestHandler.name,
                    serviceName: BitbucketPullRequestHandler.name,
                    metadata: {
                        organizationAndTeamData,
                        prId: pullrequest.id,
                        event,
                        ...(refusal
                            ? {
                                  reason: 'code_host_credential_rejected',
                                  status: refusal.status,
                              }
                            : {}),
                    },
                    error,
                };
                if (refusal) {
                    this.logger.warn(entry);
                } else {
                    this.logger.error(entry);
                }
                return pullrequest.state === 'OPEN';
            }
        }

        switch (pullrequest.state) {
            case 'OPEN':
                return true;
            case 'MERGED':
                return false;
            case 'DECLINED':
                return false;
            default:
                return false;
        }
    }

    private isBitbucketPullRequestEvent(
        event: any,
    ): event is
        | IWebhookBitbucketPullRequestEvent
        | IWebhookBitbucketDataCenterPullRequestEvent {
        const isBitbucketDataCenterEvent = event?.isDataCenterEvent === true;

        const pullRequest = event?.pullrequest;
        const actor = event?.actor;
        const repository = event?.repository;
        const areUndefined =
            pullRequest === undefined ||
            actor === undefined ||
            (!isBitbucketDataCenterEvent && repository === undefined);

        if (areUndefined) {
            return false;
        }

        return true;
    }
    /** The Runtime's outbox writes (runtime-webhook-events.ts), shared by every platform's handler. */
    private get runtime(): RuntimeWebhookEvents {
        this.runtimeEvents ??= new RuntimeWebhookEvents({
            gate: this.runtimeGate,
            outbox: this.outboxRepository,
            context: this.webhookContextService,
            platform: PlatformType.BITBUCKET,
        });
        return this.runtimeEvents;
    }

    private runtimeEvents?: RuntimeWebhookEvents;

    private async recordPullRequestEventForRuntime(
        params: IWebhookEventParams,
        organizationAndTeamData: { organizationId?: string; teamId?: string },
        repository: { id?: string; name?: string; fullName?: string },
        prId: unknown,
    ): Promise<void> {
        const event = RUNTIME_PR_EVENTS[params.event];
        if (!this.runtime.enabled || !event || !repository?.id) return;
        await this.runtime.recordPullRequestEvent({
            organizationAndTeamData,
            repository: {
                id: String(repository.id),
                name: repository.name,
                ...(repository.fullName
                    ? { fullName: repository.fullName }
                    : {}),
            },
            prNumber: Number(prId),
            event,
            ...bitbucketRuntimePullRequestFacts(params.payload),
            correlationId: params.correlationId,
        });
    }

    /** Data Center `pr:from_ref_updated`: new commits on the PR's source branch (the Runtime's synchronize). */
    private async recordDataCenterSourceUpdateForRuntime(
        params: IWebhookEventParams,
    ): Promise<void> {
        if (!this.runtime.enabled) return;
        const mapped = getMappedPlatform(PlatformType.BITBUCKET);
        const repo = mapped?.mapRepository({ payload: params.payload });
        const prId = mapped?.mapPullRequest({
            payload: params.payload,
        })?.number;
        if (!repo?.id || !prId) return;
        const context = await this.webhookContextService.getContext(
            PlatformType.BITBUCKET,
            String(repo.id),
            {
                ...bitbucketWebhookSource(params.payload),
                signature: params.signature,
            },
        );
        if (!context?.organizationAndTeamData) return;
        await this.recordPullRequestEventForRuntime(
            params,
            context.organizationAndTeamData,
            repo,
            prId,
        );
    }

    /**
     * A push to the repository's default branch (Cloud `repo:push`, Data
     * Center `repo:refs_changed`). Neither payload names the default branch,
     * so it is read from the API, and only for a repository in a Runtime
     * environment.
     */
    private async recordDefaultBranchPushForRuntime(
        params: IWebhookEventParams,
    ): Promise<void> {
        if (!this.runtime.enabled) return;
        const { payload } = params;
        const dataCenter = params.event === 'repo:refs_changed';
        const repo = payload?.repository;
        const repositoryId = dataCenter
            ? repo?.id?.toString()
            : repo?.uuid?.replace(/[{}]/g, '');
        if (!repositoryId || !repo?.name) return;
        const source = dataCenter
            ? {
                  dataCenterRepository: {
                      projectKey: repo?.project?.key,
                      slug: repo?.slug,
                      name: repo?.name,
                  },
                  signature: params.signature,
              }
            : { signature: params.signature };
        const pushed: { branch: string; headSha: string }[] = dataCenter
            ? (payload?.changes ?? [])
                  .filter(
                      (c: any) =>
                          c?.ref?.type === 'BRANCH' && c?.type !== 'DELETE',
                  )
                  .map((c: any) => ({
                      branch: c.ref.displayId,
                      headSha: c.toHash,
                  }))
            : (payload?.push?.changes ?? [])
                  .filter((c: any) => c?.new?.type === 'branch')
                  .map((c: any) => ({
                      branch: c.new.name,
                      headSha: c.new.target?.hash,
                  }));
        const candidates = pushed.filter(
            (p) =>
                typeof p.branch === 'string' &&
                /^[0-9a-f]{40}$/.test(p.headSha ?? ''),
        );
        if (!candidates.length) return;
        const ctx = await this.runtime.commandContext(repositoryId, source);
        if (!ctx?.teamId) return;
        const defaultBranch = await this.codeManagement
            .getDefaultBranch({
                organizationAndTeamData: {
                    organizationId: ctx.organizationId,
                    teamId: ctx.teamId,
                },
                repository: { id: repositoryId, name: repo.name },
                // A confirmed branch only: a fallback name would be read as the answer.
                strict: true,
            } as any)
            .catch(() => undefined);
        const push = candidates.find(
            (p) => !!defaultBranch && p.branch === defaultBranch,
        );
        if (!push) return;
        await this.runtime.recordDefaultBranchPush({
            platform: PlatformType.BITBUCKET,
            repository: {
                id: repositoryId,
                name: repo.name,
                ...(repo.full_name ? { fullName: repo.full_name } : {}),
            },
            branch: push.branch,
            headSha: push.headSha,
            correlationId: params.correlationId,
            source,
        });
    }
}
