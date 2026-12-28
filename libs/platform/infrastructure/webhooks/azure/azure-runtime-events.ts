import { COMMIT_ID_PATTERN, isZeroCommitId } from '@libs/common/utils/commit-id';

import type { RuntimePullRequestEvent } from '../runtime-webhook-events';

/**
 * Azure Repos webhooks translated for the Kody Runtime. Payload shapes:
 * https://learn.microsoft.com/en-us/azure/devops/service-hooks/events?view=azure-devops
 */

/**
 * `git.pullrequest.updated` names no change (only a localized message
 * text), so the change is read against the PR as Kodus stored it before this
 * webhook: a closed one active again is reopened, a stored draft now
 * published is ready_for_review, a head the stored PR never had is
 * synchronize. Anything else (votes, reviewers, title) is no Runtime event.
 */
export function azureRuntimePullRequestEvent(
    event: string,
    resource: any,
    stored: { status?: string; merged?: boolean; isDraft?: boolean; commits?: Array<{ sha?: string }> } | null,
): RuntimePullRequestEvent | null {
    if (!resource?.pullRequestId) return null;
    if (event === 'git.pullrequest.created') return 'opened';
    if (event !== 'git.pullrequest.updated') return null;
    const status = resource.status;
    if (status === 'completed' || status === 'abandoned') return 'closed';
    if (status !== 'active') return null;
    if (stored && (stored.merged === true || stored.status === 'closed' || stored.status === 'merged')) return 'reopened';
    if (stored?.isDraft === true && resource.isDraft === false) return 'ready_for_review';
    const head = resource.lastMergeSourceCommit?.commitId;
    if (typeof head !== 'string' || !COMMIT_ID_PATTERN.test(head)) return null;
    const seen = (stored?.commits ?? []).some((c) => c?.sha === head);
    return seen ? null : 'synchronize';
}

/**
 * A comment that may ask for a Run: a person's text comment, not edited
 * (Azure sends the same event for an edit; `lastContentUpdatedDate` then
 * differs from `publishedDate`), not a system comment.
 */
export function isAzureRuntimeCommandComment(payload: any): boolean {
    const comment = payload?.resource?.comment;
    if (!comment || comment.isDeleted === true) return false;
    if (comment.commentType && comment.commentType !== 'text') return false;
    const edited =
        !!comment.lastContentUpdatedDate &&
        !!comment.publishedDate &&
        comment.lastContentUpdatedDate !== comment.publishedDate;
    return !edited;
}

/**
 * Azure comment ids count from 1 inside each thread, so the id alone repeats
 * across a PR. The Runtime uses the comment id only to name one request
 * (the Run's deterministic id), so it gets the thread id followed by the
 * comment id padded to 6 digits: `threads/12` comment `1` is `12000001`.
 * Unique per PR, a positive integer as runtime-webhook-events.ts requires.
 */
export function azureRuntimeCommentId(payload: any): string | undefined {
    const comment = payload?.resource?.comment;
    const commentId = Number(comment?.id);
    const threadId = String(comment?._links?.threads?.href ?? '').match(/\/threads\/(\d+)(?:[/?#]|$)/)?.[1];
    if (!threadId || !Number.isSafeInteger(commentId) || commentId < 1 || commentId > 999_999) return undefined;
    const id = `${BigInt(threadId)}${String(commentId).padStart(6, '0')}`;
    return /^[1-9]\d{0,19}$/.test(id) ? id : undefined;
}

/**
 * A `git.push` that moved the repository's default branch to a commit (not a
 * deletion). Only a first filter: the Runtime reads the default branch and
 * its head back from the Git API.
 */
export function azureDefaultBranchPushOf(
    payload: any,
): { repositoryId: string; repositoryName: string; branch: string; headSha: string } | null {
    const resource = payload?.resource;
    const repository = resource?.repository;
    const defaultRef = repository?.defaultBranch;
    if (!repository?.id || !repository?.name || typeof defaultRef !== 'string' || !defaultRef.startsWith('refs/heads/')) return null;
    const update = (Array.isArray(resource?.refUpdates) ? resource.refUpdates : []).find((u: any) => u?.name === defaultRef);
    const headSha = typeof update?.newObjectId === 'string' ? update.newObjectId.toLowerCase() : '';
    if (!COMMIT_ID_PATTERN.test(headSha) || isZeroCommitId(headSha)) return null;
    return {
        repositoryId: String(repository.id),
        repositoryName: repository.name,
        branch: defaultRef.slice('refs/heads/'.length),
        headSha,
    };
}
