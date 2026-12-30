import type { PlatformType } from '@libs/core/domain/enums/platform-type.enum';
import {
    normalizeImplementationStatus,
    resolvesSuggestionThread,
} from '@libs/platformData/domain/pullRequests/implementation-status';
import type { DismissalJudge } from '../dismissal/finding-dismissal';
import {
    hasOpenFinding,
    unlistedResolutions,
    type HostReviewComment,
} from './own-change-request';

export const REVIEW_FINDINGS_UNVERIFIED =
    'Review findings could not be verified.';

export const REVIEW_FINDINGS_UNRESOLVED = 'Review findings remain unresolved.';

export const REVIEW_FINDINGS_RESOLVED_BY_UNLISTED =
    "A review finding was resolved by someone who can't dismiss Kody's findings.";

export interface DeliveredFindingsDismissal {
    /** The repository's list of who may dismiss a finding; absent: anyone. */
    dismissal?: DismissalJudge;
    /** The comment ids resolved by someone whose resolution did not count. */
    onUnlistedResolutions?: (commentIds: string[]) => void;
}

type StoredFinding = {
    comment?: { id?: string | number | null } | null;
    implementationStatus?: unknown;
};

export function normalizeReviewFindingId(id: unknown): string | undefined {
    if (typeof id === 'string') return id.trim() || undefined;
    if (typeof id === 'number' && Number.isFinite(id)) return String(id);
    return undefined;
}

/**
 * Why Kody's delivered findings, from every review of the PR, hold approval.
 * A finding is closed once its thread is resolved on the host, or once the
 * implementation check found it implemented: Kody cannot resolve its own
 * threads on every host. A finding the host does not list stays open. With a
 * list of who may dismiss findings, a thread resolved by anyone else stays
 * open too (#2952).
 */
export async function deliveredReviewFindingsHoldReason(
    suggestions: readonly StoredFinding[],
    recorded: {
        lineFindings: number;
        lineCommentIds?: readonly (string | null)[];
    },
    platformType: PlatformType,
    loadComments: () => Promise<HostReviewComment[] | null | undefined>,
    options: DeliveredFindingsDismissal = {},
): Promise<string | undefined> {
    const { lineFindings, lineCommentIds } = recorded;
    if (
        !Number.isInteger(lineFindings) ||
        lineFindings < 0 ||
        !Array.isArray(suggestions)
    ) {
        return REVIEW_FINDINGS_UNVERIFIED;
    }
    const distinctCommentIds = new Set<string>();
    const unimplementedCommentIds = new Set<string>();
    for (const suggestion of suggestions) {
        const id = normalizeReviewFindingId(suggestion?.comment?.id);
        if (!id) return REVIEW_FINDINGS_UNVERIFIED;
        distinctCommentIds.add(id);
        if (
            !resolvesSuggestionThread(
                normalizeImplementationStatus(suggestion.implementationStatus),
            )
        ) {
            unimplementedCommentIds.add(id);
        }
    }
    if (lineCommentIds !== undefined) {
        if (
            !Array.isArray(lineCommentIds) ||
            lineCommentIds.length !== lineFindings
        ) {
            return REVIEW_FINDINGS_UNVERIFIED;
        }
        const verifiedRecordedIds = new Set<string>();
        for (const rawId of lineCommentIds) {
            const id = normalizeReviewFindingId(rawId);
            if (!id) {
                return 'Some review findings have no verifiable publication. Run a complete PR review before automatic approval.';
            }
            if (!distinctCommentIds.has(id) || verifiedRecordedIds.has(id)) {
                return REVIEW_FINDINGS_UNVERIFIED;
            }
            verifiedRecordedIds.add(id);
        }
    } else if (distinctCommentIds.size < lineFindings) {
        // Older summaries record the total without the comment identities.
        return REVIEW_FINDINGS_UNVERIFIED;
    }
    if (!unimplementedCommentIds.size) return undefined;
    const comments = await loadComments();
    if (!Array.isArray(comments)) return REVIEW_FINDINGS_UNVERIFIED;
    const open = [...unimplementedCommentIds];
    if (hasOpenFinding(open, comments, platformType)) {
        return REVIEW_FINDINGS_UNRESOLVED;
    }
    if (!options.dismissal) return undefined;
    const unlisted = await unlistedResolutions(
        open,
        comments,
        platformType,
        options.dismissal,
    );
    if (!unlisted.size) return undefined;
    options.onUnlistedResolutions?.([...unlisted]);
    return REVIEW_FINDINGS_RESOLVED_BY_UNLISTED;
}
