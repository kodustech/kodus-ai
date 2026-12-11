import type { PlatformType } from '@libs/core/domain/enums/platform-type.enum';
import {
    normalizeImplementationStatus,
    resolvesSuggestionThread,
} from '@libs/platformData/domain/pullRequests/implementation-status';
import { hasOpenFinding, type HostReviewComment } from './own-change-request';

export const REVIEW_FINDINGS_UNVERIFIED =
    'Review findings could not be verified.';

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
 * threads on every host. A finding the host does not list stays open.
 */
export async function deliveredReviewFindingsHoldReason(
    suggestions: readonly StoredFinding[],
    recorded: {
        lineFindings: number;
        lineCommentIds?: readonly (string | null)[];
    },
    platformType: PlatformType,
    loadComments: () => Promise<HostReviewComment[] | null | undefined>,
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
    if (hasOpenFinding([...unimplementedCommentIds], comments, platformType)) {
        return 'Review findings remain unresolved.';
    }
    return undefined;
}
