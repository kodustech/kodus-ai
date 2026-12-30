import { COMMIT_ID_PATTERN } from '@libs/common/utils/commit-id';
import type { HostAccount } from '@libs/platform/domain/platformIntegrations/interfaces/code-management.interface';

/**
 * The account a "Request review" / "Re-request review" click names, when it
 * can be Kody: a `pull_request` event with action `review_requested`. A
 * request made to a team names no account. On a delivery of the GitHub App
 * (it carries `installation`) Kody is the App's bot, so a person named there
 * is somebody else, and is told so here, before any job or lookup.
 *
 * GitHub's pull request page shows the button next to user accounts only,
 * none next to an App's bot: the click reaches Kody where Kody reviews as a
 * user (a personal access token).
 */
export function requestedReviewerOf(
    event: string,
    payload: any,
): HostAccount | null {
    if (event !== 'pull_request' || payload?.action !== 'review_requested') {
        return null;
    }
    const reviewer = payload?.requested_reviewer;
    if (!reviewer?.login || !reviewer?.node_id) return null;
    if (payload?.installation && reviewer.type !== 'Bot') return null;
    return reviewer;
}

/** A review on an earlier revision cannot authorize a run of the current one. */
export function isCurrentApproval(payload: any): boolean {
    const head = payload?.pull_request?.head?.sha;
    return payload?.action === 'submitted' &&
        payload.review?.state === 'approved' &&
        typeof head === 'string' && COMMIT_ID_PATTERN.test(head) &&
        payload.review.commit_id === head;
}
