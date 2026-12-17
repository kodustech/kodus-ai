import { isKodyAuthoredBody } from '@libs/common/utils/kody-identifiers';
import type { ReviewThreadPerson } from '@libs/platform/domain/platformIntegrations/types/codeManagement/pullRequests.type';

import { isKodyPromptReply } from './bitbucket-suggestion-comment';

type ThreadId = string | number | null | undefined;

/** A review thread reduced to what "was it answered, and by whom" needs. */
export interface ReviewThreadReplies {
    /** Every id the thread's root is stored under, e.g. note id and discussion id on GitLab. */
    rootIds: ThreadId[];
    /** The comments after the root, in any order. */
    replies: Array<{
        body?: string | null;
        author?: ReviewThreadPerson | null;
    }>;
}

/**
 * The threads with at least one reply, by every id their root is stored
 * under, each with who replied (#2952). Kody's Bitbucket prompt reply is part
 * of the finding, not an answer, so it does not count. Kody's own answers do
 * count as a reply, as they always have, but name nobody: a thread Kody
 * answered is not one a person settled.
 */
export function answeredReviewThreads(
    threads: ReviewThreadReplies[],
): Map<string, ReviewThreadPerson[]> {
    const answered = new Map<string, ReviewThreadPerson[]>();
    for (const thread of threads) {
        const replies = thread.replies.filter(
            (reply) => !isKodyPromptReply(reply?.body),
        );
        if (!replies.length) continue;
        const authors = replies
            .filter(
                (reply) =>
                    !!reply?.author &&
                    !isKodyAuthoredBody(reply.body ?? undefined),
            )
            .map((reply) => reply.author as ReviewThreadPerson);
        for (const id of thread.rootIds) {
            if (id !== undefined && id !== null && id !== '') {
                answered.set(String(id), authors);
            }
        }
    }
    return answered;
}
