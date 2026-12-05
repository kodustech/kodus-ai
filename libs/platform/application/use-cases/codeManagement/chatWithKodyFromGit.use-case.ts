import { withoutLeadingQuote } from '@libs/common/utils/codeManagement/codeCommentMarkers';
import { createThreadId } from '@libs/common/utils/thread-id';
import {
    bitbucketWebhookSource,
    forgejoWebhookSource,
    githubWebhookSource,
    gitlabWebhookSource,
    type WebhookSource,
} from '@libs/common/utils/webhooks/webhook-source-host';
import { withLangfuseObservation } from '@libs/core/log/langfuse';
import { createLogger } from '@libs/core/log/logger';
import { Inject, Injectable, Optional } from '@nestjs/common';

import { BusinessValidationService } from '@libs/agents/business-validation/business-validation.service';
import {
    commandArgument,
    replyFor,
} from '@libs/agents/business-validation/command';
import { formatPullRequestDiff } from '@libs/agents/business-validation/pull-request-diff';
import { BusinessLogicPublisher } from '@libs/platform/application/services/business-logic-publisher.service';
import { BusinessLogicReplies } from '@libs/platform/application/services/business-logic-replies.service';
import { ConversationAgentUseCase } from '@libs/agents/application/use-cases/conversation-agent.use-case';
import { PlatformType } from '@libs/core/domain/enums/platform-type.enum';
import { OrganizationAndTeamData } from '@libs/core/infrastructure/config/types/general/organizationAndTeamData';
import { IntegrationConfigEntity } from '@libs/integrations/domain/integrationConfigs/entities/integration-config.entity';
import { WebhookContextService } from '@libs/platform/application/services/webhook-context.service';
import {
    bareId,
    commenterCanWrite,
    commenterOf,
    commentRepositoryOf,
    eventSenderOf,
} from '@libs/platform/application/services/commenter-access';
import {
    PermissionValidationService,
    ValidationErrorType,
} from '@libs/ee/shared/services/permissionValidation.service';
import { CodeManagementService } from '@libs/platform/infrastructure/adapters/services/codeManagement.service';
import {
    AcquireResult,
    ISandboxLeaseManager,
    SANDBOX_LEASE_MANAGER_TOKEN,
    buildPrKey,
} from '@libs/sandbox/domain/contracts/sandbox-lease-manager.contract';
import {
    CreateSandboxParams,
    SandboxInstance,
} from '@libs/sandbox/domain/contracts/sandbox.provider';
import { openOnFirstUse } from '@libs/sandbox/domain/open-on-first-use';
import { NULL_SANDBOX_INSTANCE } from '@libs/sandbox/infrastructure/providers/null-sandbox.service';
// Shared with libs/code-review/.../commentAnalysis.service.ts so the
// read-side filter that drops Kody's own past comments stays in sync
// with what every provider emitter actually writes.
import {
    isKodyAuthoredBody,
    KODY_IDENTIFIERS,
} from '@libs/common/utils/kody-identifiers';
import {
    IPullRequestsService,
    PULL_REQUESTS_SERVICE_TOKEN,
} from '@libs/platformData/domain/pullRequests/contracts/pullRequests.service.contracts';

import {
    IMessageClaimService,
    MESSAGE_CLAIM_SERVICE_TOKEN,
} from '@libs/core/workflow/domain/contracts/message-claim.service.contract';
import {
    CODE_BASE_CONFIG_SERVICE_TOKEN,
    type ICodeBaseConfigService,
} from '@libs/code-review/domain/contracts/CodeBaseConfigService.contract';
import { llmErrorLogLevel } from '@libs/llm/error-classifier';

import { PlatformResponsePolicyFactory } from './policies/platform-response.policy';
import {
    ImplicitReplySilence,
    implicitReplyGate,
    ThreadMessage,
} from './implicit-reply';
import {
    buildReplyThread,
    classifyImplicitReply,
    getOriginalKodyComment,
    getOthersReplies,
    prepareContext,
    CONVERSATION_LICENSE_UNAVAILABLE_MESSAGE,
    CONVERSATION_PLAN_GATE_MESSAGE,
    isKodyComment,
    KODY_ACKNOWLEDGMENT_MESSAGE,
} from './reply-thread';

// Constants
const KODY_COMMANDS = {
    BUSINESS_LOGIC_VALIDATION: '@kody -v business-logic',
    KODY_MENTION: '@kody',
    KODUS_MENTION: '@kodus',
} as const;

const ACKNOWLEDGMENT_MESSAGES = {
    DEFAULT: KODY_ACKNOWLEDGMENT_MESSAGE,
    MARKDOWN_SUFFIX: '<!-- kody-codereview -->\n&#8203;',
    BUSINESS_LOGIC_INVALID_CONTEXT:
        'The "@kody -v business-logic" command can only be used in the general PR conversation, not in code suggestions or inline comments. Please use it in the main PR discussion thread.',
} as const;

const CONVERSATION_CLAIM_CONSUMER = 'chat-with-kody-from-git';

/**
 * Returned by a flow that stopped without delivering anything because
 * something failed (as opposed to deciding to stay quiet), so the comment's
 * claim is released and a resent webhook can retry it.
 */
const RETRY = 'retry' as const;
type FlowOutcome = typeof RETRY | void;

interface CommentClaim {
    key: string;
    holder: string;
}

export const KODY_CONVERSATION_MARKER =
    '<!-- kody-codereview -->\n<!-- kody-conversation -->';

enum CommandType {
    BUSINESS_LOGIC_VALIDATION = 'business_logic_validation',
    BUSINESS_LOGIC_INVALID_CONTEXT = 'business_logic_invalid_context',
    CONVERSATION = 'conversation',
    UNKNOWN = 'unknown',
}

interface CommandHandler {
    canHandle(userQuestion: string): boolean;
    getCommandType(): CommandType;
}

class BusinessLogicValidationCommandHandler implements CommandHandler {
    canHandle(userQuestion: string): boolean {
        return userQuestion
            .toLowerCase()
            .trim()
            .startsWith(KODY_COMMANDS.BUSINESS_LOGIC_VALIDATION);
    }

    getCommandType(): CommandType {
        return CommandType.BUSINESS_LOGIC_VALIDATION;
    }
}

class ConversationCommandHandler implements CommandHandler {
    canHandle(userQuestion: string): boolean {
        const trimmedQuestion = userQuestion.toLowerCase().trim();

        const startsWithMention =
            trimmedQuestion.startsWith(KODY_COMMANDS.KODY_MENTION) ||
            trimmedQuestion.startsWith(KODY_COMMANDS.KODUS_MENTION);

        if (!startsWithMention) {
            return false;
        }

        if (trimmedQuestion.includes(' -v ')) {
            return false;
        }

        return true;
    }

    getCommandType(): CommandType {
        return CommandType.CONVERSATION;
    }
}

class CommandManager {
    private handlers: CommandHandler[];

    constructor() {
        this.handlers = [
            new BusinessLogicValidationCommandHandler(),
            new ConversationCommandHandler(),
        ];
    }

    getCommandType(userQuestion: string): CommandType {
        const command = withoutLeadingQuote(userQuestion);
        const handler = this.handlers.find((h) => h.canHandle(command));
        return handler?.getCommandType() ?? CommandType.UNKNOWN;
    }
}

interface WebhookParams {
    event: string;
    payload: any;
    platformType: PlatformType;
}

interface Repository {
    name: string;
    id: string;
    owner?: string;
    /** Canonical provider path, e.g. GitLab's `namespace/project-slug`. */
    fullName?: string;
}

interface Sender {
    login: string;
    id: string;
}

interface Comment {
    id: number;
    body: string;
    in_reply_to_id?: number;
    parent?: {
        id: number;
        links?: any;
    };
    replies?: Comment[];
    content?: {
        raw: string;
        markup?: string;
        html?: string;
        type?: string;
    };
    path?: string;
    deleted?: boolean;
    user?: { login?: string; display_name?: string; type?: string };
    author?: {
        name?: string;
        username?: string;
        display_name?: string;
        id?: string;
        bot?: boolean;
        type?: string;
    };
    diff_hunk?: string;
    /** Normalized provider discussion identifier (GitLab mapper output). */
    discussionId?: string;
    discussion_id?: string;
    originalCommit?: any;
    subject_type?: string;
    // Azure Repos specific properties
    threadId?: number;
    thread?: any;
    commentType?: string;
    system?: boolean;
    createdAt?: string;
    created_at?: string;
}

interface OriginatingSuggestion {
    suggestionId?: string;
    label?: string;
    brokenKodyRulesIds?: string[];
}

@Injectable()
export class ChatWithKodyFromGitUseCase {
    private readonly logger = createLogger(ChatWithKodyFromGitUseCase.name);
    private commandManager: CommandManager;

    constructor(
        private readonly codeManagementService: CodeManagementService,
        private readonly conversationAgentUseCase: ConversationAgentUseCase,
        private readonly businessValidationService: BusinessValidationService,
        private readonly permissionValidationService: PermissionValidationService,

        @Inject(SANDBOX_LEASE_MANAGER_TOKEN)
        private readonly leaseManager: ISandboxLeaseManager,

        // Resolves the stored suggestion behind a Kody comment. Optional so
        // lean wirings and specs still construct the use case.
        @Optional()
        @Inject(PULL_REQUESTS_SERVICE_TOKEN)
        private readonly pullRequestsService?: IPullRequestsService,

        // Optional so lean wirings and specs still construct the use case.
        @Optional()
        @Inject(MESSAGE_CLAIM_SERVICE_TOKEN)
        private readonly messageClaimService?: IMessageClaimService,

        // Puts Business Logic outcomes on the PR and handles replies to them.
        // Optional so lean wirings and specs still construct the use case.
        @Optional()
        private readonly businessLogicPublisher?: BusinessLogicPublisher,
        @Optional()
        private readonly businessLogicReplies?: BusinessLogicReplies,
        @Optional()
        private readonly webhookContextService?: WebhookContextService,

        // Reads `conversation.implicitReplies` from the config cascade.
        // Optional so lean wirings and specs still construct the use case.
        @Optional()
        @Inject(CODE_BASE_CONFIG_SERVICE_TOKEN)
        private readonly codeBaseConfigService?: ICodeBaseConfigService,
    ) {}

    async execute(params: WebhookParams): Promise<void> {
        this.logger.log({
            message: 'Receiving pull request review webhook for conversation',
            context: ChatWithKodyFromGitUseCase.name,
            metadata: { eventName: params.event },
        });

        let claim: CommentClaim | undefined;
        let releaseClaim = false;

        try {
            if (!this.isRelevantAction(params)) {
                return;
            }

            const delivery = await this.claimDelivery(params);
            if (delivery.duplicate) {
                return;
            }
            claim = delivery.claim;

            const repository = this.getRepository(params);
            // GitLab, Forgejo, GitHub Enterprise Server and Bitbucket Data
            // Center repository ids are per instance: resolve the team on the
            // instance that sent the comment.
            const source =
                params.platformType === PlatformType.FORGEJO
                    ? forgejoWebhookSource(params.payload)
                    : params.platformType === PlatformType.GITLAB
                      ? gitlabWebhookSource(params.payload)
                      : params.platformType === PlatformType.GITHUB
                        ? githubWebhookSource(params.payload)
                        : params.platformType === PlatformType.BITBUCKET
                          ? bitbucketWebhookSource(params.payload)
                          : undefined;
            const integrationConfig = await this.getIntegrationConfig(
                params.platformType,
                repository,
                source,
            );

            // A repository connected in more than one organization: answer as
            // the team whose code review runs on it, as the review webhook
            // does, not as whichever integration is found first.
            const reviewing = this.webhookContextService
                ? await this.webhookContextService
                      .getContext(
                          params.platformType,
                          String(repository.id),
                          source,
                      )
                      .catch((error) => {
                          this.logger.warn({
                              message:
                                  'Could not resolve the webhook context; answering as the integration config',
                              context: ChatWithKodyFromGitUseCase.name,
                              error,
                              metadata: {
                                  platformType: params.platformType,
                                  repositoryId: repository.id,
                              },
                          });
                          return null;
                      })
                : null;
            const organizationAndTeamData =
                reviewing?.organizationAndTeamData ??
                (integrationConfig
                    ? this.extractOrganizationAndTeamData(integrationConfig)
                    : null);

            if (
                !integrationConfig ||
                !organizationAndTeamData?.organizationId ||
                !organizationAndTeamData?.teamId
            ) {
                this.logger.warn({
                    message:
                        'No integration config or organization/team data found for repository',
                    context: ChatWithKodyFromGitUseCase.name,
                    metadata: {
                        platformType: params.platformType,
                        repository: repository.name,
                        repositoryId: repository.id,
                        hasIntegrationConfig: !!integrationConfig,
                        organizationId: organizationAndTeamData?.organizationId,
                        teamId: organizationAndTeamData?.teamId,
                        integrationConfig,
                    },
                });
                // Nothing was decided about the comment; once the integration
                // is fixed, resending the webhook must still work.
                releaseClaim = true;
                return;
            }

            const pullRequestNumber = this.getPullRequestNumber(params);
            const pullRequestDescription =
                this.getPullRequestDescription(params);
            const headRef = this.getHeadRef(params);
            const baseRef = this.getBaseRef(params);
            const defaultBranch = this.getDefaultBranch(params);

            this.logger.log({
                message: 'Extracted PR information',
                context: ChatWithKodyFromGitUseCase.name,
                serviceName: ChatWithKodyFromGitUseCase.name,
                metadata: {
                    platformType: params.platformType,
                    repository: repository.name,
                    pullRequestNumber,
                    hasDescription: !!pullRequestDescription,
                    descriptionLength: pullRequestDescription?.length || 0,
                },
            });

            this.commandManager = new CommandManager();
            const commandType = this.detectCommandType(params);
            let outcome: FlowOutcome;

            if (commandType === CommandType.BUSINESS_LOGIC_VALIDATION) {
                outcome = await this.handleBusinessLogicFlow(
                    params,
                    repository,
                    pullRequestNumber,
                    pullRequestDescription,
                    organizationAndTeamData,
                    // A GitHub comment webhook doesn't name the PR's branch,
                    // where a task id often is (`feature/CU-86a1b2c3d-…`).
                    headRef ||
                        (await this.pullRequestHeadRef(
                            organizationAndTeamData,
                            repository,
                            pullRequestNumber,
                            params.platformType,
                        )),
                    baseRef,
                );
            }

            if (commandType === CommandType.BUSINESS_LOGIC_INVALID_CONTEXT) {
                outcome = await this.handleBusinessLogicInvalidContextFlow(
                    params,
                    repository,
                    pullRequestNumber,
                    organizationAndTeamData,
                );
            }

            // A reply that waives or disputes a Business Logic finding is a
            // decision on that comment, not a question for the chat.
            const businessLogicReply =
                commandType === CommandType.CONVERSATION &&
                (await this.isGeneralComment(
                    params,
                    repository,
                    pullRequestNumber,
                    organizationAndTeamData,
                ))
                    ? await this.handleBusinessLogicReply(
                          params,
                          repository,
                          pullRequestNumber,
                          pullRequestDescription,
                          organizationAndTeamData,
                          headRef,
                          baseRef,
                      )
                    : false;

            if (
                commandType === CommandType.CONVERSATION &&
                !businessLogicReply
            ) {
                outcome = await this.handleConversationFlow(
                    params,
                    repository,
                    pullRequestNumber,
                    pullRequestDescription,
                    organizationAndTeamData,
                    headRef,
                    baseRef,
                    defaultBranch,
                );
            }

            // No command in the body: the handler forwarded it as a reply in
            // an existing thread (#1946). Kody answers only when it started
            // that thread and the reply is directed at it.
            if (commandType === CommandType.UNKNOWN) {
                outcome = await this.handleConversationFlow(
                    params,
                    repository,
                    pullRequestNumber,
                    pullRequestDescription,
                    organizationAndTeamData,
                    headRef,
                    baseRef,
                    defaultBranch,
                    true,
                );
            }

            releaseClaim = outcome === RETRY;
        } catch (error) {
            releaseClaim = true;
            this.logger.error({
                message: 'Error while executing the git comment response agent',
                context: ChatWithKodyFromGitUseCase.name,
                serviceName: ChatWithKodyFromGitUseCase.name,
                error,
            });
        } finally {
            if (claim) {
                try {
                    // A run that failed or decided nothing gives the comment
                    // back, so resending the webhook from the platform retries.
                    await (releaseClaim
                        ? this.messageClaimService.release(
                              CONVERSATION_CLAIM_CONSUMER,
                              claim.key,
                              claim.holder,
                          )
                        : this.messageClaimService.complete(
                              CONVERSATION_CLAIM_CONSUMER,
                              claim.key,
                              claim.holder,
                          ));
                } catch {
                    // Left PROCESSING, the claim still expires on its own.
                }
            }
        }
    }

    /**
     * One key per comment version: every hook delivers the same id and
     * update time, while an edit changes the time and is answered again.
     * The thread is in the key because Azure numbers comments per thread.
     */
    private getDeliveryKey(params: WebhookParams): string | undefined {
        const commentId = this.getCommentId(params);
        if (!commentId) {
            return undefined;
        }

        const payload = params.payload;
        const version =
            payload?.comment?.updated_at ??
            payload?.comment?.updated_on ??
            payload?.object_attributes?.updated_at ??
            payload?.resource?.comment?.lastContentUpdatedDate ??
            '';

        return [
            params.platformType,
            this.getRepository(params)?.id,
            this.getPullRequestNumber(params),
            this.getThreadIdFromAzurePayload(params) ?? '',
            commentId,
            version,
        ].join(':');
    }

    /**
     * Each webhook pointing at Kodus delivers the comment as its own job, so
     * the first delivery claims it and the rest stop here. When the claim
     * cannot be made the job answers anyway: a duplicate beats silence.
     */
    private async claimDelivery(
        params: WebhookParams,
    ): Promise<{ duplicate: boolean; claim?: CommentClaim }> {
        const key = this.getDeliveryKey(params);
        if (!key || !this.messageClaimService) {
            return { duplicate: false };
        }

        try {
            const holder = await this.messageClaimService.claim(
                CONVERSATION_CLAIM_CONSUMER,
                key,
            );
            if (holder) {
                return { duplicate: false, claim: { key, holder } };
            }

            this.logger.log({
                message:
                    'Comment already claimed by another delivery; skipping',
                context: ChatWithKodyFromGitUseCase.name,
                metadata: { deliveryKey: key },
            });
            return { duplicate: true };
        } catch (error) {
            this.logger.warn({
                message: 'Could not claim comment delivery; answering anyway',
                context: ChatWithKodyFromGitUseCase.name,
                metadata: { deliveryKey: key },
                error,
            });
            return { duplicate: false };
        }
    }

    private isRelevantAction(params: WebhookParams): boolean {
        const action = params.payload?.action;
        const eventType = params.payload?.event_type;
        const allowedActions = new Set(['created', 'edited']);
        const allowedEventTypes = new Set([
            'note',
            'note_edited',
            'comment_created',
            'comment_updated',
        ]);

        if (
            (action && !allowedActions.has(action)) ||
            (!action && eventType && !allowedEventTypes.has(eventType))
        ) {
            return false;
        }

        return true;
    }

    private detectCommandType(params: WebhookParams): CommandType {
        if (params.platformType === PlatformType.GITHUB) {
            const isInlineComment =
                params.event === 'pull_request_review_comment';
            const commentBody =
                params.payload?.comment?.body ||
                params.payload?.issue?.body ||
                '';

            const commandType = this.commandManager.getCommandType(commentBody);

            // Business logic validation only works in general conversation
            if (
                commandType === CommandType.BUSINESS_LOGIC_VALIDATION &&
                isInlineComment
            ) {
                return CommandType.BUSINESS_LOGIC_INVALID_CONTEXT;
            }

            return commandType;
        }

        if (params.platformType === PlatformType.GITLAB) {
            const commentType = params.payload?.object_attributes?.type;
            const isSuggestion = commentType === 'DiffNote';
            const commentBody = params.payload?.object_attributes?.note || '';

            const commandType = this.commandManager.getCommandType(commentBody);

            // Business logic validation only works in general conversation
            if (
                commandType === CommandType.BUSINESS_LOGIC_VALIDATION &&
                isSuggestion
            ) {
                return CommandType.BUSINESS_LOGIC_INVALID_CONTEXT;
            }

            return commandType;
        }

        if (params.platformType === PlatformType.BITBUCKET) {
            const comment = params.payload?.comment;
            const isSuggestion =
                comment?.inline !== null && comment?.inline !== undefined;
            const commentBody = comment?.content?.raw || '';

            const commandType = this.commandManager.getCommandType(commentBody);

            // Business logic validation only works in general conversation
            if (
                commandType === CommandType.BUSINESS_LOGIC_VALIDATION &&
                isSuggestion
            ) {
                return CommandType.BUSINESS_LOGIC_INVALID_CONTEXT;
            }

            return commandType;
        }

        if (params.platformType === PlatformType.AZURE_REPOS) {
            const comment = params.payload?.resource?.comment;
            const isSuggestion = comment?.parentCommentId > 0;
            const commentBody = comment?.content || '';

            const commandType = this.commandManager.getCommandType(commentBody);

            // Business logic validation only works in general conversation
            if (
                commandType === CommandType.BUSINESS_LOGIC_VALIDATION &&
                isSuggestion
            ) {
                return CommandType.BUSINESS_LOGIC_INVALID_CONTEXT;
            }

            return commandType;
        }

        return CommandType.CONVERSATION;
    }

    /** A comment on the PR itself, not on a line of code. */
    private async isGeneralComment(
        params: WebhookParams,
        repository?: Repository,
        pullRequestNumber?: number,
        organizationAndTeamData?: OrganizationAndTeamData,
    ): Promise<boolean> {
        switch (params.platformType) {
            case PlatformType.GITHUB:
                return params.event !== 'pull_request_review_comment';
            case PlatformType.GITLAB:
                return params.payload?.object_attributes?.type !== 'DiffNote';
            case PlatformType.BITBUCKET:
                return !params.payload?.comment?.inline;
            case PlatformType.AZURE_REPOS:
                return !params.payload?.resource?.comment?.threadContext
                    ?.filePath;
            case PlatformType.FORGEJO: {
                // Forgejo sends every PR comment as issue_comment, with no
                // path or review id and the same URL shape: a comment is
                // inline only when it is one of the PR's review comments.
                const commentId = this.getCommentId(params);
                const reviewComments =
                    await this.codeManagementService.getPullRequestReviewComment(
                        {
                            organizationAndTeamData,
                            filters: { pullRequestNumber, repository },
                        },
                    );
                // Unreadable list: the conversation flow reads the same list
                // and cannot answer either, so keep Business Logic decisions
                // on top-level comments working.
                if (!Array.isArray(reviewComments)) {
                    return true;
                }
                return !reviewComments.some((c) => c?.id === commentId);
            }
            default:
                return !params.payload?.comment?.path;
        }
    }

    /** True when the comment was a Business Logic decision and got its answer. */
    private async handleBusinessLogicReply(
        params: WebhookParams,
        repository: Repository,
        pullRequestNumber: number,
        pullRequestDescription: string,
        organizationAndTeamData: OrganizationAndTeamData,
        headRef?: string,
        baseRef?: string,
    ): Promise<boolean> {
        const message = this.getCommentBody(params);
        if (!message.trim() || !this.businessLogicReplies) {
            return false;
        }
        const result = await this.businessLogicReplies
            .handle({
                request: {
                    organizationAndTeamData,
                    repository: {
                        id: String(repository.id),
                        name: repository.name,
                        owner: repository.owner,
                        fullName: repository.fullName,
                    },
                    pullRequest: {
                        number: pullRequestNumber,
                        title: this.getPullRequestTitle(params),
                        body: pullRequestDescription,
                        headRef,
                        baseRef,
                    },
                    platformType: params.platformType,
                    diff: async () =>
                        formatPullRequestDiff(
                            await this.codeManagementService.getFilesByPullRequestId(
                                {
                                    organizationAndTeamData,
                                    repository: {
                                        id: repository.id,
                                        name: repository.name,
                                    },
                                    prNumber: pullRequestNumber,
                                },
                            ),
                        ),
                },
                message,
                sender: {
                    login: commenterOf(params).login,
                    // Asked only when someone tries to accept: listing members
                    // on every Kody mention costs a call per repository.
                    access: () =>
                        this.senderAccess(
                            params,
                            organizationAndTeamData,
                            repository,
                        ),
                },
                threadId: replyThreadOf(params),
            })
            .catch((error) => {
                this.logger.warn({
                    message:
                        'Could not read a reply to the business logic comment; leaving it to the chat',
                    context: ChatWithKodyFromGitUseCase.name,
                    error,
                    metadata: {
                        organizationId: organizationAndTeamData.organizationId,
                        prNumber: pullRequestNumber,
                    },
                });
                return { handled: false as const };
            });
        if (!result.handled) {
            return false;
        }
        await this.codeManagementService.createIssueComment({
            organizationAndTeamData,
            repository,
            prNumber: pullRequestNumber,
            body: result.reply,
        });
        return true;
    }

    /**
     * Who may waive a requirement: someone with write access who did not open
     * the PR. GitHub and GitLab are asked for the commenter's permission on
     * the repository; the other platforms for the organization's members. A
     * commenter outside them may not. A lookup that fails or can't say throws,
     * so the reply says access couldn't be checked and accepts nothing,
     * instead of telling a reviewer they lack write access.
     */
    private async senderAccess(
        params: WebhookParams,
        organizationAndTeamData: OrganizationAndTeamData,
        repository: Repository,
    ): Promise<{ canWrite?: boolean; isAuthor: boolean }> {
        const isAuthor = isPullRequestAuthor(params, commenterOf(params));
        const canWrite = await commenterCanWrite(
            this.codeManagementService,
            params,
            organizationAndTeamData,
            repository,
        ).catch((error) => {
            this.logAccessFailure(
                error,
                params,
                organizationAndTeamData,
                repository,
            );
            throw error;
        });
        return { isAuthor, canWrite };
    }

    /** A lookup that failed accepts nothing; the log says why. */
    private logAccessFailure(
        error: Error,
        params: WebhookParams,
        organizationAndTeamData: OrganizationAndTeamData,
        repository: Repository,
    ): void {
        const sender = commenterOf(params);
        this.logger.error({
            message:
                "Could not read the commenter's access: nothing was accepted",
            context: ChatWithKodyFromGitUseCase.name,
            error,
            metadata: {
                organizationId: organizationAndTeamData.organizationId,
                teamId: organizationAndTeamData.teamId,
                platformType: params.platformType,
                repositoryId: repository?.id,
                prNumber: this.getPullRequestNumber(params),
                senderId: sender.id,
            },
        });
    }

    private getCommentBody(params: WebhookParams): string {
        return params.platformType === PlatformType.GITLAB
            ? params.payload?.object_attributes?.note || ''
            : params.platformType === PlatformType.BITBUCKET
              ? params.payload?.comment?.content?.raw || ''
              : params.platformType === PlatformType.AZURE_REPOS
                ? params.payload?.resource?.comment?.content || ''
                : params.payload?.comment?.body || '';
    }

    private async handleBusinessLogicFlow(
        params: WebhookParams,
        repository: Repository,
        pullRequestNumber: number,
        pullRequestDescription: string,
        organizationAndTeamData: OrganizationAndTeamData,
        headRef?: string,
        baseRef?: string,
    ): Promise<FlowOutcome> {
        const sender = this.getSender(params);
        const commentBody =
            params.platformType === PlatformType.GITLAB
                ? params.payload?.object_attributes?.note || ''
                : params.platformType === PlatformType.BITBUCKET
                  ? params.payload?.comment?.content?.raw || ''
                  : params.platformType === PlatformType.AZURE_REPOS
                    ? params.payload?.resource?.comment?.content || ''
                    : params.payload?.comment?.body ||
                      params.payload?.issue?.body ||
                      '';
        const issueId =
            params.platformType === PlatformType.GITLAB
                ? params?.payload?.object_attributes?.noteable_id
                : params.platformType === PlatformType.BITBUCKET
                  ? params?.payload?.pullrequest?.id
                  : params.platformType === PlatformType.AZURE_REPOS
                    ? params?.payload?.resource?.pullRequest?.pullRequestId
                    : params?.payload?.issue?.id;

        const thread = createThreadId(
            {
                organizationId: organizationAndTeamData.organizationId,
                teamId: organizationAndTeamData.teamId,
                repositoryId: repository.id,
                userId: sender.id,
                issueId,
            },
            {
                prefix: 'vbl',
            },
        );

        const responsePolicy = PlatformResponsePolicyFactory.create(
            params.platformType,
        );

        let ackResponse;
        let ackResponseId = null;
        let parentId = null;
        const commentId = this.getCommentId(params);

        if (responsePolicy.usesReaction()) {
            await this.codeManagementService.addReactionToComment({
                organizationAndTeamData,
                repository,
                prNumber: pullRequestNumber,
                commentId,
                reaction: responsePolicy.getAcknowledgmentReaction(),
            });
        } else if (responsePolicy.requiresAcknowledgment()) {
            ackResponse = await this.codeManagementService.createIssueComment({
                organizationAndTeamData,
                repository,
                prNumber: pullRequestNumber,
                body: responsePolicy.getAcknowledgmentBody(),
            });

            if (!ackResponse) {
                this.logger.warn({
                    message: 'Failed to create acknowledgment response',
                    context: ChatWithKodyFromGitUseCase.name,
                    metadata: {
                        repository: repository.name,
                        pullRequestNumber,
                    },
                });
                return RETRY;
            }

            [ackResponseId, parentId] = this.getBusinessLogicAcknowledgmentIds(
                ackResponse,
                params.platformType,
            );

            if (!ackResponseId) {
                this.logger.warn({
                    message:
                        'Failed to get acknowledgment response ID for business logic',
                    context: ChatWithKodyFromGitUseCase.name,
                    metadata: {
                        repository: repository.name,
                        pullRequestNumber,
                        platformType: params.platformType,
                    },
                });
                return RETRY;
            }
        }

        const prepareContext = {
            userQuestion: commentBody,
            pullRequest: {
                pullRequestNumber,
                headRef,
                baseRef,
            },
            repository,
            pullRequestTitle: this.getPullRequestTitle(params),
            pullRequestDescription,
            platformType: params.platformType,
            customInstructions: this.extractCustomInstructions(params),
        };

        const response = await this.handleBusinessLogicValidation({
            prepareContext,
            organizationAndTeamData,
            thread,
        });

        if (!response) {
            this.logger.warn({
                message:
                    'No response generated by Business Logic Validation Agent',
                context: ChatWithKodyFromGitUseCase.name,
                metadata: {
                    repository: repository.name,
                    pullRequestNumber,
                },
            });
            return RETRY;
        }

        try {
            if (responsePolicy.usesReaction()) {
                await this.codeManagementService.createIssueComment({
                    organizationAndTeamData,
                    repository,
                    prNumber: pullRequestNumber,
                    body: response,
                });

                this.logger.log({
                    message:
                        'Attempting to remove reaction from comment (business logic)',
                    context: ChatWithKodyFromGitUseCase.name,
                    metadata: {
                        commentId,
                        reaction: responsePolicy.getAcknowledgmentReaction(),
                    },
                });

                try {
                    await this.codeManagementService.removeReactionsFromComment(
                        {
                            organizationAndTeamData,
                            repository,
                            prNumber: pullRequestNumber,
                            commentId,
                            reactions: [
                                responsePolicy.getAcknowledgmentReaction(),
                            ],
                        },
                    );

                    this.logger.log({
                        message:
                            'Successfully removed reaction from comment (business logic)',
                        context: ChatWithKodyFromGitUseCase.name,
                        metadata: { commentId },
                    });
                } catch (removeError) {
                    this.logger.error({
                        message:
                            'Failed to remove reaction from comment (business logic)',
                        context: ChatWithKodyFromGitUseCase.name,
                        error: removeError,
                        metadata: {
                            commentId,
                            reaction:
                                responsePolicy.getAcknowledgmentReaction(),
                        },
                    });
                }
            } else if (responsePolicy.requiresAcknowledgment()) {
                const updateParams: {
                    organizationAndTeamData: OrganizationAndTeamData;
                    repository: { name: string; id: string };
                    prNumber: number;
                    commentId: number;
                    body: string;
                    noteId?: number;
                    threadId?: number;
                } = {
                    organizationAndTeamData,
                    repository,
                    prNumber: pullRequestNumber,
                    commentId: Number(ackResponseId),
                    body: response,
                };

                if (params.platformType === PlatformType.GITLAB) {
                    updateParams.noteId = parentId
                        ? Number(parentId)
                        : undefined;
                } else if (params.platformType === PlatformType.AZURE_REPOS) {
                    updateParams.threadId = parentId
                        ? Number(parentId)
                        : undefined;
                }

                await this.codeManagementService.updateIssueComment(
                    updateParams,
                );
            }

            this.logger.log({
                message:
                    'Successfully created/updated PR response for business logic validation',
                context: ChatWithKodyFromGitUseCase.name,
                metadata: {
                    repository: repository.name,
                    pullRequestNumber,
                },
            });
        } catch (error) {
            this.logger.error({
                message:
                    'Failed to create/update PR response for business logic validation',
                context: ChatWithKodyFromGitUseCase.name,
                error,
                metadata: {
                    repository: repository.name,
                    pullRequestNumber,
                },
            });
            return RETRY;
        }

        this.logger.log({
            message: 'Successfully executed business logic validation',
            context: ChatWithKodyFromGitUseCase.name,
            metadata: {
                repository: repository.name,
                pullRequestNumber,
            },
        });
    }

    private async handleConversationFlow(
        params: WebhookParams,
        repository: Repository,
        pullRequestNumber: number,
        pullRequestDescription: string,
        organizationAndTeamData: OrganizationAndTeamData,
        headRef?: string,
        baseRef?: string,
        defaultBranch?: string,
        implicit = false,
    ): Promise<FlowOutcome> {
        // A GitHub `issue_comment` is a PR conversation comment: it has an
        // issue-comment id that never appears in `pulls.listReviewComments`,
        // so looking it up there left every top-level @kody mention with
        // `comment === undefined` and the run returned RETRY silently (#2683).
        // The webhook already carries the comment, author included.
        const topLevelComment = this.topLevelCommentOf(params);
        const allComments = topLevelComment
            ? undefined
            : await this.codeManagementService.getPullRequestReviewComment({
                  organizationAndTeamData,
                  filters: {
                      pullRequestNumber,
                      repository,
                      discussionId:
                          params.payload?.object_attributes?.discussion_id,
                  },
              });

        // GitLab-only: when discussion_id is missing from the webhook,
        // getPullRequestReviewComment returns raw discussions (with notes[]).
        // Flatten to note-shaped objects so find-by-note-id works.
        const isGitLabWithMissingDiscussionId =
            params.payload?.object_attributes !== undefined &&
            !params.payload?.object_attributes?.discussion_id;

        const normalizedComments = isGitLabWithMissingDiscussionId
            ? allComments?.flatMap((d) => {
                  const firstNote = d.notes?.[0];
                  return (d.notes || []).map((note) => ({
                      ...note,
                      id: note.id,
                      discussionId: d.id,
                      originalCommit: firstNote
                          ? {
                                body: firstNote.body,
                                id: firstNote.id,
                            }
                          : undefined,
                  }));
              })
            : (allComments ?? []);

        const commentId = this.getCommentId(params);
        const comment =
            topLevelComment ??
            (params.platformType !== PlatformType.AZURE_REPOS
                ? normalizedComments?.find((c) => c.id === commentId)
                : this.getReviewThreadByCommentId(
                      commentId,
                      normalizedComments,
                      params,
                  ));

        if (!comment) {
            // A mention Kody cannot place is dropped; say so, or the only
            // trace is a job that finishes in 30ms with no model call.
            this.logger.warn({
                message:
                    'Comment not found among the pull request comments; nothing to answer',
                context: ChatWithKodyFromGitUseCase.name,
                metadata: {
                    organizationId: organizationAndTeamData.organizationId,
                    repository: repository.name,
                    pullRequestNumber,
                    commentId,
                    event: params.event,
                    platformType: params.platformType,
                },
            });
            return RETRY;
        }

        const silenceContext = {
            organizationAndTeamData,
            repository: repository.name,
            pullRequestNumber,
            commentId: comment.id,
            platformType: params.platformType,
        };

        let replyThread: ThreadMessage[] | undefined;

        if (implicit) {
            replyThread = this.buildReplyThread(
                comment,
                normalizedComments,
                params.platformType,
            );
            const silence =
                implicitReplyGate(replyThread) ??
                ((await this.implicitRepliesDisabled(
                    organizationAndTeamData,
                    repository,
                ))
                    ? 'disabled'
                    : undefined);
            if (silence) {
                this.logImplicitReplySilence(silence, silenceContext);
                return;
            }
        } else if (this.shouldIgnoreComment(comment, params.platformType)) {
            this.logger.log({
                message:
                    'Comment made by Kody or does not mention Kody/Kodus. Ignoring.',
                context: ChatWithKodyFromGitUseCase.name,
                metadata: {
                    repository: repository.name,
                    pullRequestNumber,
                },
            });
            return;
        }

        // Who pays for this conversation — same policy as code review:
        // BYOK always allowed (any plan); managed trial and development mode
        // run on the Kodus default model; cloud orgs past the trial without
        // BYOK are not funded by Kodus — reply with a pointer to connect a
        // key instead of running the agent.
        //
        // userGitId is intentionally omitted: the gate is an ORG-level plan
        // check (does this org get replies at all), NOT per-seat licensing.
        // Passing the commenter's id would make BYOK/managed plans run the
        // per-user license check and block unlicensed commenters — which
        // contradicts "BYOK orgs always get replies regardless of plan".
        // NOT_ERROR is exactly that "no userGitId, so we skipped the per-user
        // check" signal — the code-review pipeline treats it as a pass
        // (validate-prerequisites.stage.ts), so we do too.
        const permission =
            await this.permissionValidationService.validateExecutionPermissions(
                organizationAndTeamData,
                undefined,
                ChatWithKodyFromGitUseCase.name,
            );

        const permissionBlocked =
            !permission.allowed &&
            permission.errorType !== ValidationErrorType.NOT_ERROR;
        // The license read never answered: the org may be paying, so this is
        // our outage to report, not a plan to point at (#2452).
        const licenseUnavailable =
            permission.errorType === ValidationErrorType.LICENSE_UNAVAILABLE;

        // Nobody asked for Kody here, so the BYOK pointer would land on every
        // reply of every thread. Stay quiet; the log carries the reason.
        if (permissionBlocked && implicit) {
            this.logImplicitReplySilence(
                licenseUnavailable ? 'license_unavailable' : 'plan_blocked',
                silenceContext,
            );
            return;
        }

        if (permissionBlocked) {
            this.logger.warn({
                message: licenseUnavailable
                    ? 'Conversation not run: the license check is unavailable; replying with a retry note'
                    : 'Conversation blocked by plan policy (no BYOK outside trial); replying with BYOK guidance',
                context: ChatWithKodyFromGitUseCase.name,
                metadata: {
                    organizationAndTeamData,
                    repository: repository.name,
                    pullRequestNumber,
                    errorType: permission.errorType,
                    subscriptionStatus: permission.subscriptionStatus,
                },
            });

            await this.replyInConversation({
                topLevelComment,
                params,
                organizationAndTeamData,
                repository,
                pullRequestNumber,
                comment,
                discussionId: params.payload?.object_attributes?.discussion_id,
                body: this.withKodyMarker(
                    licenseUnavailable
                        ? CONVERSATION_LICENSE_UNAVAILABLE_MESSAGE
                        : CONVERSATION_PLAN_GATE_MESSAGE,
                    params.platformType,
                ),
            });
            return;
        }

        if (
            implicit &&
            !(await this.isReplyAddressedToKody(replyThread, silenceContext))
        ) {
            return;
        }

        const originalKodyComment = this.getOriginalKodyComment(
            comment,
            normalizedComments,
            params.platformType,
        );
        const othersReplies = this.getOthersReplies(
            comment,
            normalizedComments,
            params.platformType,
        );
        const sender = this.getSender(params);

        const responsePolicy = PlatformResponsePolicyFactory.create(
            params.platformType,
        );

        let ackResponse;
        let ackResponseId = null;
        let parentId = null;

        if (responsePolicy.usesReaction()) {
            await this.codeManagementService.addReactionToComment({
                organizationAndTeamData,
                repository,
                prNumber: pullRequestNumber,
                commentId: comment.id,
                reaction: responsePolicy.getAcknowledgmentReaction(),
            });
        } else if (responsePolicy.requiresAcknowledgment()) {
            ackResponse =
                await this.codeManagementService.createResponseToComment({
                    organizationAndTeamData,
                    inReplyToId: comment.id,
                    discussionId:
                        params.payload?.object_attributes?.discussion_id ??
                        comment.discussionId,
                    threadId: comment.threadId,
                    body: responsePolicy.getAcknowledgmentBody(),
                    repository,
                    prNumber: pullRequestNumber,
                });

            if (!ackResponse) {
                this.logger.warn({
                    message: 'Failed to create acknowledgment response',
                    context: ChatWithKodyFromGitUseCase.name,
                    metadata: {
                        repository: repository.name,
                        pullRequestNumber,
                        commentId: comment.id,
                    },
                });
                return RETRY;
            }

            [ackResponseId, parentId] = this.getAcknowledgmentIds(
                originalKodyComment,
                ackResponse,
                params.platformType,
                comment,
            );

            if (!ackResponseId || !parentId) {
                this.logger.warn({
                    message:
                        'Failed to get acknowledgment response ID or parent ID',
                    context: ChatWithKodyFromGitUseCase.name,
                    metadata: {
                        repository: repository.name,
                        pullRequestNumber,
                        commentId: comment.id,
                    },
                });
                return RETRY;
            }
        }

        const gitUser = this.getGitUser(params);

        const originalSuggestion = await this.resolveOriginatingSuggestion({
            organizationAndTeamData,
            repositoryId: repository.id,
            pullRequestNumber,
            // Azure numbers comments within a thread, so a thread's first
            // comment is 1 on every thread; a finding stores the thread id,
            // inline (the created thread) and PR-level (#2420) alike.
            originalKodyCommentId:
                params.platformType === PlatformType.AZURE_REPOS
                    ? (originalKodyComment?.threadId ?? originalKodyComment?.id)
                    : originalKodyComment?.id,
            // GitLab stores an inline finding under its first note id, but a
            // PR-level one under the discussion createIssueComment opened.
            discussionId:
                params.platformType === PlatformType.GITLAB
                    ? (params.payload?.object_attributes?.discussion_id ??
                      comment.discussionId)
                    : undefined,
        });

        const prepareContext = this.prepareContext({
            comment,
            originalKodyComment,
            originalSuggestion,
            gitUser,
            othersReplies,
            pullRequestNumber,
            repository,
            pullRequestDescription,
            platformType: params.platformType,
            headRef,
            baseRef,
            defaultBranch,
            customInstructions: this.extractCustomInstructions(params),
        });

        const thread = createThreadId(
            {
                organizationId: organizationAndTeamData.organizationId,
                teamId: organizationAndTeamData.teamId,
                repositoryId: repository.id,
                userId: sender.id,
                suggestionCommentId: originalKodyComment?.id || comment?.id,
            },
            {
                prefix: 'cmc',
            },
        );

        const commandType = this.commandManager.getCommandType(
            prepareContext.userQuestion,
        );

        const response = await this.processCommand(commandType, {
            prepareContext,
            organizationAndTeamData,
            thread,
        });

        if (!response) {
            this.logger.warn({
                message: 'No response generated by Kody',
                context: ChatWithKodyFromGitUseCase.name,
                metadata: {
                    repository: repository.name,
                    pullRequestNumber,
                    commentId: comment.id,
                },
            });
            return RETRY;
        }

        try {
            if (responsePolicy.usesReaction()) {
                await this.replyInConversation({
                    topLevelComment,
                    params,
                    organizationAndTeamData,
                    repository,
                    pullRequestNumber,
                    comment,
                    discussionId:
                        params.payload?.object_attributes?.discussion_id,
                    body: this.withKodyMarker(response, params.platformType),
                });

                this.logger.log({
                    message: 'Attempting to remove reaction from comment',
                    context: ChatWithKodyFromGitUseCase.name,
                    metadata: {
                        commentId: comment.id,
                        reaction: responsePolicy.getAcknowledgmentReaction(),
                        organizationAndTeamData,
                    },
                });

                try {
                    await this.codeManagementService.removeReactionsFromComment(
                        {
                            organizationAndTeamData,
                            repository,
                            prNumber: pullRequestNumber,
                            commentId: comment.id,
                            reactions: [
                                responsePolicy.getAcknowledgmentReaction(),
                            ],
                        },
                    );

                    this.logger.log({
                        message: 'Successfully removed reaction from comment',
                        context: ChatWithKodyFromGitUseCase.name,
                        metadata: {
                            commentId: comment.id,
                            organizationAndTeamData,
                        },
                    });
                } catch (removeError) {
                    this.logger.error({
                        message: 'Failed to remove reaction from comment',
                        context: ChatWithKodyFromGitUseCase.name,
                        error: removeError,
                        metadata: {
                            commentId: comment.id,
                            organizationAndTeamData,
                            reaction:
                                responsePolicy.getAcknowledgmentReaction(),
                        },
                    });
                }
            } else if (responsePolicy.requiresAcknowledgment()) {
                await this.codeManagementService.updateResponseToComment({
                    organizationAndTeamData,
                    parentId,
                    commentId: ackResponseId,
                    body: this.withKodyMarker(response, params.platformType),
                    prNumber: pullRequestNumber,
                    repository,
                });
            }

            this.logger.log({
                message: 'Successfully executed conversation flow',
                context: ChatWithKodyFromGitUseCase.name,
                metadata: {
                    repository: repository.name,
                    pullRequestNumber,
                    commentId: comment.id,
                    responseId: ackResponseId,
                    organizationAndTeamData,
                },
            });
        } catch (error) {
            this.logger.error({
                message:
                    'Failed to create/update response in conversation flow',
                context: ChatWithKodyFromGitUseCase.name,
                error,
                metadata: {
                    repository: repository.name,
                    pullRequestNumber,
                    commentId: comment.id,
                    organizationAndTeamData,
                },
            });
            return RETRY;
        }
    }

    private async handleBusinessLogicInvalidContextFlow(
        params: WebhookParams,
        repository: Repository,
        pullRequestNumber: number,
        organizationAndTeamData: OrganizationAndTeamData,
    ): Promise<FlowOutcome> {
        const allComments =
            await this.codeManagementService.getPullRequestReviewComment({
                organizationAndTeamData,
                filters: {
                    pullRequestNumber,
                    repository,
                    discussionId:
                        params.payload?.object_attributes?.discussion_id,
                },
            });

        // GitLab-only: when discussion_id is missing from the webhook,
        // getPullRequestReviewComment returns raw discussions (with notes[]).
        // Flatten to note-shaped objects so find-by-note-id works.
        const isGitLabWithMissingDiscussionId =
            params.payload?.object_attributes !== undefined &&
            !params.payload?.object_attributes?.discussion_id;

        const normalizedComments = isGitLabWithMissingDiscussionId
            ? allComments?.flatMap((d) => {
                  const firstNote = d.notes?.[0];
                  return (d.notes || []).map((note) => ({
                      ...note,
                      id: note.id,
                      discussionId: d.id,
                      originalCommit: firstNote
                          ? {
                                body: firstNote.body,
                                id: firstNote.id,
                            }
                          : undefined,
                  }));
              })
            : allComments;

        const commentId = this.getCommentId(params);
        const comment =
            params.platformType !== PlatformType.AZURE_REPOS
                ? normalizedComments?.find((c) => c.id === commentId)
                : this.getReviewThreadByCommentId(
                      commentId,
                      normalizedComments,
                      params,
                  );

        if (!comment) {
            this.logger.warn({
                message: 'Comment not found for invalid business logic context',
                context: ChatWithKodyFromGitUseCase.name,
                metadata: {
                    repository: repository.name,
                    pullRequestNumber,
                    commentId,
                    organizationAndTeamData,
                },
            });
            return RETRY;
        }

        const response =
            await this.codeManagementService.createResponseToComment({
                organizationAndTeamData,
                inReplyToId: comment.id,
                discussionId:
                    params.payload?.object_attributes?.discussion_id ??
                    comment.discussionId,
                threadId: comment.threadId ?? comment?.in_reply_to_id,
                body: ACKNOWLEDGMENT_MESSAGES.BUSINESS_LOGIC_INVALID_CONTEXT,
                repository,
                prNumber: pullRequestNumber,
            });

        if (!response) {
            this.logger.warn({
                message:
                    'Failed to create response for invalid business logic context',
                context: ChatWithKodyFromGitUseCase.name,
                metadata: {
                    repository: repository.name,
                    pullRequestNumber,
                    commentId: comment.id,
                    organizationAndTeamData,
                },
            });
            return RETRY;
        }

        this.logger.log({
            message:
                'Successfully showed invalid context message for business logic command',
            context: ChatWithKodyFromGitUseCase.name,
            metadata: {
                organizationAndTeamData,
                repository: repository.name,
                pullRequestNumber,
                commentId: comment.id,
                responseId: response.id,
            },
        });
    }

    private async getIntegrationConfig(
        platformType: PlatformType,
        repository: Repository,
        source?: WebhookSource,
    ): Promise<IntegrationConfigEntity> {
        return await this.codeManagementService.findTeamAndOrganizationIdByConfigKey(
            source
                ? {
                      repository,
                      host: source.host,
                      repositoryFullName: source.repositoryFullName,
                      dataCenterRepository: source.dataCenterRepository,
                  }
                : { repository },
            platformType,
        );
    }

    private extractOrganizationAndTeamData(
        integrationConfig: IntegrationConfigEntity,
    ): OrganizationAndTeamData {
        return {
            organizationId:
                integrationConfig?.integration?.organization?.uuid ??
                integrationConfig?.team?.organization?.uuid,
            teamId: integrationConfig?.team?.uuid,
        };
    }

    private getRepository(params: WebhookParams): Repository {
        const repository = commentRepositoryOf(params);

        // Webhook payloads carry the platform's numeric id (GitHub, GitLab,
        // Azure), while the stored configuration keys are strings and every
        // lookup compares them with `===`. Normalizing here keeps every caller
        // on the same side of that comparison. A payload with no id is left as
        // it was: callers already handle that shape.
        if (repository.id == null) return repository;
        return { ...repository, id: String(repository.id) };
    }

    private getRepositoryOwner(
        params: WebhookParams,
        repository?: Repository,
    ): string {
        if (repository?.owner?.trim()) {
            return repository.owner.trim();
        }

        switch (params.platformType) {
            case PlatformType.GITHUB: {
                const fallbackRepository =
                    this.extractRepositoryFromGitHubPullRequestUrl(params);
                return (
                    params.payload?.repository?.owner?.login ||
                    fallbackRepository.owner ||
                    ''
                );
            }
            case PlatformType.GITLAB:
                return (
                    params.payload?.project?.namespace ||
                    params.payload?.project?.path_with_namespace
                        ?.split('/')
                        ?.slice(0, -1)
                        ?.join('/') ||
                    ''
                );
            case PlatformType.BITBUCKET:
                return (
                    params.payload?.repository?.workspace?.slug ||
                    params.payload?.repository?.owner?.username ||
                    params.payload?.repository?.full_name?.split('/')?.at(0) ||
                    ''
                );
            case PlatformType.AZURE_REPOS:
                return (
                    params.payload?.resource?.repository?.project?.name ||
                    params.payload?.resourceContainers?.project?.id ||
                    ''
                );
            default:
                return '';
        }
    }

    private extractRepositoryFromGitHubPullRequestUrl(params: WebhookParams): {
        owner: string;
        name: string;
    } {
        const pullRequestUrl = params.payload?.issue?.pull_request?.url;

        if (typeof pullRequestUrl !== 'string' || !pullRequestUrl.length) {
            return { owner: '', name: '' };
        }

        const match = pullRequestUrl.match(
            /\/repos\/([^/]+)\/([^/]+)\/pulls\/\d+/,
        );

        if (!match) {
            return { owner: '', name: '' };
        }

        return {
            owner: match[1],
            name: match[2],
        };
    }

    private getPullRequestNumber(params: WebhookParams): number {
        switch (params.platformType) {
            case PlatformType.GITHUB:
                if (
                    params.event === 'issue_comment' &&
                    params.payload?.issue?.pull_request?.url
                ) {
                    const url = params.payload.issue.pull_request.url;
                    const match = url.match(/\/pulls\/(\d+)/);
                    if (match) {
                        return parseInt(match[1], 10);
                    } else {
                        return 0;
                    }
                }

                return params.payload?.pull_request?.number || 0;
            case PlatformType.GITLAB:
                return params.payload?.merge_request?.iid;
            case PlatformType.BITBUCKET:
                return params.payload?.pullrequest?.id;
            case PlatformType.AZURE_REPOS:
                return params.payload?.resource?.pullRequest?.pullRequestId;
            case PlatformType.FORGEJO:
                // An issue_comment carries the PR as `issue`; a review comment as `pull_request`.
                return (
                    params.payload?.pull_request?.number ||
                    params.payload?.issue?.number ||
                    0
                );
            default:
                this.logger.warn({
                    message: `Unsupported platform type: ${params.platformType}`,
                    context: ChatWithKodyFromGitUseCase.name,
                    metadata: { platformType: params.platformType },
                });
                return 0;
        }
    }

    /** The PR's branch, read from the PR when the webhook leaves it out. */
    private async pullRequestHeadRef(
        organizationAndTeamData: OrganizationAndTeamData,
        repository: Repository,
        prNumber: number,
        platformType: PlatformType,
    ): Promise<string | undefined> {
        try {
            const pullRequest =
                (await this.codeManagementService.getPullRequest(
                    {
                        organizationAndTeamData,
                        repository: {
                            id: repository.id,
                            name: repository.name,
                        },
                        prNumber,
                    },
                    platformType,
                )) as { head?: { ref?: string } } | undefined;
            return pullRequest?.head?.ref || undefined;
        } catch (error) {
            // Without it, the task is still read from the title and body.
            this.logger.warn({
                message:
                    "Couldn't read the PR's branch for business logic; reading the task from its title and body",
                context: ChatWithKodyFromGitUseCase.name,
                error,
                metadata: {
                    organizationId: organizationAndTeamData.organizationId,
                    repository: repository.name,
                    prNumber,
                },
            });
            return undefined;
        }
    }

    private getHeadRef(params: WebhookParams): string {
        switch (params.platformType) {
            case PlatformType.GITHUB:
                return params.payload?.pull_request?.head?.ref || '';
            case PlatformType.GITLAB:
                return params.payload?.merge_request?.source_branch || '';
            case PlatformType.BITBUCKET:
                return params.payload?.pullrequest?.source?.branch?.name || '';
            case PlatformType.AZURE_REPOS:
                return (
                    params.payload?.resource?.pullRequest?.sourceRefName?.replace(
                        'refs/heads/',
                        '',
                    ) || ''
                );
            case PlatformType.FORGEJO:
                return params.payload?.pull_request?.head?.ref || '';
            default:
                this.logger.warn({
                    message: `Unsupported platform type: ${params.platformType} for head ref`,
                    context: ChatWithKodyFromGitUseCase.name,
                    metadata: { platformType: params.platformType },
                });
                return '';
        }
    }

    private getBaseRef(params: WebhookParams): string {
        switch (params.platformType) {
            case PlatformType.GITHUB:
                return params.payload?.pull_request?.base?.ref || '';
            case PlatformType.GITLAB:
                return params.payload?.merge_request?.target_branch || '';
            case PlatformType.BITBUCKET:
                return (
                    params.payload?.pullrequest?.destination?.branch?.name || ''
                );
            case PlatformType.AZURE_REPOS:
                return (
                    params.payload?.resource?.pullRequest?.targetRefName?.replace(
                        'refs/heads/',
                        '',
                    ) || ''
                );
            case PlatformType.FORGEJO:
                return params.payload?.pull_request?.base?.ref || '';
            default:
                this.logger.warn({
                    message: `Unsupported platform type: ${params.platformType} for base ref`,
                    context: ChatWithKodyFromGitUseCase.name,
                    metadata: { platformType: params.platformType },
                });
                return '';
        }
    }

    private getDefaultBranch(params: WebhookParams): string {
        switch (params.platformType) {
            case PlatformType.GITHUB:
                return (
                    params.payload?.repository?.default_branch ||
                    params.payload?.pull_request?.base?.repo?.default_branch ||
                    ''
                );
            case PlatformType.GITLAB:
                return (
                    params.payload?.project?.default_branch ||
                    params.payload?.repository?.default_branch ||
                    ''
                );
            case PlatformType.BITBUCKET:
                return (
                    params.payload?.repository?.mainbranch?.name ||
                    params.payload?.pullrequest?.destination?.branch?.name ||
                    ''
                );
            case PlatformType.AZURE_REPOS:
                return (
                    params.payload?.resource?.repository?.defaultBranch?.replace(
                        'refs/heads/',
                        '',
                    ) || ''
                );
            case PlatformType.FORGEJO:
                return (
                    params.payload?.repository?.default_branch ||
                    params.payload?.pull_request?.base?.repo?.default_branch ||
                    ''
                );
            default:
                this.logger.warn({
                    message: `Unsupported platform type: ${params.platformType} for default branch`,
                    context: ChatWithKodyFromGitUseCase.name,
                    metadata: { platformType: params.platformType },
                });
                return '';
        }
    }

    private getPullRequestTitle(params: WebhookParams): string | undefined {
        const payload = params.payload;
        const title =
            params.platformType === PlatformType.GITLAB
                ? payload?.merge_request?.title
                : params.platformType === PlatformType.BITBUCKET
                  ? payload?.pullrequest?.title
                  : params.platformType === PlatformType.AZURE_REPOS
                    ? payload?.resource?.pullRequest?.title
                    : (payload?.issue?.title ?? payload?.pull_request?.title);
        return typeof title === 'string' && title.trim() ? title : undefined;
    }

    private getPullRequestDescription(params: WebhookParams): string {
        let description: string;

        switch (params.platformType) {
            case PlatformType.GITHUB:
                // Se for issue_comment, pegar description do issue
                if (params.event === 'issue_comment') {
                    description = this.normalizeDescription(
                        params.payload?.issue?.body,
                    );
                } else {
                    // Caso normal (PR webhook)
                    description =
                        this.normalizeDescription(
                            params.payload?.pull_request?.body,
                        ) ||
                        this.normalizeDescription(
                            params.payload?.pull_request?.description,
                        );
                }
                break;
            case PlatformType.GITLAB:
                description =
                    this.normalizeDescription(
                        params.payload?.merge_request?.description,
                    ) ||
                    this.normalizeDescription(
                        params.payload?.merge_request?.body,
                    );
                break;
            case PlatformType.BITBUCKET:
                description =
                    this.normalizeDescription(
                        params.payload?.pullrequest?.description,
                    ) ||
                    this.normalizeDescription(
                        params.payload?.pullrequest?.summary,
                    );
                break;
            case PlatformType.AZURE_REPOS:
                description = this.normalizeDescription(
                    params.payload?.resource?.pullRequest?.description,
                );
                break;
            case PlatformType.FORGEJO:
                description =
                    this.normalizeDescription(
                        params.payload?.pull_request?.body,
                    ) || this.normalizeDescription(params.payload?.issue?.body);
                break;
            default:
                this.logger.warn({
                    message: `Unsupported platform type: ${params.platformType} for PR description`,
                    context: ChatWithKodyFromGitUseCase.name,
                    metadata: { platformType: params.platformType },
                });
                return '';
        }

        this.logger.log({
            message: 'PR description extracted',
            context: ChatWithKodyFromGitUseCase.name,
            serviceName: ChatWithKodyFromGitUseCase.name,
            metadata: {
                platformType: params.platformType,
                hasDescription: !!description,
                descriptionLength: description.length,
                descriptionPreview: description.substring(0, 100),
            },
        });

        return description;
    }

    /**
     * Normalizes a PR description value into a plain string.
     *
     * Some platforms (notably Bitbucket Cloud and Bitbucket Data Center) send the
     * description as an object with `raw`/`html`/`markup` fields instead of a bare
     * string. This helper accepts both shapes so the downstream code never calls
     * `.substring()` on an object.
     */
    private normalizeDescription(value: unknown): string {
        if (typeof value === 'string') {
            return value;
        }

        if (value && typeof value === 'object') {
            const record = value as Record<string, unknown>;
            if (typeof record.raw === 'string') {
                return record.raw;
            }
            if (typeof record.text === 'string') {
                return record.text;
            }
            if (typeof record.html === 'string') {
                return record.html;
            }
        }

        return '';
    }

    private getReviewThreadByCommentId(
        commentId: number,
        reviewComments: any[],
        params?: WebhookParams,
    ): any | null {
        try {
            if (params?.platformType === PlatformType.AZURE_REPOS) {
                const threadId = this.getThreadIdFromAzurePayload(params);
                if (threadId) {
                    const thread = reviewComments?.find(
                        (t) => t.threadId === threadId,
                    );
                    if (thread) {
                        // getPullRequestReviewComment groups Azure comments
                        // by thread and only puts comments AFTER the first
                        // one into `.replies` — the thread's root comment is
                        // kept on `thread` itself. A brand-new `@kody
                        // <question>` (not a reply to an existing thread) IS
                        // that root comment, so it must be matched here too;
                        // searching only `.replies` silently drops it.
                        if (thread.id === commentId) {
                            return {
                                ...thread,
                                thread,
                            };
                        }

                        const targetComment = thread.replies?.find(
                            (c: any) => c.id === commentId,
                        );
                        if (targetComment) {
                            return {
                                ...targetComment,
                                thread,
                            };
                        }
                    }
                }
            }

            return null;
        } catch (error) {
            this.logger.error({
                message: 'Failed to find thread by commentId',
                context:
                    'ChatWithKodyFromGitUseCase.getReviewThreadByCommentId',
                error,
                metadata: { commentId, platformType: params?.platformType },
            });
            return null;
        }
    }

    /**
     * The comment a GitHub `issue_comment` webhook carries, shaped like the
     * review comments the rest of this flow reads. Undefined for inline review
     * replies, whose ids are looked up in the PR's review comments.
     */
    private topLevelCommentOf(params: WebhookParams): Comment | undefined {
        if (
            params.platformType !== PlatformType.GITHUB ||
            params.event !== 'issue_comment'
        ) {
            return undefined;
        }
        // GitHub reports a comment on a plain issue through the same
        // `issue_comment` event. There is no pull request to read and no PR
        // number to answer with, so it is not this flow's comment.
        if (!params.payload?.issue?.pull_request) {
            return undefined;
        }
        const payloadComment = params.payload?.comment;
        if (!payloadComment?.id) {
            return undefined;
        }
        return {
            id: payloadComment.id,
            body: payloadComment.body ?? '',
            user: payloadComment.user ?? params.payload?.sender,
        };
    }

    /**
     * Answers in the place the question was asked. A conversation comment
     * cannot be answered through `pulls.createReplyForReviewComment`: that
     * call only accepts inline review comment ids.
     */
    private async replyInConversation(args: {
        topLevelComment?: Comment;
        /** The provider's discussion/thread id, when the webhook carries one. */
        discussionId?: string;
        organizationAndTeamData: OrganizationAndTeamData;
        repository: Repository;
        pullRequestNumber: number;
        comment: Comment;
        body: string;
    }): Promise<void> {
        if (args.topLevelComment) {
            const posted = await this.codeManagementService.createIssueComment({
                organizationAndTeamData: args.organizationAndTeamData,
                repository: args.repository,
                prNumber: args.pullRequestNumber,
                body: args.body,
            });
            // A null answer means the comment was not written. Swallowing it
            // would complete the delivery claim and leave the reporter with
            // silence, so the caller's failure path has to see it.
            if (!posted) {
                this.logger.warn({
                    message: 'Failed to answer a conversation comment',
                    context: ChatWithKodyFromGitUseCase.name,
                    metadata: {
                        repository: args.repository.name,
                        pullRequestNumber: args.pullRequestNumber,
                        commentId: args.comment.id,
                    },
                });
                throw new Error('Failed to answer a conversation comment');
            }
            return;
        }
        await this.codeManagementService.createResponseToComment({
            organizationAndTeamData: args.organizationAndTeamData,
            inReplyToId: args.comment.id,
            discussionId: args.discussionId ?? args.comment.discussionId,
            threadId: args.comment.threadId,
            body: args.body,
            repository: args.repository,
            prNumber: args.pullRequestNumber,
        });
    }

    private getCommentId(params: WebhookParams): number {
        switch (params.platformType) {
            case PlatformType.GITHUB:
                return params.payload?.comment?.id;
            case PlatformType.GITLAB:
                return params.payload?.object_attributes?.id;
            case PlatformType.BITBUCKET:
                return params.payload?.comment?.id;
            case PlatformType.AZURE_REPOS:
                return params.payload?.resource?.comment?.id;
            case PlatformType.FORGEJO:
                return params.payload?.comment?.id;
            default:
                this.logger.warn({
                    message: `Unsupported platform type: ${params.platformType}`,
                    context: ChatWithKodyFromGitUseCase.name,
                    metadata: { platformType: params.platformType },
                });
                return 0;
        }
    }

    private getThreadIdFromAzurePayload(params: WebhookParams): number | null {
        if (params.platformType !== PlatformType.AZURE_REPOS) {
            return null;
        }

        try {
            // Extrair threadId da URL nos _links do comentário
            const threadLink =
                params.payload?.resource?.comment?._links?.threads?.href;
            if (threadLink) {
                const threadIdMatch = threadLink.match(/\/threads\/(\d+)/);
                if (threadIdMatch) {
                    return parseInt(threadIdMatch[1], 10);
                }
            }

            // Fallback: extrair da URL do HTML (discussionId)
            const htmlContent =
                params.payload?.message?.html ||
                params.payload?.detailedMessage?.html;
            if (htmlContent) {
                const discussionIdMatch =
                    htmlContent.match(/discussionId=(\d+)/);
                if (discussionIdMatch) {
                    return parseInt(discussionIdMatch[1], 10);
                }
            }

            return null;
        } catch (error) {
            this.logger.error({
                message: 'Failed to extract threadId from Azure payload',
                context: ChatWithKodyFromGitUseCase.name,
                error,
                metadata: { platformType: params.platformType },
            });
            return null;
        }
    }

    /** The reply's thread as the classifier reads it (reply-thread.ts). */
    private buildReplyThread(
        comment: Comment,
        allComments: Comment[],
        platformType: PlatformType,
    ): ThreadMessage[] | undefined {
        return buildReplyThread(comment, allComments, platformType);
    }

    /** Runs the classifier; any failure means silence (fail closed). */
    private async isReplyAddressedToKody(
        thread: ThreadMessage[],
        silenceContext: {
            organizationAndTeamData: OrganizationAndTeamData;
            pullRequestNumber: number;
            platformType: PlatformType;
        } & Record<string, unknown>,
    ): Promise<boolean> {
        try {
            const addressed = await classifyImplicitReply({
                thread,
                permissionValidationService: this.permissionValidationService,
                organizationAndTeamData: silenceContext.organizationAndTeamData,
                prNumber: silenceContext.pullRequestNumber,
                platformType: silenceContext.platformType,
            });

            if (!addressed) {
                this.logImplicitReplySilence('classified_no', silenceContext);
            }

            return addressed;
        } catch (error) {
            this.logImplicitReplySilence(
                'classifier_error',
                silenceContext,
                error,
            );
            return false;
        }
    }

    /**
     * One structured line per unanswered unmentioned reply, so a path that
     * went quiet (classifier_error climbing for an org) can be queried.
     */
    private logImplicitReplySilence(
        reason: ImplicitReplySilence,
        silenceContext: Record<string, unknown>,
        error?: unknown,
    ): void {
        const level =
            reason === 'classifier_error' ? llmErrorLogLevel(error) : 'log';

        this.logger[level]({
            message: `Unmentioned reply left unanswered: ${reason}`,
            context: ChatWithKodyFromGitUseCase.name,
            metadata: { implicitReplySilence: reason, ...silenceContext },
            error: error instanceof Error ? error : undefined,
        });
    }

    /**
     * `conversation.implicitReplies` for the PR's repository (#2576). Off means
     * Kody answers an unmentioned reply in its own review thread only when
     * someone writes `@kody`.
     *
     * Read through the config cascade at repository scope: the stored deltas
     * merge with the repository's `kodus-config.yml`, which only applies when
     * the repository enabled `kodusConfigFileOverridesWebPreferences`. The
     * reply is not tied to a file, so a directory-scoped value is out of scope
     * here. It is read after the free gate, never before: the gate silences
     * most replies at no cost, and the read only happens for a reply that would
     * otherwise reach the classifier, which costs a model call.
     *
     * A config that cannot be read keeps today's behaviour: the classifier
     * decides, as it did before this setting existed.
     */
    private async implicitRepliesDisabled(
        organizationAndTeamData: OrganizationAndTeamData,
        repository: Repository,
    ): Promise<boolean> {
        if (!this.codeBaseConfigService) {
            return false;
        }

        try {
            const config = await this.codeBaseConfigService.getSimpleConfig(
                organizationAndTeamData,
                { repositoryId: repository.id },
            );

            // `getSimpleConfig` merges the deltas stored on the config row; the
            // repository's `kodus-config.yml` is a separate layer of the same
            // cascade (`getMergedCodeReviewConfigs` reads it, and this setting
            // is documented in `default-kodus-config.yml`). Read it here and let
            // it win over the stored deltas, as the review pipeline does. A file
            // that cannot be read leaves the stored decision in place.
            let fileValue: boolean | undefined;
            try {
                const fileConfig =
                    await this.codeBaseConfigService.getKodusConfigFile({
                        organizationAndTeamData,
                        repository,
                        // The file only overrides the stored preferences when
                        // the repository opted in, as in the review pipeline.
                        // The loader defaults to true, so an undefined value
                        // here would silently reverse that decision.
                        overrideConfig:
                            config?.kodusConfigFileOverridesWebPreferences ??
                            false,
                        // An invalid risk/approval block must not discard the
                        // whole file: the pipeline isolates those fields and
                        // keeps the rest, and `conversation` is one of them.
                        tolerateReviewSettingsErrors: true,
                    });
                fileValue = fileConfig?.conversation?.implicitReplies;
            } catch (error) {
                this.logger.warn({
                    message:
                        'Could not read the repository kodus-config.yml: the stored conversation setting applies',
                    context: ChatWithKodyFromGitUseCase.name,
                    error,
                    metadata: {
                        organizationAndTeamData,
                        repository: repository.name,
                    },
                });
            }

            if (fileValue !== undefined) {
                return fileValue === false;
            }

            return config?.conversation?.implicitReplies === false;
        } catch (error) {
            this.logger.warn({
                message:
                    'Could not read the conversation settings: implicit replies stay as they were',
                context: ChatWithKodyFromGitUseCase.name,
                error,
                metadata: {
                    organizationAndTeamData,
                    repository: repository.name,
                },
            });

            return false;
        }
    }

    /**
     * Kody's answers carry the same hidden marker as its review comments, so
     * the reply webhook they trigger is recognized as Kody's own without
     * depending on the bot's login. The second marker tells an answer apart
     * from a finding for anything reading the PR (the e2e harness does).
     * Bitbucket renders raw HTML as text, so there the answer opens with the
     * visible chip its findings already carry; without it, a later reply's
     * thread would show Kody's earlier answer as written by the customer's
     * account.
     */
    private withKodyMarker(body: string, platformType: PlatformType): string {
        if (typeof body !== 'string' || isKodyAuthoredBody(body)) {
            return body;
        }
        if (platformType === PlatformType.BITBUCKET) {
            return `\`${KODY_IDENTIFIERS.MARKDOWN_IDENTIFIERS.BITBUCKET}\` ${body}`;
        }
        return `${body}\n\n${KODY_CONVERSATION_MARKER}`;
    }

    private shouldIgnoreComment(
        comment: any,
        platformType: PlatformType,
    ): boolean {
        return (
            this.isKodyComment(comment, platformType) ||
            !this.mentionsKody(comment)
        );
    }

    private getOriginalKodyComment(
        comment: Comment,
        allComments: Comment[],
        platformType: PlatformType,
    ): Comment | undefined {
        return getOriginalKodyComment(comment, allComments, platformType);
    }

    private getOthersReplies(
        comment: Comment,
        allComments: Comment[],
        platformType: PlatformType,
    ): Comment[] {
        return getOthersReplies(comment, allComments, platformType);
    }

    private getSender(params: WebhookParams): Sender {
        return eventSenderOf(params);
    }

    /**
     * The stored suggestion the Kody comment came from — carries the rule ids a
     * refinement needs, which the PR thread itself never exposes. Best-effort:
     * a miss just means the agent works from the comment text alone.
     */
    private async resolveOriginatingSuggestion({
        organizationAndTeamData,
        repositoryId,
        pullRequestNumber,
        originalKodyCommentId,
        discussionId,
    }: {
        organizationAndTeamData: OrganizationAndTeamData;
        repositoryId?: string;
        pullRequestNumber?: number;
        originalKodyCommentId?: string | number;
        discussionId?: string;
    }): Promise<OriginatingSuggestion | undefined> {
        const commentIds = [originalKodyCommentId, discussionId]
            .filter((id) => id != null && id !== '')
            .map(String);
        if (
            !this.pullRequestsService ||
            !repositoryId ||
            pullRequestNumber == null ||
            !commentIds.length
        ) {
            return undefined;
        }

        try {
            const pullRequest =
                await this.pullRequestsService.findByNumberAndRepositoryId(
                    pullRequestNumber,
                    repositoryId,
                    organizationAndTeamData,
                );

            // Line-level findings hang off files[]; PR-level ones live in their
            // own array. Both carry the rule ids, so search both.
            const suggestion = [
                ...(pullRequest?.files?.flatMap(
                    (file) => file.suggestions ?? [],
                ) ?? []),
                ...(pullRequest?.prLevelSuggestions ?? []),
            ].find((s) => commentIds.includes(String(s?.comment?.id)));

            if (!suggestion) {
                return undefined;
            }

            return {
                suggestionId: suggestion.id,
                label: suggestion.label,
                brokenKodyRulesIds: suggestion.brokenKodyRulesIds,
            };
        } catch (error) {
            this.logger.warn({
                message:
                    'Could not resolve the suggestion behind the Kody comment',
                context: ChatWithKodyFromGitUseCase.name,
                metadata: {
                    organizationAndTeamData,
                    pullRequestNumber,
                    originalKodyCommentId,
                    discussionId,
                },
                error,
            });
            return undefined;
        }
    }

    private prepareContext(params: Parameters<typeof prepareContext>[0]): any {
        return prepareContext(params);
    }

    private mentionsKody(comment: Comment): boolean {
        const commentBody = withoutLeadingQuote(comment.body)
            .trimStart()
            .toLowerCase();
        return [KODY_COMMANDS.KODY_MENTION, KODY_COMMANDS.KODUS_MENTION].some(
            (keyword) => commentBody.startsWith(keyword),
        );
    }

    private isKodyComment(
        comment: Comment,
        platformType: PlatformType,
    ): boolean {
        return isKodyComment(comment, platformType);
    }

    private getAcknowledgmentIds(
        originalKodyComment: Comment,
        ackResponse: any,
        platformType: PlatformType,
        comment?: Comment,
    ): [ackResponseId: string, parentId: string] {
        let ackResponseId;
        let parentId;

        switch (platformType) {
            case PlatformType.GITHUB:
                ackResponseId = ackResponse.id;
                parentId = originalKodyComment?.id;
                break;
            case PlatformType.GITLAB:
                ackResponseId = ackResponse.id;
                parentId = comment?.id;
                break;
            case PlatformType.BITBUCKET:
                ackResponseId = ackResponse.id;
                parentId =
                    ackResponse.parent?.id === comment?.id
                        ? ackResponse.parent?.id
                        : originalKodyComment?.id;
                break;
            case PlatformType.AZURE_REPOS:
                ackResponseId = ackResponse?.id;
                parentId = originalKodyComment?.threadId;
                break;
            default:
                this.logger.warn({
                    message: `Unsupported platform type: ${platformType}`,
                    context: ChatWithKodyFromGitUseCase.name,
                    metadata: {
                        originalKodyComment,
                        ackResponse,
                        platformType,
                    },
                });
                return ['', ''];
        }

        if (!ackResponseId || !parentId) {
            return ['', ''];
        }

        return [ackResponseId, parentId];
    }

    private getBusinessLogicAcknowledgmentIds(
        ackResponse: any,
        platformType: PlatformType,
    ): [string | number | null, string | number | null] {
        let ackResponseId;
        let parentId;

        switch (platformType) {
            case PlatformType.GITHUB:
                ackResponseId = ackResponse?.id;
                parentId = ackResponse?.id;
                break;

            case PlatformType.GITLAB:
                ackResponseId = ackResponse?.id;
                parentId = ackResponse?.notes?.[0]?.id;
                break;

            case PlatformType.BITBUCKET:
                ackResponseId = ackResponse?.id;
                parentId = ackResponse?.id;
                break;

            case PlatformType.AZURE_REPOS:
                ackResponseId = ackResponse?.id;
                parentId = ackResponse?.threadId;
                break;

            default:
                ackResponseId = ackResponse?.id;
                parentId = ackResponse?.id;
        }

        return [ackResponseId, parentId];
    }

    private async processCommand(
        commandType: CommandType,
        context: {
            prepareContext: any;
            organizationAndTeamData: OrganizationAndTeamData;
            thread: any;
        },
    ): Promise<string> {
        switch (commandType) {
            case CommandType.BUSINESS_LOGIC_VALIDATION:
                return await this.handleBusinessLogicValidation(context);
            case CommandType.BUSINESS_LOGIC_INVALID_CONTEXT:
                return ACKNOWLEDGMENT_MESSAGES.BUSINESS_LOGIC_INVALID_CONTEXT;
            case CommandType.CONVERSATION:
                return await this.handleConversation(context);
            default:
                return await this.handleConversation(context);
        }
    }

    private async handleBusinessLogicValidation(context: {
        prepareContext: any;
        organizationAndTeamData: OrganizationAndTeamData;
        thread: any;
    }): Promise<string> {
        const { prepareContext: pc, organizationAndTeamData } = context;
        const prNumber: number | undefined =
            pc?.pullRequest?.pullRequestNumber ?? pc?.pullRequestNumber;
        const repository = pc?.repository?.id
            ? {
                  id: String(pc.repository.id),
                  name: pc.repository.name,
                  owner: pc.repository.owner,
                  fullName: pc.repository.fullName,
              }
            : undefined;

        // The PR's directory settings and model, as its review uses them.
        const config = await this.businessLogicPublisher?.configFor(
            organizationAndTeamData,
            repository?.id,
            repository && prNumber
                ? {
                      number: prNumber,
                      repositoryName: repository.name,
                      platformType: pc?.platformType,
                  }
                : undefined,
        );
        const settings = config?.settings;
        const request = {
            door: 'command' as const,
            organizationAndTeamData,
            repository,
            byokModel: config?.byokModel,
            byokModelId: config?.byokModelId,
            pullRequest: prNumber
                ? {
                      number: prNumber,
                      title: pc?.pullRequestTitle,
                      body: pc?.pullRequestDescription,
                      headRef: pc?.pullRequest?.headRef,
                      baseRef: pc?.pullRequest?.baseRef,
                  }
                : undefined,
            platformType: pc?.platformType,
            taskInput: commandArgument(pc?.userQuestion),
            customInstructions: pc?.customInstructions,
            settings,
            diff: async () =>
                repository && prNumber
                    ? formatPullRequestDiff(
                          await this.codeManagementService.getFilesByPullRequestId(
                              {
                                  organizationAndTeamData,
                                  repository: {
                                      id: repository.id,
                                      name: repository.name,
                                  },
                                  prNumber,
                              },
                          ),
                      )
                    : '',
        };
        const result = await this.businessValidationService.validate(
            this.businessLogicPublisher
                ? this.businessLogicPublisher.withRepository(request)
                : request,
        );
        if (!this.businessLogicPublisher) {
            return replyFor(result.outcome, 'none');
        }
        // The same comment the review writes, edited in place (UC-34).
        const published = await this.businessLogicPublisher.publish({
            request,
            result,
            settings,
            trigger: 'command',
            headSha:
                repository && prNumber
                    ? await this.businessLogicPublisher.headShaOf(
                          organizationAndTeamData,
                          { id: repository.id, name: repository.name },
                          prNumber,
                          pc?.platformType,
                      )
                    : undefined,
        });
        return replyFor(
            published.outcome,
            published.comment,
            published.changed,
        );
    }

    private async handleConversation(context: {
        prepareContext: any;
        organizationAndTeamData: OrganizationAndTeamData;
        thread: any;
    }): Promise<string> {
        const { prepareContext, organizationAndTeamData, thread } = context;

        // Same prKey as review → warm-resume reuse when both run on the same PR.
        const prKey = buildPrKey(
            organizationAndTeamData.organizationId,
            prepareContext.repository?.id ?? 'unknown',
            prepareContext.pullRequest?.pullRequestNumber ?? 0,
        );

        // The checkout opens on the agent's first grep/readFile/listDir/exec,
        // not before the run (#2629): a reply answerable from the thread mints
        // no Git token and starts, resumes and fetches no sandbox. Parallel
        // first reads share the one open. Without a repository, PR and
        // platform there is nothing to clone, and the agent gets no
        // repository tools.
        let leaseId: string | undefined;
        const sandbox = openOnFirstUse(async (): Promise<SandboxInstance> => {
            const lease = await this.openConversationSandbox(
                prKey,
                prepareContext,
                organizationAndTeamData,
                (acquired) => (leaseId = acquired),
            );
            return lease?.sandbox ?? NULL_SANDBOX_INSTANCE;
        });
        const canOpen = Boolean(
            prepareContext.repository &&
            prepareContext.pullRequest &&
            prepareContext.platformType,
        );

        try {
            return await this.conversationAgentUseCase.execute({
                prompt: prepareContext.userQuestion,
                organizationAndTeamData,
                prepareContext,
                thread,
                openSandbox: canOpen ? sandbox.open : undefined,
            });
        } finally {
            // An open still in flight when the run ends is waited for, so the
            // lease it takes is released too. A failure there must not cost
            // the reply, nor the release of a lease it already took.
            await sandbox.settled().catch((error) =>
                this.logger.warn({
                    message:
                        'Conversation sandbox open failed after the run; releasing what it acquired',
                    context: ChatWithKodyFromGitUseCase.name,
                    error,
                    metadata: { prKey, organizationAndTeamData },
                }),
            );
            if (leaseId) {
                await this.leaseManager.release(leaseId);
            }
        }
    }

    /**
     * Acquire the conversation's lease. A sandbox enriches the answer with
     * repository-native tools, but it must not be a prerequisite for
     * replying: an inaccessible fork or a transient E2B/Git error still ends
     * in a useful reply, so a failure resolves to no lease and the tools
     * answer that the checkout is unavailable. The open is its own
     * observation in the conversation's trace: how long the first read
     * waited for it, and whether it created the sandbox or joined one.
     * `onLease` gets the lease the moment it is acquired, so it is released
     * even when what follows the acquire fails.
     */
    private openConversationSandbox(
        prKey: string,
        prepareContext: any,
        organizationAndTeamData: OrganizationAndTeamData,
        onLease: (leaseId: string) => void,
    ): Promise<AcquireResult | undefined> {
        return withLangfuseObservation(
            'conversationSandboxOpen',
            async () => {
                try {
                    // When this is the first acquire for this PR (no review
                    // ran yet, or the PR has no automated review) the lease
                    // manager cold-creates the sandbox from these; when review
                    // acquired first they are used to sync its checkout.
                    const cloneParams = await this.buildSandboxCloneParams(
                        prepareContext,
                        organizationAndTeamData,
                    );
                    // 5min TTL covers the rest of the run + comment posting.
                    const lease = await this.leaseManager.acquire(
                        prKey,
                        'conversation',
                        5 * 60 * 1000,
                        cloneParams,
                    );
                    onLease(lease.leaseId);
                    return lease;
                } catch (error) {
                    this.logger.warn({
                        message:
                            'Sandbox unavailable; conversation will continue without native repository tools',
                        context: ChatWithKodyFromGitUseCase.name,
                        error,
                        metadata: { prKey, organizationAndTeamData },
                    });
                    return undefined;
                }
            },
            { prKey },
            (lease) => ({
                opened: Boolean(lease && lease.sandbox.type !== 'null'),
                wasCreated: lease?.wasCreated ?? false,
            }),
        );
    }

    private async buildSandboxCloneParams(
        prepareContext: any,
        organizationAndTeamData: OrganizationAndTeamData,
    ): Promise<CreateSandboxParams | undefined> {
        const repository = prepareContext.repository;
        const pr = prepareContext.pullRequest;
        const platform: PlatformType | undefined = prepareContext.platformType;

        if (!repository || !pr || !platform) {
            this.logger.warn({
                message:
                    'Cannot build sandbox clone params — missing repository/pullRequest/platform',
                context: ChatWithKodyFromGitUseCase.name,
                metadata: {
                    hasRepository: !!repository,
                    hasPullRequest: !!pr,
                    platform,
                },
            });
            return undefined;
        }

        try {
            // Webhook payloads for `pull_request_review_comment` and
            // `issue_comment` give us { id, name, owner } but no `fullName`.
            // GitHub's getCloneParams builds the clone URL from `fullName`,
            // so we synthesize it here from owner/name when missing.
            const enrichedRepository = repository.fullName
                ? repository
                : {
                      ...repository,
                      fullName:
                          repository.owner && repository.name
                              ? `${repository.owner}/${repository.name}`
                              : repository.name,
                  };

            const cp = await this.codeManagementService.getCloneParams(
                {
                    repository: enrichedRepository,
                    organizationAndTeamData,
                },
                platform,
            );

            return {
                cloneUrl: cp.url,
                authToken: cp.auth?.token || '',
                authUsername: cp.auth?.username,
                branch: pr.headRef,
                baseBranch: pr.baseRef,
                prNumber: pr.pullRequestNumber,
                platform,
                sandboxMetadata: { stage: 'conversation' },
                organizationId: organizationAndTeamData.organizationId,
                teamId: organizationAndTeamData.teamId,
            };
        } catch (err) {
            // Auth lookup or repo metadata fetch failed — log and let the lease
            // manager fall back to NullSandbox. The agent still answers via
            // MCP-only tools (memory).
            this.logger.warn({
                message:
                    'Failed to resolve sandbox clone params; conversation will run without native tools',
                context: ChatWithKodyFromGitUseCase.name,
                metadata: {
                    organizationId: organizationAndTeamData.organizationId,
                    error: err instanceof Error ? err.message : String(err),
                },
            });
            return undefined;
        }
    }

    private getGitUser(params: WebhookParams): {
        id: number;
        username: string;
    } {
        const gitUser = {
            id: null,
            username: null,
        };

        switch (params.platformType) {
            case PlatformType.GITHUB:
                gitUser.id = params.payload?.comment?.user?.id;
                gitUser.username = params.payload?.comment?.user?.login;
                break;
            case PlatformType.GITLAB:
                gitUser.id = params.payload?.user?.id;
                gitUser.username = params.payload?.user?.username;
                break;
            case PlatformType.BITBUCKET:
                gitUser.id = params.payload?.comment?.user?.uuid;
                gitUser.username = params.payload?.comment?.user?.nickname;
                break;
            case PlatformType.AZURE_REPOS:
                gitUser.id = params.payload?.resource?.comment?.author?.id;
                gitUser.username =
                    params.payload?.resource?.comment?.author?.uniqueName;
                break;
            case PlatformType.FORGEJO:
                gitUser.id = params.payload?.comment?.user?.id;
                gitUser.username = params.payload?.comment?.user?.login;
                break;
            default:
                break;
        }

        if (!gitUser.id) {
            this.logger.warn({
                message: 'Unhandled platoformtype for manual issue creation',
                context: ChatWithKodyFromGitUseCase.name,
                metadata: { params },
            });
        }
        return gitUser;
    }

    private extractCustomInstructions(
        params: WebhookParams,
    ): string | undefined {
        const payload = params.payload;
        const candidates: unknown[] = [
            payload?.customInstructions,
            payload?.custom_instructions,
            payload?.kody?.customInstructions,
            payload?.kody?.custom_instructions,
            payload?.configuration?.customInstructions,
            payload?.configuration?.custom_instructions,
            payload?.summary?.customInstructions,
            payload?.codeReviewConfig?.summary?.customInstructions,
            payload?.codeReview?.summary?.customInstructions,
        ];

        for (const candidate of candidates) {
            const normalized = this.normalizeCustomInstructions(candidate);
            if (normalized) {
                return normalized;
            }
        }

        return undefined;
    }

    private normalizeCustomInstructions(value: unknown): string | undefined {
        if (typeof value === 'string' && value.trim().length > 0) {
            return value.trim();
        }

        if (!value || typeof value !== 'object') {
            return undefined;
        }

        const record = value as Record<string, unknown>;
        const directTextCandidates = [
            record.text,
            record.value,
            record.content,
            record.body,
            record.instructions,
        ];
        for (const candidate of directTextCandidates) {
            if (typeof candidate === 'string' && candidate.trim().length > 0) {
                return candidate.trim();
            }
        }

        return undefined;
    }
}

/** An id as platforms write it, without Bitbucket's braces. */
/** Whether the commenter opened the pull request, as each platform names its author. */
function isPullRequestAuthor(
    params: WebhookParams,
    sender: { login?: string; id?: unknown },
): boolean {
    const payload = params.payload ?? {};
    switch (params.platformType) {
        case PlatformType.GITHUB: {
            const author =
                payload.issue?.user?.login ?? payload.pull_request?.user?.login;
            return (
                typeof author === 'string' &&
                !!sender.login &&
                author.toLowerCase() === sender.login.toLowerCase()
            );
        }
        case PlatformType.GITLAB:
            return sameId(payload.merge_request?.author_id, sender.id);
        case PlatformType.BITBUCKET:
            return (
                sameId(payload.pullrequest?.author?.uuid, sender.id) ||
                sameId(payload.pullrequest?.author?.account_id, sender.id)
            );
        case PlatformType.AZURE_REPOS:
            return sameId(
                payload.resource?.pullRequest?.createdBy?.id,
                sender.id,
            );
        case PlatformType.FORGEJO:
            return sameId(
                payload.pull_request?.user?.id ?? payload.issue?.user?.id,
                sender.id,
            );
        default:
            return false;
    }
}

function sameId(a: unknown, b: unknown): boolean {
    const left = bareId(a);
    return !!left && left === bareId(b);
}

/**
 * The thread a comment was posted in, where the platform has threads: a
 * GitLab discussion, a Bitbucket parent comment, an Azure Repos thread.
 */
function replyThreadOf(params: WebhookParams): string | undefined {
    const payload = params.payload ?? {};
    switch (params.platformType) {
        case PlatformType.GITLAB:
            return bareId(payload.object_attributes?.discussion_id);
        case PlatformType.BITBUCKET:
            return bareId(payload.comment?.parent?.id);
        case PlatformType.AZURE_REPOS: {
            const links = JSON.stringify(
                payload.resource?.comment?._links ?? {},
            );
            return links.match(/\/threads\/(\d+)/)?.[1];
        }
        default:
            return undefined;
    }
}
