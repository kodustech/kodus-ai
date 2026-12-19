import { SeverityLevel } from '@libs/common/utils/enums/severityLevel.enum';
import { PlatformType } from '@libs/core/domain/enums/platform-type.enum';
import {
    normalizeImplementationStatus,
    resolvesSuggestionThread,
} from '@libs/platformData/domain/pullRequests/implementation-status';
import type {
    DismissalJudge,
    ThreadPerson,
} from '../dismissal/finding-dismissal';

/** A review comment or thread as the code host returns it. */
export interface HostReviewComment {
    id?: number | string | null;
    fullDatabaseId?: number | string | null;
    threadId?: number | string | null;
    isResolved?: boolean | null;
    /** Who resolved the thread, on hosts that say (#2952). */
    resolvedBy?: ThreadPerson | null;
    /** Who replied in the thread, on hosts that do not say who resolved it. */
    replyAuthors?: ThreadPerson[] | null;
}

/** The id a posted finding's comment has among the host's review comments. */
export function hostCommentKey(
    comment: HostReviewComment,
    platformType: PlatformType,
): string | undefined {
    const id =
        platformType === PlatformType.GITHUB
            ? (comment.fullDatabaseId ?? comment.id)
            : platformType === PlatformType.AZURE_REPOS
              ? comment.threadId
              : comment.id;
    return id === undefined || id === null || id === ''
        ? undefined
        : String(id);
}

/** Kody requests changes over critical findings and nothing else. */
export const isCriticalFinding = (finding: { severity?: string }) =>
    finding.severity?.toLowerCase() === SeverityLevel.CRITICAL;

/**
 * Whether a finding's thread is resolved on the host, and its resolution
 * counts, by the finding's comment id. The first comment per key decides.
 */
function resolvedThreads(
    comments: HostReviewComment[],
    platformType: PlatformType,
    uncounted?: ReadonlySet<string>,
): (commentId: string) => boolean {
    const resolvedByKey = new Map<string, boolean>();
    for (const comment of comments) {
        const key = hostCommentKey(comment, platformType);
        if (key && !resolvedByKey.has(key)) {
            resolvedByKey.set(
                key,
                comment.isResolved === true && !uncounted?.has(key),
            );
        }
    }
    return (commentId) => resolvedByKey.get(String(commentId)) === true;
}

/**
 * Whether one of the findings behind Kody's change request is still open on
 * the host. It fails closed: with no finding on record there is nothing to
 * check the request against, and a comment the host does not list counts as
 * open, so a short page of comments never reads as "everything is resolved".
 */
export function hasOpenFinding(
    commentIds: string[],
    comments: HostReviewComment[],
    platformType: PlatformType,
    uncounted?: ReadonlySet<string>,
): boolean {
    if (!commentIds.length) return true;
    const resolved = resolvedThreads(comments, platformType, uncounted);
    return commentIds.some((id) => !resolved(id));
}

const named = (person: ThreadPerson | null | undefined) =>
    !!person &&
    ((person.id !== undefined && person.id !== null && person.id !== '') ||
        !!person.handle);

/**
 * The resolved threads whose resolution does not count (#2952): resolved by
 * someone off the team's list, or by someone the host did not name. A host
 * that never names who resolved a thread (Azure DevOps) lists who replied in
 * it instead: there the resolution counts once someone on the list replied.
 * `commentIds` narrows the check to the findings asked about; without it,
 * every resolved thread is judged. Keys are `hostCommentKey`s.
 */
export async function unlistedResolutions(
    commentIds: readonly string[] | undefined,
    comments: HostReviewComment[],
    platformType: PlatformType,
    judge: DismissalJudge,
): Promise<Set<string>> {
    const asked = commentIds ? new Set(commentIds.map(String)) : undefined;
    const firstByKey = new Map<string, HostReviewComment>();
    for (const comment of comments) {
        const key = hostCommentKey(comment, platformType);
        if (key && !firstByKey.has(key)) firstByKey.set(key, comment);
    }

    const allowed = async (person: ThreadPerson | null | undefined) =>
        named(person) && (await judge.standing(person!)) === 'allowed';

    const unlisted = new Set<string>();
    for (const [key, comment] of firstByKey) {
        if (comment.isResolved !== true || (asked && !asked.has(key))) continue;
        let counts = false;
        if (named(comment.resolvedBy)) {
            counts = await allowed(comment.resolvedBy);
        } else if (Array.isArray(comment.replyAuthors)) {
            for (const author of comment.replyAuthors) {
                if (await allowed(author)) {
                    counts = true;
                    break;
                }
            }
        }
        if (!counts) unlisted.add(key);
    }
    return unlisted;
}

/** A finding behind the request, as the PR stores its suggestion. */
export interface StoredFinding {
    suggestionId: string;
    commentId?: string | null;
    implementationStatus?: unknown;
}

/**
 * Whether one of the findings behind Kody's change request is still open. A
 * finding is closed once the implementation check found it implemented, or
 * once its thread is resolved on the host; so one whose comment id never came
 * back can still close. A suggestion the PR never stored, or no longer does,
 * is judged by the thread it was posted as, and is open without one.
 * A finding recorded by its comment alone, before its suggestion was or on a
 * request merged into this one, is judged by its thread.
 */
export function hasOpenChangeRequestFinding(
    changeRequest: {
        commentIds?: string[];
        suggestionIds?: string[];
        findingComments?: { suggestionId: string; commentId: string }[];
    },
    stored: StoredFinding[],
    comments: HostReviewComment[],
    platformType: PlatformType,
    uncounted?: ReadonlySet<string>,
): boolean {
    const suggestionIds = changeRequest.suggestionIds ?? [];
    if (!suggestionIds.length) {
        return hasOpenFinding(
            changeRequest.commentIds ?? [],
            comments,
            platformType,
            uncounted,
        );
    }

    const byId = new Map(
        stored.map((finding) => [finding.suggestionId, finding]),
    );
    const postedAs = new Map(
        (changeRequest.findingComments ?? [])
            .filter((pair) => pair.commentId)
            .map((pair) => [pair.suggestionId, String(pair.commentId)]),
    );
    const commentOf = (id: string) => {
        const commentId = byId.get(id)?.commentId;
        return commentId ? String(commentId) : postedAs.get(id);
    };
    const covered = new Set(
        suggestionIds.map(commentOf).filter((id): id is string => !!id),
    );
    const commentOnly = (changeRequest.commentIds ?? []).filter(
        (id) => String(id ?? '') !== '' && !covered.has(String(id)),
    );
    const resolved = resolvedThreads(comments, platformType, uncounted);
    if (commentOnly.some((id) => !resolved(id))) {
        return true;
    }
    return suggestionIds.some((id) => {
        const finding = byId.get(id);
        if (
            finding &&
            resolvesSuggestionThread(
                normalizeImplementationStatus(finding.implementationStatus),
            )
        ) {
            return false;
        }
        const commentId = commentOf(id);
        return !commentId || !resolved(commentId);
    });
}
