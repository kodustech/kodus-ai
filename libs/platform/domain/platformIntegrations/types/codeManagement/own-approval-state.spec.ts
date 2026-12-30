import azureResetThenManual from './__fixtures__/own-approval/azure-reset-then-manual.json';
import bitbucketCloudReset from './__fixtures__/own-approval/bitbucket-cloud-reset.json';
import { withSourceCommits } from './__fixtures__/own-approval/with-source-commits';
import githubMergeBaseDismissal from './__fixtures__/own-approval/github-merge-base-dismissal.json';
import githubPushDismissal from './__fixtures__/own-approval/github-push-dismissal.json';
import {
    azureOwnApprovalState,
    bitbucketCloudOwnApprovalState,
    githubApprovalKeepsBeingRemoved,
    githubOwnApprovalState,
    gitlabOwnApprovalState,
} from './own-approval-state';

/**
 * #3101: what each host's API returned, read live on 2026-12-17, decides
 * whether the host took Kody's approval away on its own (the approval comes
 * back) or a person did (it never does).
 */
describe('GitHub', () => {
    const state = (
        fixture: {
            reviews: typeof githubPushDismissal.reviews;
            timeline: unknown[];
        },
        timeline?: any[],
    ) =>
        githubOwnApprovalState({
            ownReviews: fixture.reviews,
            loadDismissals: async () => timeline ?? fixture.timeline,
        });

    it('reads a push that changed the diff as removed on push', async () => {
        await expect(state(githubPushDismissal)).resolves.toBe(
            'removed-on-push',
        );
    });

    it('reads a lower stacked branch rewritten under the PR as removed on push', async () => {
        await expect(state(githubMergeBaseDismissal)).resolves.toBe(
            'removed-on-push',
        );
    });

    it('never reads a dismissal a person wrote as automatic', async () => {
        // kodus-ai #2607: a maintainer withdrew an approval with a message.
        await expect(
            state(githubPushDismissal, [
                {
                    event: 'review_dismissed',
                    dismissed_review: {
                        state: 'approved',
                        review_id: githubPushDismissal.reviews[0].id,
                        dismissal_message:
                            'Withdrawn: the gate exposes platform-wide data.',
                    },
                },
            ]),
        ).resolves.toBe('removed');
    });

    it('reads a dismissal the timeline does not show as removed by someone', async () => {
        await expect(state(githubPushDismissal, [])).resolves.toBe('removed');
    });

    it('reads an approval given after a push dismissal as standing (a stale event)', async () => {
        const dismissed = githubPushDismissal.reviews[0];
        await expect(
            state({
                reviews: [
                    dismissed,
                    {
                        ...dismissed,
                        id: dismissed.id + 1,
                        state: 'APPROVED',
                        submitted_at: '2099-01-01T00:00:00Z',
                    },
                ],
                timeline: githubPushDismissal.timeline,
            }),
        ).resolves.toBe('approved');
    });

    it('reads a dismissed change request as no approval', async () => {
        // kodus-ai #3082: Kody withdrew its own change request.
        await expect(
            state(githubPushDismissal, [
                {
                    event: 'review_dismissed',
                    dismissed_review: {
                        state: 'changes_requested',
                        review_id: githubPushDismissal.reviews[0].id,
                        dismissal_message:
                            'The critical findings behind this request are resolved.',
                    },
                },
            ]),
        ).resolves.toBe('none');
    });

    it('reads a standing approval without loading the timeline', async () => {
        const loadDismissals = jest.fn();
        await expect(
            githubOwnApprovalState({
                ownReviews: [
                    {
                        id: 1,
                        state: 'APPROVED',
                        submitted_at: '2026-12-17T10:00:00Z',
                    },
                    {
                        id: 2,
                        state: 'COMMENTED',
                        submitted_at: '2026-12-17T11:00:00Z',
                    },
                ],
                loadDismissals,
            }),
        ).resolves.toBe('approved');
        expect(loadDismissals).not.toHaveBeenCalled();
    });

    it('reads no review of Kody as no approval', async () => {
        await expect(
            githubOwnApprovalState({
                ownReviews: [],
                loadDismissals: jest.fn(),
            }),
        ).resolves.toBe('none');
    });
});

describe('GitHub removing the approval of one head again and again', () => {
    const review = (id: number, overrides: Record<string, unknown> = {}) => ({
        id,
        state: 'DISMISSED',
        submitted_at: `2026-12-17T10:0${id}:00Z`,
        commit_id: 'head-1',
        ...overrides,
    });
    const dismissal = (review_id: number, message: string | null) => ({
        event: 'review_dismissed',
        dismissed_review: {
            state: 'approved',
            review_id,
            dismissal_message: message,
        },
    });
    const MERGE_BASE =
        githubMergeBaseDismissal.timeline[0].dismissed_review.dismissal_message;
    const read = (ownReviews: any[], timeline: any[], head = 'head-1') => {
        const loadDismissals = jest.fn().mockResolvedValue(timeline);
        const loadHeadSha = jest.fn().mockResolvedValue(head);
        return {
            loadDismissals,
            loadHeadSha,
            result: githubApprovalKeepsBeingRemoved({
                ownReviews,
                loadDismissals,
                loadHeadSha,
            }),
        };
    };
    const thrice = [review(1), review(2), review(3)];

    it('sees three approvals GitHub removed at the live head', async () => {
        const { result, loadDismissals } = read(
            thrice,
            [1, 2, 3].map((id) => dismissal(id, MERGE_BASE)),
        );
        await expect(result).resolves.toBe(true);
        // The reader can stop paging once the third is read.
        const [enough] = loadDismissals.mock.calls[0];
        expect(enough([dismissal(1, MERGE_BASE)])).toBe(false);
    });

    it('does not count removals with another message', async () => {
        const { result } = read(thrice, [
            dismissal(1, MERGE_BASE),
            dismissal(2, 'Withdrawn by a maintainer.'),
            dismissal(3, null),
        ]);
        await expect(result).resolves.toBe(false);
    });

    it('starts over at a new head', async () => {
        const { result, loadDismissals } = read(
            thrice,
            [1, 2, 3].map((id) => dismissal(id, MERGE_BASE)),
            'head-2',
        );
        await expect(result).resolves.toBe(false);
        expect(loadDismissals).not.toHaveBeenCalled();
    });

    it.each([
        ['an approval stands', [...thrice, review(4, { state: 'APPROVED' })]],
        ['fewer were dismissed', [review(1), review(2)]],
    ])('reads nothing more while %s', async (_label, reviews) => {
        const { result, loadDismissals, loadHeadSha } = read(reviews, []);
        await expect(result).resolves.toBe(false);
        expect(loadDismissals).not.toHaveBeenCalled();
        expect(loadHeadSha).not.toHaveBeenCalled();
    });
});

describe('GitLab', () => {
    // The note bodies GitLab writes (app/services/system_notes and
    // ee/app/services/ee/system_notes, merge_requests_service.rb).
    const kody = { id: 7, username: 'kody.bot' };
    const note = (id: number, body: string, authorId = 99) => ({
        id,
        system: true,
        body,
        author: { id: authorId },
        created_at: `2026-12-17T10:00:${String(id).padStart(2, '0')}Z`,
    });

    it('reads a reset that names Kody as removed on push', () => {
        expect(
            gitlabOwnApprovalState({
                approvedByKody: false,
                kody,
                notes: [
                    note(1, 'approved this merge request', kody.id),
                    note(
                        2,
                        'reset approvals from @ana, @kody.bot, and @rui by pushing to the branch',
                    ),
                ],
            }),
        ).toBe('removed-on-push');
    });

    it('does not read a reset of other approvers as Kody’s', () => {
        expect(
            gitlabOwnApprovalState({
                approvedByKody: false,
                kody,
                notes: [
                    note(1, 'approved this merge request', kody.id),
                    note(2, 'unapproved this merge request', kody.id),
                    note(
                        3,
                        'reset approvals from @kody.bot2 by pushing to the branch',
                    ),
                ],
            }),
        ).toBe('removed');
    });

    it('reads Kody withdrawing its approval after a reset as removed by hand', () => {
        expect(
            gitlabOwnApprovalState({
                approvedByKody: false,
                kody,
                notes: [
                    note(
                        1,
                        'reset approvals from @kody.bot by pushing to the branch',
                    ),
                    note(2, 'approved this merge request', kody.id),
                    note(3, 'unapproved this merge request', kody.id),
                ],
            }),
        ).toBe('removed');
    });

    it('reads a standing approval as approved', () => {
        expect(
            gitlabOwnApprovalState({ approvedByKody: true, kody, notes: [] }),
        ).toBe('approved');
    });
});

describe('Azure DevOps', () => {
    const threads = azureResetThenManual.threads;
    const resetAt = threads.findIndex(
        (thread) =>
            thread.properties.CodeReviewThreadType.$value ===
            'ResetMultipleVotes',
    );

    it('reads the vote the policy reset on a push as removed on push', () => {
        expect(
            azureOwnApprovalState({
                kodyId: 'kody-identity',
                currentVote: 0,
                threads: threads.slice(0, resetAt + 1),
            }),
        ).toBe('removed-on-push');
    });

    it('reads Kody’s vote removed by hand afterwards as removed', () => {
        expect(
            azureOwnApprovalState({
                kodyId: 'kody-identity',
                currentVote: 0,
                threads,
            }),
        ).toBe('removed');
    });

    it('does not read a reset of someone else’s vote as Kody’s', () => {
        expect(
            azureOwnApprovalState({
                kodyId: 'another-identity',
                currentVote: 0,
                threads: threads.slice(0, resetAt + 1),
            }),
        ).toBe('none');
    });

    it('reads a standing vote as approved', () => {
        expect(
            azureOwnApprovalState({
                kodyId: 'kody-identity',
                currentVote: 10,
                threads,
            }),
        ).toBe('approved');
    });

    it('reads Kody taken off the reviewers as no approval', () => {
        expect(
            azureOwnApprovalState({
                kodyId: 'kody-identity',
                currentVote: undefined,
                threads: threads.slice(0, resetAt + 1),
            }),
        ).toBe('none');
    });

    // Kody's approval is gone and no reset is known to have taken it.
    it('does not count Kody in a reset that does not list Kody, even one of more voters than it lists', () => {
        const reset = threads[resetAt];
        const withoutCount = {
            ...reset,
            properties: {
                ...reset.properties,
                CodeReviewResetMultipleVotesNumVoters: { $value: '9' },
                CodeReviewResetMultipleVotesExampleVoterIdentities: {
                    $value: '[]',
                },
            },
        };

        expect(
            azureOwnApprovalState({
                kodyId: 'kody-identity',
                currentVote: 0,
                threads: [...threads.slice(0, resetAt), withoutCount],
            }),
        ).toBe('removed');
    });
});

describe('Bitbucket Cloud', () => {
    it('reads an approval left in the activity by a reset as removed on push', () => {
        expect(
            bitbucketCloudOwnApprovalState({
                kodyUuid: '{kody}',
                participants: [],
                activities: withSourceCommits(bitbucketCloudReset.activities),
            }),
        ).toBe('removed-on-push');
    });

    it('reads updates that name no source commit as no push', () => {
        expect(
            bitbucketCloudOwnApprovalState({
                kodyUuid: '{kody}',
                participants: [],
                activities: bitbucketCloudReset.activities,
            }),
        ).toBe('removed');
    });

    it('fails closed when the head Kody last approved is not in the activity', () => {
        expect(
            bitbucketCloudOwnApprovalState({
                kodyUuid: '{kody}',
                participants: [],
                activities: withSourceCommits(bitbucketCloudReset.activities),
                lastApprovedHeadSha: 'cccccccccccc',
            }),
        ).toBe('removed');
    });

    it('reads a withdrawn approval (gone from the activity) as no approval', () => {
        expect(
            bitbucketCloudOwnApprovalState({
                kodyUuid: '{kody}',
                participants: [],
                activities: bitbucketCloudReset.activities.filter(
                    (activity) => !('approval' in activity),
                ),
            }),
        ).toBe('none');
    });

    const at = (minute: number) =>
        `2026-12-17T14:${String(minute).padStart(2, '0')}:00+00:00`;
    const kodyApproval = (minute: number) => ({
        approval: { date: at(minute), user: { uuid: '{kody}' } },
    });
    const update = (minute: number, hash: string) => ({
        update: { date: at(minute), source: { commit: { hash } } },
    });
    const read = (activities: any[]) =>
        bitbucketCloudOwnApprovalState({
            kodyUuid: '{kody}',
            participants: [],
            activities,
        });

    it('reads an approval with no push after it as removed by someone', () => {
        // Newest first, as the API lists it: pushed to b, Kody approved at b.
        expect(
            read([
                kodyApproval(5),
                update(4, 'b'),
                kodyApproval(2),
                update(1, 'a'),
            ]),
        ).toBe('removed');
    });

    it('reads an approval Kody withdrew after approving again at a later head as removed', () => {
        // Approved at a, a push to b reset it, Kody approved again at b and
        // withdrew there: the withdrawal deleted the b approval.
        const a = 'aaaaaaaaaaaa';
        const b = 'bbbbbbbbbbbb';
        const left = [update(4, b), kodyApproval(2), update(1, a)];

        expect(
            bitbucketCloudOwnApprovalState({
                kodyUuid: '{kody}',
                participants: [],
                activities: left,
                lastApprovedHeadSha: b,
            }),
        ).toBe('removed');
        // Without that record the history alone reads as a reset.
        expect(read(left)).toBe('removed-on-push');
        // Kody's record at the approved head, with the approval still listed
        // after the push that brought it: a reset by the next push.
        expect(
            bitbucketCloudOwnApprovalState({
                kodyUuid: '{kody}',
                participants: [],
                activities: [
                    update(6, 'cccccccccccc'),
                    kodyApproval(5),
                    ...left,
                ],
                lastApprovedHeadSha: b,
            }),
        ).toBe('removed-on-push');
    });

    it('reads an edit on the approved commit as no push', () => {
        expect(read([update(6, 'a'), kodyApproval(5), update(1, 'a')])).toBe(
            'removed',
        );
    });

    it('reads a push to another commit after the newest approval as removed on push', () => {
        expect(read([update(6, 'b'), kodyApproval(5), update(1, 'a')])).toBe(
            'removed-on-push',
        );
    });

    it('reads an approved participant as approved', () => {
        expect(
            bitbucketCloudOwnApprovalState({
                kodyUuid: '{kody}',
                participants: [{ user: { uuid: '{kody}' }, approved: true }],
                activities: bitbucketCloudReset.activities,
            }),
        ).toBe('approved');
    });
});
