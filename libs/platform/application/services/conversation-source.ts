import { PlatformType } from '@libs/core/domain/enums/platform-type.enum';
import {
    conversationSourceUrlSchema,
    type IKodyRuleConversationSource,
    kodyRuleConversationSourceSchema,
} from '@libs/kodyRules/domain/interfaces/kody-rule-conversation-source';

import { bareId, type CommentWebhook } from './commenter-access';

/** What the chat already resolved about the comment's repository and PR. */
export interface KnownConversation {
    repository: {
        id?: string | number;
        name?: string;
        owner?: string;
        fullName?: string;
    };
    pullRequestNumber?: number;
}

interface HostFacts {
    commentId?: unknown;
    commentUrl?: unknown;
    pullRequestUrl?: unknown;
    requester: { login?: unknown; name?: unknown; id?: unknown };
}

/**
 * The comment that asked Kody for something, as each code host sends it: its
 * link, the PR's link and who wrote it. Undefined when the payload does not
 * name the comment or its author; a link the host left out is just absent.
 */
export function conversationSourceOf(
    params: CommentWebhook,
    known: KnownConversation,
): IKodyRuleConversationSource | undefined {
    const facts = hostFactsOf(params);
    if (!facts) return undefined;

    const parsed = kodyRuleConversationSourceSchema.safeParse({
        platformType: params.platformType,
        repository: {
            id: textOf(known.repository?.id),
            name: repositoryNameOf(known.repository),
        },
        pullRequest: definedOnly({
            number: Number(known.pullRequestNumber),
            url: webUrlOf(facts.pullRequestUrl),
        }),
        comment: definedOnly({
            id: textOf(facts.commentId),
            url: webUrlOf(facts.commentUrl),
        }),
        requestedBy: definedOnly({
            login: textOf(facts.requester.login),
            name: textOf(facts.requester.name),
            id: textOf(bareId(facts.requester.id)),
        }),
    });

    return parsed.success ? parsed.data : undefined;
}

function definedOnly<T extends Record<string, unknown>>(value: T): T {
    return Object.fromEntries(
        Object.entries(value).filter(([, v]) => v !== undefined),
    ) as T;
}

function hostFactsOf(params: CommentWebhook): HostFacts | undefined {
    const payload = params?.payload;
    if (!payload) return undefined;

    switch (params.platformType) {
        case PlatformType.GITHUB:
            return {
                commentId: payload.comment?.id,
                commentUrl: payload.comment?.html_url,
                pullRequestUrl:
                    payload.pull_request?.html_url ??
                    payload.issue?.pull_request?.html_url,
                requester: {
                    login: payload.comment?.user?.login,
                    id: payload.comment?.user?.id,
                },
            };
        case PlatformType.GITLAB:
            return {
                commentId: payload.object_attributes?.id,
                commentUrl: payload.object_attributes?.url,
                pullRequestUrl: payload.merge_request?.url,
                requester: {
                    login: payload.user?.username,
                    name: payload.user?.name,
                    id: payload.user?.id,
                },
            };
        case PlatformType.BITBUCKET:
            return payload.isDataCenterEvent
                ? bitbucketDataCenterFacts(payload)
                : {
                      commentId: payload.comment?.id,
                      commentUrl: payload.comment?.links?.html?.href,
                      pullRequestUrl: payload.pullrequest?.links?.html?.href,
                      requester: {
                          login:
                              payload.comment?.user?.nickname ??
                              payload.actor?.nickname,
                          name:
                              payload.comment?.user?.display_name ??
                              payload.actor?.display_name,
                          id:
                              payload.comment?.user?.uuid ??
                              payload.actor?.uuid,
                      },
                  };
        case PlatformType.AZURE_REPOS:
            return azureFacts(payload);
        case PlatformType.FORGEJO: {
            const user = payload.comment?.user ?? payload.sender;
            return {
                commentId: payload.comment?.id,
                commentUrl: payload.comment?.html_url,
                pullRequestUrl:
                    payload.pull_request?.html_url ??
                    payload.issue?.pull_request?.html_url ??
                    payload.issue?.html_url,
                requester: {
                    login: user?.login,
                    name: user?.full_name,
                    id: user?.id,
                },
            };
        }
        default:
            return undefined;
    }
}

/** Data Center sends no comment link: the PR page opens one by its id. */
function bitbucketDataCenterFacts(payload: any): HostFacts {
    const pullRequestUrl = webUrlOf(
        payload.pullrequest?.links?.self?.[0]?.href,
    );
    const commentId = payload.comment?.id;
    const author = payload.comment?.author ?? payload.actor;
    return {
        commentId,
        pullRequestUrl,
        commentUrl:
            pullRequestUrl && commentId != null
                ? `${pullRequestUrl}/overview?commentId=${encodeURIComponent(String(commentId))}`
                : undefined,
        requester: {
            login: author?.name ?? author?.slug,
            name: author?.displayName,
            id: author?.id,
        },
    };
}

/**
 * Azure sends API links only: the PR page is the repository's web URL plus the
 * PR id, and a thread opens on it by `discussionId`.
 */
function azureFacts(payload: any): HostFacts {
    const resource = payload.resource;
    const repositoryUrl = withoutUserinfo(
        resource?.pullRequest?.repository?.remoteUrl,
    );
    const pullRequestId = resource?.pullRequest?.pullRequestId;
    const pullRequestUrl =
        repositoryUrl && pullRequestId != null
            ? `${repositoryUrl.replace(/\/+$/, '')}/pullrequest/${encodeURIComponent(String(pullRequestId))}`
            : undefined;
    const threadId = String(
        resource?.comment?._links?.threads?.href ?? '',
    ).match(/\/threads\/(\d+)/)?.[1];
    const author = resource?.comment?.author;
    return {
        commentId: resource?.comment?.id,
        pullRequestUrl,
        commentUrl:
            pullRequestUrl && threadId
                ? `${pullRequestUrl}?discussionId=${threadId}`
                : undefined,
        requester: {
            login: author?.uniqueName,
            name: author?.displayName,
            id: author?.id,
        },
    };
}

function withoutUserinfo(value: unknown): string | undefined {
    const url = webUrlOf(value);
    if (!url) return undefined;
    const parsed = new URL(url);
    parsed.username = '';
    parsed.password = '';
    return parsed.toString();
}

function webUrlOf(value: unknown): string | undefined {
    return conversationSourceUrlSchema.safeParse(value).success
        ? (value as string)
        : undefined;
}

function textOf(value: unknown): string | undefined {
    if (value === undefined || value === null) return undefined;
    const text = String(value).trim();
    return text ? text : undefined;
}

function repositoryNameOf(
    repository: KnownConversation['repository'] | undefined,
): string | undefined {
    const fullName = textOf(repository?.fullName);
    if (fullName) return fullName;
    const name = textOf(repository?.name);
    const owner = textOf(repository?.owner);
    if (name && owner && !name.includes('/')) return `${owner}/${name}`;
    return name;
}
