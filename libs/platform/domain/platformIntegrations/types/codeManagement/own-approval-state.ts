/**
 * Where Kody's own approval stands on a PR, as the host's history tells it
 * (#3101). The approval check gives it back only when the host removed it on
 * its own because the branch moved: never when a person, or Kody itself, took
 * it away.
 *
 * - `approved`: Kody's approval is on the PR.
 * - `removed-on-push`: the host removed it when the source branch, or the
 *   branch under it, changed.
 * - `removed`: someone removed it, or the history does not say who.
 * - `none`: Kody's last word on the PR is not an approval.
 *
 * Each reader below takes what the host's API returned, as read in live runs
 * on each host (2026-12-17), and decides without a call of its own.
 */
export type OwnApprovalState =
    'approved' | 'removed-on-push' | 'removed' | 'none';

const byTime =
    <T>(time: (item: T) => string | undefined) =>
    (a: T, b: T) =>
        new Date(time(a) ?? 0).getTime() - new Date(time(b) ?? 0).getTime();

/**
 * GitHub (a branch rule that dismisses stale approvals). A push that changes
 * the diff names the commit that dismissed the review; a base branch that
 * moves under the PR (a stacked PR's lower branch rewritten, or main) leaves
 * GitHub's own message. A person, or Kody, dismisses with a message of their
 * own and no commit.
 */
export const GITHUB_MERGE_BASE_DISMISSAL =
    'The merge-base changed after approval.';

type GithubOwnReview = {
    id: number;
    state?: string;
    submitted_at?: string | null;
    commit_id?: string | null;
};
type GithubTimelineEvent = {
    event?: string;
    dismissed_review?: {
        state?: string;
        review_id?: number;
        dismissal_message?: string | null;
        dismissal_commit_id?: string | null;
    };
};

/** Kody's last word on the PR: a comment review does not undo an approval. */
const lastGithubVerdict = (reviews: ReadonlyArray<GithubOwnReview>) =>
    [...reviews]
        .filter((review) =>
            ['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'].includes(
                review.state ?? '',
            ),
        )
        .sort(byTime((review) => review.submitted_at ?? undefined))
        .at(-1);

export async function githubOwnApprovalState(input: {
    ownReviews: ReadonlyArray<GithubOwnReview>;
    /** Loaded only when the last review is a dismissed one. */
    loadDismissals: () => Promise<ReadonlyArray<GithubTimelineEvent>>;
}): Promise<OwnApprovalState> {
    const last = lastGithubVerdict(input.ownReviews);
    if (!last) return 'none';
    if (last.state === 'APPROVED') return 'approved';
    if (last.state !== 'DISMISSED') return 'none';
    const dismissal = (await input.loadDismissals())
        .filter(
            (event) =>
                event.event === 'review_dismissed' &&
                event.dismissed_review?.review_id === last.id,
        )
        .at(-1)?.dismissed_review;
    if (!dismissal) return 'removed';
    if (dismissal.state !== 'approved') return 'none';
    return dismissal.dismissal_commit_id ||
        dismissal.dismissal_message === GITHUB_MERGE_BASE_DISMISSAL
        ? 'removed-on-push'
        : 'removed';
}

/** GitHub removals of one head's approval after which Kody leaves it off. */
const MAX_GITHUB_MERGE_BASE_REMOVALS = 3;

/** What an approval call answers when it left the approval off for that. */
export const APPROVAL_KEEPS_BEING_REMOVED = 'approval-keeps-being-removed';

/**
 * Whether GitHub took Kody's approval of the live head away with its
 * merge-base message so often that another approval would not last. GitHub can
 * do it with nothing pushed: while its record of the PR is stale, it dismisses
 * each new approval minutes after it is given. A new head starts over.
 */
export async function githubApprovalKeepsBeingRemoved(input: {
    ownReviews: ReadonlyArray<GithubOwnReview>;
    /** The timeline, read page by page until `enough` says so. */
    loadDismissals: (
        enough?: (events: ReadonlyArray<GithubTimelineEvent>) => boolean,
    ) => Promise<ReadonlyArray<GithubTimelineEvent>>;
    loadHeadSha: () => Promise<string | undefined>;
}): Promise<boolean> {
    if (lastGithubVerdict(input.ownReviews)?.state !== 'DISMISSED')
        return false;
    const dismissed = input.ownReviews.filter(
        (review) => review.state === 'DISMISSED',
    );
    if (dismissed.length < MAX_GITHUB_MERGE_BASE_REMOVALS) return false;
    const headSha = await input.loadHeadSha();
    const atHead = new Set(
        dismissed
            .filter((review) => !!headSha && review.commit_id === headSha)
            .map((review) => review.id),
    );
    if (atHead.size < MAX_GITHUB_MERGE_BASE_REMOVALS) return false;
    const enough = (events: ReadonlyArray<GithubTimelineEvent>) =>
        events.filter(
            ({ event, dismissed_review: removed }) =>
                event === 'review_dismissed' &&
                removed?.state === 'approved' &&
                removed.dismissal_message === GITHUB_MERGE_BASE_DISMISSAL &&
                atHead.has(removed.review_id as number),
        ).length >= MAX_GITHUB_MERGE_BASE_REMOVALS;
    return enough(await input.loadDismissals(enough));
}

/**
 * GitLab Premium resets approvals on a push that changes the diff, and writes
 * a system note naming every approver it reset. Kody approving and
 * unapproving write notes of their own.
 */
export function gitlabOwnApprovalState(input: {
    approvedByKody: boolean;
    kody: { id: number; username: string };
    notes: ReadonlyArray<{
        id?: number;
        system?: boolean;
        body?: string;
        author?: { id?: number };
        created_at?: string;
    }>;
}): OwnApprovalState {
    if (input.approvedByKody) return 'approved';
    const mention = new RegExp(
        `(^|[\\s,])@${input.kody.username.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?=$|[\\s,])`,
    );
    const events = [...input.notes]
        .filter((note) => note.system)
        .sort(
            (a, b) =>
                byTime<typeof a>((note) => note.created_at)(a, b) ||
                (a.id ?? 0) - (b.id ?? 0),
        )
        .map((note) => {
            const body = note.body?.trim() ?? '';
            const byKody = note.author?.id === input.kody.id;
            if (byKody && body === 'approved this merge request')
                return 'approve' as const;
            if (byKody && body === 'unapproved this merge request')
                return 'unapprove' as const;
            if (
                body.startsWith('reset approvals from ') &&
                body.endsWith(' by pushing to the branch') &&
                mention.test(body)
            )
                return 'reset' as const;
            return undefined;
        })
        .filter((event) => event !== undefined);
    const last = events.at(-1);
    if (!last) return 'none';
    if (last === 'reset') return 'removed-on-push';
    return 'removed';
}

/** Azure DevOps thread types: a vote, and the votes a policy reset. */
type AzureThread = {
    publishedDate?: string;
    identities?: Record<string, { id?: string } | undefined> | null;
    properties?: Record<string, { $value?: unknown } | undefined> | null;
};

/**
 * Azure DevOps ("Reset votes when new changes are pushed") writes a system
 * thread when it resets votes; a vote Kody changes is a thread of Kody's own.
 */
export function azureOwnApprovalState(input: {
    /** Kody's vote now: 10 or 5 approve, 0 none, -5 waits, -10 rejects. */
    currentVote: number | undefined;
    kodyId: string;
    threads: ReadonlyArray<AzureThread>;
}): OwnApprovalState {
    // Not a reviewer any more: a person took Kody off the PR.
    if (input.currentVote === undefined) return 'none';
    if (input.currentVote > 0) return 'approved';
    const value = (thread: AzureThread, key: string) =>
        thread.properties?.[key]?.$value;
    const identity = (thread: AzureThread, ref: unknown) =>
        ref === undefined ? undefined : thread.identities?.[String(ref)]?.id;
    const events = [...input.threads]
        .sort(byTime((thread) => thread.publishedDate))
        .map((thread) => {
            const type = value(thread, 'CodeReviewThreadType');
            if (type === 'VoteUpdate') {
                if (
                    identity(
                        thread,
                        value(thread, 'CodeReviewVotedByIdentity'),
                    ) !== input.kodyId
                )
                    return undefined;
                return {
                    kind: 'vote' as const,
                    vote: Number(value(thread, 'CodeReviewVoteResult')),
                };
            }
            if (type === 'ResetAllVotes') return { kind: 'reset' as const };
            if (type === 'ResetMultipleVotes') {
                // The thread lists up to a few of the voters it reset.
                let examples: unknown;
                try {
                    examples = JSON.parse(
                        String(
                            value(
                                thread,
                                'CodeReviewResetMultipleVotesExampleVoterIdentities',
                            ) ?? '[]',
                        ),
                    );
                } catch {
                    examples = [];
                }
                const listed = Array.isArray(examples) ? examples : [];
                // A reset of more voters than it lists may or may not have
                // taken Kody's: only a listed Kody counts.
                const includesKody = listed.some(
                    (ref) => identity(thread, ref) === input.kodyId,
                );
                return includesKody ? { kind: 'reset' as const } : undefined;
            }
            return undefined;
        })
        .filter((event) => event !== undefined);
    const lastIndex = events.length - 1;
    const last = events[lastIndex];
    if (!last) return 'none';
    if (last.kind === 'vote') return last.vote < 0 ? 'none' : 'removed';
    const voteBefore = events
        .slice(0, lastIndex)
        .filter((event) => event.kind === 'vote')
        .at(-1);
    return voteBefore?.kind === 'vote' && voteBefore.vote > 0
        ? 'removed-on-push'
        : 'none';
}

/**
 * Bitbucket Cloud ("Reset approvals when the source branch is modified"): a
 * reset leaves the approval in the PR's activity while the participant is no
 * longer approved; withdrawing an approval deletes it from the activity. Only
 * Kody's newest approval counts, and only a push after it (an update to
 * another source commit) explains why it is gone.
 */
export function bitbucketCloudOwnApprovalState(input: {
    kodyUuid: string;
    participants: ReadonlyArray<{
        user?: { uuid?: string };
        approved?: boolean;
        state?: string | null;
    }>;
    activities: ReadonlyArray<{
        approval?: { date?: string; user?: { uuid?: string } };
        update?: { date?: string; source?: { commit?: { hash?: string } } };
    }>;
    /** The head Kody last approved by our records. */
    lastApprovedHeadSha?: string;
}): OwnApprovalState {
    const me = input.participants.find(
        (participant) => participant.user?.uuid === input.kodyUuid,
    );
    if (me?.approved) return 'approved';
    if (me?.state === 'changes_requested') return 'none';
    const time = (date?: string) => {
        const at = Date.parse(date ?? '');
        return Number.isNaN(at) ? undefined : at;
    };
    const approvals = input.activities.filter(
        (activity) => activity.approval?.user?.uuid === input.kodyUuid,
    );
    if (!approvals.length) return 'none';
    const approvedAt = approvals.map((activity) =>
        time(activity.approval?.date),
    );
    // An approval with no date cannot be ordered against the pushes.
    if (approvedAt.some((at) => at === undefined)) return 'removed';
    const newest = Math.max(...(approvedAt as number[]));
    const updates = input.activities
        .filter((activity) => activity.update)
        .map((activity) => ({
            at: time(activity.update?.date),
            hash: activity.update?.source?.commit?.hash,
        }));
    // Withdrawing deletes the approval from the activity, so the approval
    // a push reset still explains it. If our records say Kody approved again
    // at a later head and the activity has no Kody approval since that head
    // arrived, Kody's account withdrew that approval.
    const prefix = (a?: string, b?: string) =>
        !!a && !!b && a.length >= 7 && b.length >= 7
            ? a.startsWith(b) || b.startsWith(a)
            : false;
    const arrived = updates
        .filter(
            (update) =>
                update.at !== undefined &&
                prefix(update.hash, input.lastApprovedHeadSha),
        )
        .map((update) => update.at as number);
    // A recorded head the activity does not show cannot be ordered: fail
    // closed.
    if (input.lastApprovedHeadSha && !arrived.length) return 'removed';
    if (arrived.length && newest < Math.min(...arrived)) return 'removed';
    const headWhenApproved = updates
        .filter((update) => update.at !== undefined && update.at <= newest)
        .sort((a, b) => (a.at as number) - (b.at as number))
        .at(-1)?.hash;
    // Only an update to another source commit is a push: one on the commit
    // Kody approved is an edit (title, reviewers), and one without a hash
    // proves nothing.
    if (!headWhenApproved) return 'removed';
    return updates.some(
        (update) =>
            update.at !== undefined &&
            update.at > newest &&
            !!update.hash &&
            update.hash !== headWhenApproved,
    )
        ? 'removed-on-push'
        : 'removed';
}
