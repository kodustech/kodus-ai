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
    hasReviewMarker,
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
    isGitlabDraftToReadyChange,
    type GitlabDraftChangesLike,
} from '@libs/common/utils/webhooks/gitlab-draft.utils';
import { getMappedPlatform } from '@libs/common/utils/webhooks';
import { gitlabWebhookSource } from '@libs/common/utils/webhooks/webhook-source-host';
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
import { CodeManagementService } from '../../adapters/services/codeManagement.service';
import {
    RUNTIME_PULL_REQUEST_GATE_TOKEN,
    type RuntimePullRequestGate,
} from '@libs/runtime-publish/domain/pull-request-observation-gate';
import {
    RuntimeWebhookEvents,
    type RuntimePullRequestEvent,
} from '../runtime-webhook-events';

/** GitLab's project and group access token users (`project_<id>_bot_<hex>`), the bot accounts a webhook names. */
const GITLAB_BOT_USERNAME = /^(?:project|group)_\d+_bot(?:_[0-9a-f]+)?$/i;
import { gitlabDefaultBranchPushOf } from './default-branch-push';
import {
    APPROVAL_RECHECK_TOKEN,
    type ApprovalRecheckTrigger,
    type IApprovalRecheck,
} from '@libs/code-review/domain/approval/approval-recheck.contract';
export { gitlabDefaultBranchPushOf } from './default-branch-push';

/**
 * The Runtime event of a `Merge Request Hook`, or none: open, reopen, close,
 * merge (a closed PR to the Runtime), an update with a new head commit
 * (`synchronize`), and draft to ready (`ready_for_review`).
 */
export function gitlabRuntimeEventOf(
    payload: any,
): RuntimePullRequestEvent | undefined {
    const attributes = payload?.object_attributes ?? {};
    switch (attributes.action) {
        case 'open':
            return 'opened';
        case 'reopen':
            return 'reopened';
        case 'close':
        case 'merge':
            return 'closed';
        case 'update': {
            const head = attributes.last_commit?.id;
            if (head && attributes.oldrev && head !== attributes.oldrev) {
                return 'synchronize';
            }
            return isGitlabDraftToReadyChange(payload?.changes ?? {})
                ? 'ready_for_review'
                : undefined;
        }
        default:
            return undefined;
    }
}

const labelTitles = (labels: unknown): string[] =>
    (Array.isArray(labels) ? labels : [])
        .map((l: any) => (typeof l === 'string' ? l : l?.title))
        .filter((t): t is string => typeof t === 'string');

type GitlabCodeReviewTriggerPayload = {
    readonly object_attributes?: {
        readonly action?: string;
        readonly state?: string;
        readonly last_commit?: { readonly id?: string | null } | null;
        readonly oldrev?: string | null;
    } | null;
    readonly changes?:
        | (GitlabDraftChangesLike & {
              readonly description?: unknown;
          })
        | null;
};

export const shouldTriggerGitlabCodeReview = (
    params: GitlabCodeReviewTriggerPayload,
): boolean => {
    const objectAttributes = params?.object_attributes || {};
    const changes = params?.changes || {};

    // Verify if it's a new MR
    if (objectAttributes.action === 'open') {
        return true;
    }

    // Verify if it's a new commit
    const lastCommitId = objectAttributes.last_commit?.id;
    const oldRev = objectAttributes.oldrev;

    if (lastCommitId && oldRev && lastCommitId !== oldRev) {
        return true;
    }

    // Verify if it's a merge
    if (
        objectAttributes.state === 'merged' ||
        objectAttributes.action === 'merge'
    ) {
        return true;
    }

    // Verify if the PR is closed.
    if (
        objectAttributes.state === 'closed' ||
        objectAttributes.action === 'close'
    ) {
        return true;
    }

    if (
        objectAttributes.action === 'update' &&
        isGitlabDraftToReadyChange(changes)
    ) {
        return true;
    }

    // Ignore if it's an update to the description
    if (objectAttributes.action === 'update' && changes.description) {
        return false;
    }

    // For all other cases, return false
    return false;
};

/** Keys GitLab adds to `changes` that say nothing about what changed. */
const GITLAB_BOOKKEEPING_CHANGES = new Set([
    'updated_at',
    'updated_by_id',
    'last_edited_at',
    'last_edited_by_id',
]);

type GitlabApprovalRecheckPayload = GitlabCodeReviewTriggerPayload & {
    readonly object_attributes?: {
        readonly blocking_discussions_resolved?: boolean | null;
    } | null;
};

/**
 * What an MR `update` that starts no review means to its approval: GitLab
 * sends one with no changes once every thread is resolved, and one with
 * `changes.labels` when the labels change.
 */
export const gitlabApprovalRecheckTriggerOf = (
    payload: GitlabApprovalRecheckPayload,
): ApprovalRecheckTrigger | null => {
    const attributes = payload?.object_attributes ?? {};
    if (attributes.action !== 'update' || attributes.state !== 'opened') {
        return null;
    }
    if (shouldTriggerGitlabCodeReview(payload)) {
        return null;
    }
    const changed = Object.keys(payload?.changes ?? {}).filter(
        (key) => !GITLAB_BOOKKEEPING_CHANGES.has(key),
    );
    if (changed.includes('labels')) {
        return { kind: 'labels_changed' };
    }
    if (
        changed.length === 0 &&
        attributes.blocking_discussions_resolved === true
    ) {
        return { kind: 'threads_resolved' };
    }
    return null;
};

/**
 * Handler for GitLab webhook events.
 * Processes both merge request and comment events.
 */
@Injectable()
export class GitLabMergeRequestHandler implements IWebhookEventHandler {
    private readonly logger = createLogger(GitLabMergeRequestHandler.name);
    constructor(
        private readonly savePullRequestUseCase: SavePullRequestUseCase,
        private readonly webhookContextService: WebhookContextService,
        private readonly chatWithKodyFromGitUseCase: ChatWithKodyFromGitUseCase,
        private readonly generateIssuesFromPrClosedUseCase: GenerateIssuesFromPrClosedUseCase,
        private readonly eventEmitter: EventEmitter2,
        private readonly codeManagement: CodeManagementService,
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
        // elsewhere the approval cron picks these updates up.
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
        if (params.platformType !== PlatformType.GITLAB) {
            return false;
        }
        // Runtime filters candidates by membership and configured branch before recording.
        if (params.event === 'Push Hook') {
            return (
                !!this.runtimeGate &&
                gitlabDefaultBranchPushOf(
                    params.event,
                    params.payload,
                    !!this.runtimeGate?.shouldRecordPush,
                ) !== null
            );
        }
        return ['Merge Request Hook', 'Note Hook'].includes(params.event);
    }

    /**
     * Processes GitLab webhook events.
     * @param params The webhook event parameters.
     */
    public async execute(params: IWebhookEventParams): Promise<void> {
        const { event } = params;

        // Direct to the appropriate method based on the event type
        switch (event) {
            case 'Merge Request Hook':
                await this.handleMergeRequest(params);
                break;
            case 'Note Hook':
                await this.handleComment(params);
                break;
            case 'Push Hook':
                await this.recordDefaultBranchPushForRuntime(params);
                break;
            default:
                this.logger.warn({
                    message: `Unsupported GitLab event: ${event}`,
                    context: GitLabMergeRequestHandler.name,
                });
        }
    }

    private async handleMergeRequest(
        params: IWebhookEventParams,
    ): Promise<void> {
        const { payload, event } = params;
        const mrNumber = payload?.object_attributes?.iid;
        const mrUrl = payload?.object_attributes?.url;

        this.logger.log({
            context: GitLabMergeRequestHandler.name,
            serviceName: GitLabMergeRequestHandler.name,
            message: `Processing GitLab 'Merge Request Hook' event for MR #${mrNumber} (${mrUrl || 'URL not found'})`,
            metadata: { mrNumber, mrUrl },
        });

        const repository = {
            id: String(payload?.project?.id),
            name: payload?.project?.name || payload?.project?.path,
            fullName: payload?.project?.path_with_namespace,
        } as any;

        const mappedPlatform = getMappedPlatform(PlatformType.GITLAB);
        if (!mappedPlatform) {
            this.logger.error({
                message: 'Could not get mapped platform for GitLab.',
                serviceName: GitLabMergeRequestHandler.name,
                metadata: { mrNumber },
                context: GitLabMergeRequestHandler.name,
            });
            return;
        }

        const context = await this.webhookContextService.getContext(
            PlatformType.GITLAB,
            String(payload?.project?.id),
            {
                ...gitlabWebhookSource(payload),
                signature: params.signature,
            },
        );

        // If no active automation found, complete the webhook processing immediately
        if (!context?.organizationAndTeamData) {
            this.logger.warn({
                message: `No active automation found for repository, completing webhook processing. Issue generation and all downstream processing will be skipped.`,
                context: GitLabMergeRequestHandler.name,
                metadata: {
                    mrNumber,
                    mrAction: payload?.object_attributes?.action,
                    repositoryId: repository.id,
                    repositoryName: repository.name,
                },
            });
            return;
        }

        try {
            await this.recordMergeRequestEventForRuntime(
                params,
                context.organizationAndTeamData,
            );

            const triggersReview =
                this.shouldTriggerCodeReviewForGitLab(payload);

            // A reopen starts no review, but the stored MR must open again.
            // When it also triggers one (new commits), that path saves it.
            if (
                !triggersReview &&
                payload?.object_attributes?.action === 'reopen'
            ) {
                await this.savePullRequestUseCase.execute({
                    ...params,
                    organizationAndTeamData: context.organizationAndTeamData,
                });
            }

            // Check if we should trigger code review based on the MR action
            if (triggersReview) {
                await this.savePullRequestUseCase.execute({
                    ...params,
                    organizationAndTeamData: context?.organizationAndTeamData,
                });

                if (
                    this.enqueueCodeReviewJobUseCase &&
                    context.organizationAndTeamData
                ) {
                    this.enqueueCodeReviewJobUseCase
                        .execute({
                            codeManagementPayload: payload,
                            event: params.event,
                            platformType: PlatformType.GITLAB,
                            organizationAndTeamData:
                                context.organizationAndTeamData,
                            correlationId: params.correlationId,
                            teamAutomationId: context.teamAutomationId,
                        })
                        .then((jobId) => {
                            this.logger.log({
                                message:
                                    'Code review job enqueued for asynchronous processing',
                                context: GitLabMergeRequestHandler.name,
                                metadata: {
                                    jobId,
                                    mrNumber,
                                    repositoryId: repository.id,
                                },
                            });
                        })
                        .catch((error) => {
                            this.logger.error({
                                message: 'Failed to enqueue code review job',
                                context: GitLabMergeRequestHandler.name,
                                error,
                                metadata: {
                                    mrNumber,
                                    repositoryId: repository.id,
                                },
                            });
                        });
                } else {
                    this.logger.log({
                        message:
                            'Skipping code review job enqueue (missing org/team or enqueue use case)',
                        context: GitLabMergeRequestHandler.name,
                        metadata: {
                            hasOrgAndTeam: !!context.organizationAndTeamData,
                            mrNumber,
                            repositoryId: repository.id,
                        },
                    });
                }

                if (this.isNewCommitUpdate(payload)) {
                    if (context.organizationAndTeamData) {
                        this.enqueueImplementationCheckUseCase
                            .execute({
                                repository: {
                                    id: repository.id,
                                    name: repository.name,
                                },
                                pullRequestNumber:
                                    payload?.object_attributes?.iid,
                                commitSha:
                                    payload?.object_attributes?.last_commit?.id,
                                trigger: payload?.object_attributes?.action,
                                payload: payload,
                                event: event,
                                organizationAndTeamData:
                                    context.organizationAndTeamData,
                                platformType: PlatformType.GITLAB,
                            })
                            .catch((e) => {
                                this.logger.error({
                                    message:
                                        'Failed to enqueue implementation check',
                                    context: GitLabMergeRequestHandler.name,
                                    error: e,
                                    metadata: {
                                        repository,
                                        pullRequestNumber:
                                            payload?.object_attributes?.iid,
                                    },
                                });
                            });
                    }
                }

                if (payload?.object_attributes?.action === 'merge') {
                    try {
                        await this.generateIssuesFromPrClosedUseCase.execute({
                            ...params,
                            organizationAndTeamData:
                                context?.organizationAndTeamData,
                        });
                    } catch (error) {
                        this.logger.error({
                            message: 'Failed to generate issues from merged MR',
                            context: GitLabMergeRequestHandler.name,
                            error,
                            metadata: {
                                mrNumber,
                                repositoryId: repository.id,
                            },
                        });
                    }

                    let changedFiles:
                        | Array<{
                              filename: string;
                              previous_filename?: string;
                              status: string;
                          }>
                        | undefined;

                    try {
                        if (context.organizationAndTeamData) {
                            const baseRef =
                                payload?.object_attributes?.target_branch;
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
                                            prNumber:
                                                payload?.object_attributes?.iid,
                                        },
                                    );

                                this.enqueueAstGraphUpdateOnMergedUseCase
                                    ?.execute({
                                        prNumber:
                                            payload?.object_attributes?.iid,
                                        repoExternalId: repository.id,
                                        repoName: repository.name,
                                        platform: PlatformType.GITLAB,
                                        baseBranch: baseRef,
                                        newSha:
                                            payload?.object_attributes
                                                ?.merge_commit_sha ??
                                            payload?.object_attributes
                                                ?.last_commit?.id,
                                        organizationAndTeamData:
                                            context.organizationAndTeamData,
                                    })
                                    .catch((e) => {
                                        this.logger.warn({
                                            message: `[AST-GRAPH] Failed to enqueue graph update after MR#${mrNumber} merge`,
                                            context:
                                                GitLabMergeRequestHandler.name,
                                            error: e,
                                        });
                                    });
                            }
                        }
                    } catch (e) {
                        this.logger.error({
                            message: 'Failed to sync Kody Rules after MR merge',
                            context: GitLabMergeRequestHandler.name,
                            error: e,
                        });
                    }

                    if (context.organizationAndTeamData) {
                        // Durable sandbox invalidation via outbox (SBX-05).
                        const prKey = `${context.organizationAndTeamData.organizationId}:${repository.id}:${payload?.object_attributes?.iid}`;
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
                                    context: GitLabMergeRequestHandler.name,
                                    error:
                                        err instanceof Error ? err : undefined,
                                    metadata: { prKey },
                                });
                            });

                        // TODO(SBX-05): GitLab force-push events arrive as 'update' with
                        // oldrev !== last_commit.id — not distinguishable from regular push
                        // in this handler without inspecting forced_push field (not always present).
                        // Add force-push outbox write when GitLab exposes a reliable forced_push flag.

                        this.eventEmitter.emit(
                            'pull-request.closed',
                            new PullRequestClosedEvent(
                                context.organizationAndTeamData,
                                repository,
                                payload?.object_attributes?.iid,
                                changedFiles || [],
                                true,
                            ),
                        );
                    }
                }

                if (payload?.object_attributes?.action === 'close') {
                    if (context.organizationAndTeamData) {
                        // Durable sandbox invalidation via outbox (SBX-05).
                        const prKey = `${context.organizationAndTeamData.organizationId}:${repository.id}:${payload?.object_attributes?.iid}`;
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
                                    context: GitLabMergeRequestHandler.name,
                                    error:
                                        err instanceof Error ? err : undefined,
                                    metadata: { prKey },
                                });
                            });

                        this.eventEmitter.emit(
                            'pull-request.closed',
                            new PullRequestClosedEvent(
                                context.organizationAndTeamData,
                                repository,
                                payload?.object_attributes?.iid,
                                [],
                                false,
                            ),
                        );
                    }
                }

                return;
            } else if (
                payload?.object_attributes?.action === 'close' ||
                payload?.object_attributes?.action === 'merge' ||
                payload?.object_attributes?.action === 'update'
            ) {
                // For closed or merged MRs, just save the state without triggering automation
                await this.savePullRequestUseCase.execute({
                    ...params,
                    organizationAndTeamData: context?.organizationAndTeamData,
                });

                // After the save: the re-check may wait for a check already
                // running on the MR.
                const recheckTrigger = gitlabApprovalRecheckTriggerOf(payload);
                if (recheckTrigger && this.approvalRecheck) {
                    await this.approvalRecheck.recheck({
                        platformType: PlatformType.GITLAB,
                        organizationAndTeamData:
                            context.organizationAndTeamData,
                        teamAutomationId: context.teamAutomationId,
                        repository: {
                            id: repository.id,
                            name: repository.name,
                        },
                        prNumber: mrNumber,
                        trigger: recheckTrigger,
                        correlationId: params.correlationId,
                    });
                }

                if (payload?.object_attributes?.action === 'merge') {
                    this.generateIssuesFromPrClosedUseCase
                        .execute({
                            ...params,
                            organizationAndTeamData:
                                context?.organizationAndTeamData,
                        })
                        .catch((error) => {
                            this.logger.error({
                                message:
                                    'Failed to generate issues from merged MR',
                                context: GitLabMergeRequestHandler.name,
                                error,
                                metadata: {
                                    mrNumber,
                                    repositoryId: repository.id,
                                },
                            });
                        });
                }

                return;
            }
        } catch (error) {
            this.logger.error({
                context: GitLabMergeRequestHandler.name,
                serviceName: GitLabMergeRequestHandler.name,
                metadata: {
                    mrNumber,
                    mrUrl,
                    organizationAndTeamData: context.organizationAndTeamData,
                },
                message: `Error processing GitLab merge request #${mrNumber}: ${error.message}`,
                error,
            });
            throw error;
        }
    }

    /**
     * Processes GitLab comment events
     */
    private async handleComment(params: IWebhookEventParams): Promise<void> {
        const { payload } = params;
        const mrNumber = payload?.object_attributes?.iid;

        const mappedPlatform = getMappedPlatform(PlatformType.GITLAB);
        if (!mappedPlatform) {
            this.logger.error({
                message: 'Could not get mapped platform for GitLab.',
                serviceName: GitLabMergeRequestHandler.name,
                metadata: { mrNumber },
                context: GitLabMergeRequestHandler.name,
            });
            return;
        }
        const context = await this.webhookContextService.getContext(
            PlatformType.GITLAB,
            String(payload?.project?.id),
            {
                ...gitlabWebhookSource(payload),
                signature: params.signature,
            },
        );

        // `getContext` returns null for a project with no active automation --
        // the merge-request path above has guarded this since it was written,
        // and this path did not. A comment from an unintegrated project then
        // threw `Cannot read properties of null (reading 'botUsername')` on
        // the line below, which the consumer turned into a FAILED job: one
        // TypeError, four error lines (handler, processor, router, consumer),
        // and a comment webhook dropped. Production logged 11 of these in 40
        // minutes.
        //
        // Nothing here is actionable without the context -- every branch below
        // needs the bot username to even recognise a command -- so return the
        // same way the sibling path does.
        if (!context?.organizationAndTeamData) {
            this.logger.warn({
                message:
                    'No active automation found for repository, skipping GitLab comment.',
                context: GitLabMergeRequestHandler.name,
                metadata: {
                    mrNumber,
                    projectId: payload?.project?.id,
                },
            });
            return;
        }

        try {
            // Note Hook fires only on new comments. GitLab 13.x omits
            // the action field, so treat missing action as 'create'.
            // Gate on noteable_type to ignore issue/snippet/commit notes.
            if (
                payload?.object_attributes?.noteable_type === 'MergeRequest' &&
                (!payload?.object_attributes?.action ||
                    payload?.object_attributes?.action === 'create')
            ) {
                const comment = mappedPlatform.mapComment({ payload });
                if (!comment || !comment.body) {
                    this.logger.debug({
                        message: 'Comment body empty, skipping.',
                        serviceName: GitLabMergeRequestHandler.name,
                        metadata: { mrNumber },
                        context: GitLabMergeRequestHandler.name,
                    });
                    return;
                }

                const botUsername = context.botUsername;

                // `@kody runtime` goes to the Runtime trigger, not to a review
                // or the chat, on a project in a Runtime environment. Only a
                // new note gets here (an edit does not run it again).
                const runtimeCtx = isRuntimeCommand(comment.body)
                    ? await this.runtime.commandContext(
                          String(payload?.project?.id ?? ''),
                          {
                              ...gitlabWebhookSource(payload),
                              signature: params.signature,
                          },
                      )
                    : undefined;
                if (runtimeCtx) {
                    await this.recordRuntimeCommand(
                        params,
                        runtimeCtx,
                        comment.body,
                        botUsername,
                    );
                    return;
                }

                // `@kody -v <agent>` reviews the PR again with that custom agent only.
                const customAgentSlug = parseCustomAgentCommand(
                    comment.body,
                    botUsername,
                );
                const isStartCommand =
                    isReviewCommand(comment.body, botUsername) ||
                    !!customAgentSlug;
                const isForceCommand = isForceReviewCommand(
                    comment.body,
                    botUsername,
                );
                const hasMarker = hasReviewMarker(comment.body);

                if (isStartCommand && !hasMarker) {
                    this.logger.log({
                        message: `@kody start command detected in GitLab comment for PR#${mrNumber}`,
                        serviceName: GitLabMergeRequestHandler.name,
                        metadata: { mrNumber },
                        context: GitLabMergeRequestHandler.name,
                    });

                    // Prepare params for use cases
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
                            reviewDirective: parseReviewDirective(
                                comment.body,
                                botUsername,
                            ),
                            requestedReviewMode: requestedReviewModeOf(
                                comment.body,
                                botUsername,
                            ),
                            requestedReviewModeAccess:
                                await reviewCommandAccess(
                                    this.codeManagement,
                                    params,
                                    context.organizationAndTeamData,
                                    requestedReviewModeOf(
                                        comment.body,
                                        botUsername,
                                    ),
                                ),
                            onlyCustomAgent: customAgentSlug,
                        },
                    };

                    await this.savePullRequestUseCase.execute(updatedParams);
                    if (context.organizationAndTeamData) {
                        await this.enqueueCodeReviewJobUseCase.execute({
                            codeManagementPayload: updatedParams.payload,
                            event: updatedParams.event,
                            platformType: PlatformType.GITLAB,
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
                    (isKodyMentionNonReview(comment.body, botUsername) ||
                        isNewThreadReply(
                            PlatformType.GITLAB,
                            params.event,
                            payload,
                        ))
                ) {
                    this.chatWithKodyFromGitUseCase.execute(params);
                    return;
                }
            }
        } catch (error) {
            this.logger.error({
                context: GitLabMergeRequestHandler.name,
                serviceName: GitLabMergeRequestHandler.name,
                metadata: { mrNumber },
                message: `Error processing GitLab comment: ${error.message}`,
                error,
            });
            throw error;
        }
    }

    /** The Runtime's outbox writes (runtime-webhook-events.ts), shared by every platform's handler. */
    private get runtime(): RuntimeWebhookEvents {
        this.runtimeEvents ??= new RuntimeWebhookEvents({
            gate: this.runtimeGate,
            outbox: this.outboxRepository,
            context: this.webhookContextService,
            platform: PlatformType.GITLAB,
        });
        return this.runtimeEvents;
    }

    private runtimeEvents?: RuntimeWebhookEvents;

    /** The project as the team's repository listing holds it: numeric id, path_with_namespace as name. */
    private runtimeRepositoryOf(payload: any) {
        const project = payload?.project ?? {};
        const name = project.path_with_namespace;
        return {
            id: String(project.id ?? ''),
            name,
            ...(name ? { fullName: name } : {}),
        };
    }

    private isBotUser(user: any, botUsername?: string): boolean {
        const username =
            typeof user?.username === 'string' ? user.username : '';
        return (
            user?.bot === true ||
            GITLAB_BOT_USERNAME.test(username) ||
            (!!botUsername &&
                username.toLowerCase() === botUsername.toLowerCase())
        );
    }

    private async recordMergeRequestEventForRuntime(
        params: IWebhookEventParams,
        organizationAndTeamData: { organizationId?: string; teamId?: string },
    ): Promise<void> {
        if (!this.runtime.enabled) return;
        const payload = params.payload;
        const event = gitlabRuntimeEventOf(payload);
        if (!event) return;
        const attributes = payload?.object_attributes ?? {};
        // The hook's `user` is whoever acted; it is the author only when the ids match.
        const actorIsAuthor =
            payload?.user?.id !== undefined &&
            String(payload.user.id) === String(attributes.author_id);
        await this.runtime.recordPullRequestEvent({
            organizationAndTeamData,
            repository: this.runtimeRepositoryOf(payload),
            prNumber: Number(attributes.iid),
            event,
            headSha: attributes.last_commit?.id,
            ...(typeof attributes.draft === 'boolean'
                ? { draft: attributes.draft }
                : {}),
            labels: labelTitles(payload?.labels ?? attributes.labels),
            ...(actorIsAuthor
                ? {
                      author: {
                          login: payload.user.username,
                          isBot: this.isBotUser(payload.user),
                      },
                  }
                : {}),
            correlationId: params.correlationId,
        });
    }

    /** A new `@kody runtime` note on a merge request; a bot's note asks nothing. */
    private async recordRuntimeCommand(
        params: IWebhookEventParams,
        organizationAndTeamData: { organizationId?: string; teamId?: string },
        body: string,
        botUsername?: string,
    ): Promise<void> {
        const payload = params.payload;
        const mergeRequest = payload?.merge_request;
        if (!mergeRequest?.iid || this.isBotUser(payload?.user, botUsername)) {
            return;
        }
        await this.runtime.recordPullRequestEvent({
            organizationAndTeamData,
            repository: this.runtimeRepositoryOf(payload),
            prNumber: Number(mergeRequest.iid),
            event: 'comment',
            headSha: mergeRequest.last_commit?.id,
            ...(typeof mergeRequest.draft === 'boolean'
                ? { draft: mergeRequest.draft }
                : {}),
            labels: labelTitles(mergeRequest.labels),
            commenter: {
                ...(payload?.user?.id !== undefined
                    ? { id: String(payload.user.id) }
                    : {}),
                ...(payload?.user?.username
                    ? { login: payload.user.username }
                    : {}),
            },
            commentId: payload?.object_attributes?.id,
            ...runtimeCommandOptions(body),
            correlationId: params.correlationId,
        });
    }

    /** Forward a candidate push to the Runtime gate. */
    private async recordDefaultBranchPushForRuntime(
        params: IWebhookEventParams,
    ): Promise<void> {
        const push = gitlabDefaultBranchPushOf(
            params.event,
            params.payload,
            !!this.runtimeGate?.shouldRecordPush,
        );
        const repository = this.runtimeRepositoryOf(params.payload);
        if (
            !this.runtime.enabled ||
            !push ||
            !repository.id ||
            !repository.name
        ) {
            return;
        }
        await this.runtime.recordDefaultBranchPush({
            platform: PlatformType.GITLAB,
            repository,
            defaultBranch:
                push.branch === params.payload?.project?.default_branch,
            branch: push.branch,
            headSha: push.after,
            correlationId: params.correlationId,
            source: {
                ...gitlabWebhookSource(params.payload),
                signature: params.signature,
            },
        });
    }

    private shouldTriggerCodeReviewForGitLab(
        params: GitlabCodeReviewTriggerPayload,
    ): boolean {
        return shouldTriggerGitlabCodeReview(params);
    }

    private isNewCommitUpdate(payload: any): boolean {
        const objectAttributes = payload?.object_attributes || {};

        if (objectAttributes.action !== 'update') {
            return false;
        }

        const lastCommitId = objectAttributes.last_commit?.id;
        const oldRev = objectAttributes.oldrev;

        return !!(lastCommitId && oldRev && lastCommitId !== oldRev);
    }
}

/**
 * Returns the lowercased host of the GitLab instance that emitted the webhook.
 * GitLab numbers projects per instance, so webhooks are resolved on this
 * host (`webhookConfigsOfInstance`).
 */
export function extractGitlabHost(payload: any): string | undefined {
    return gitlabWebhookSource(payload).host;
}
