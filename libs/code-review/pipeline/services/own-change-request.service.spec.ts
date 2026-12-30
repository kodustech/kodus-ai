import { PlatformType } from '@libs/core/domain/enums/platform-type.enum';
import { PullRequestReviewState } from '@libs/platform/domain/platformIntegrations/types/codeManagement/pullRequests.type';
import { dismissalJudgeFor } from '@libs/code-review/domain/dismissal/finding-dismissal';

import {
    OWN_CHANGE_REQUEST_WITHDRAWN_REASON,
    OwnChangeRequestService,
} from './own-change-request.service';

jest.mock('@libs/core/log/logger', () => ({
    createLogger: () => ({
        log: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
        debug: jest.fn(),
    }),
}));

describe('OwnChangeRequestService', () => {
    const organizationAndTeamData = {
        organizationId: 'org-1',
        teamId: 'team-1',
    };
    const repository = { id: 'repo-1', name: 'acme/api' };
    const request = { organizationAndTeamData, repository, prNumber: 7 };
    const marked = (
        provider = PlatformType.GITHUB,
        changeRequest: Record<string, unknown> = {},
    ) => ({
        number: 7,
        provider,
        repository,
        kodyChangeRequest: {
            requestedAt: '2026-11-11T17:23:13.000Z',
            commentIds: ['11'],
            ...changeRequest,
        },
    });

    const build = (
        status: PullRequestReviewState | null = PullRequestReviewState.CHANGES_REQUESTED,
    ) => {
        const codeManagement = {
            getReviewStatusByPullRequest: jest.fn().mockResolvedValue(status),
            getPullRequestReviewThreads: jest
                .fn()
                .mockResolvedValue([{ fullDatabaseId: 11, isResolved: true }]),
            getPullRequestReviewComments: jest
                .fn()
                .mockResolvedValue([{ id: 11, isResolved: true }]),
            dismissOwnPullRequestChangeRequests: jest.fn().mockResolvedValue(1),
            markReviewCommentAsResolved: jest.fn().mockResolvedValue({}),
        };
        const pullRequests = {
            recordKodyChangeRequest: jest.fn().mockResolvedValue(true),
            clearKodyChangeRequest: jest.fn().mockResolvedValue(true),
            hasOpenKodyChangeRequest: jest.fn().mockResolvedValue(true),
            findKodyChangeRequestFindings: jest.fn().mockResolvedValue([]),
            addKodyChangeRequestSummary: jest.fn().mockResolvedValue(true),
        };
        const isReviewRunning = jest.fn().mockResolvedValue(false);
        const service = new OwnChangeRequestService(
            codeManagement as any,
            pullRequests as any,
        );
        const run = (pullRequest: ReturnType<typeof marked> = marked()) =>
            service.withdrawIfResolved({
                organizationAndTeamData,
                pullRequest: pullRequest as any,
                isReviewRunning,
            });
        return { service, codeManagement, pullRequests, isReviewRunning, run };
    };

    const expectKept = ({
        codeManagement,
        pullRequests,
    }: ReturnType<typeof build>) => {
        expect(
            codeManagement.dismissOwnPullRequestChangeRequests,
        ).not.toHaveBeenCalled();
        expect(
            codeManagement.markReviewCommentAsResolved,
        ).not.toHaveBeenCalled();
        expect(pullRequests.clearKodyChangeRequest).not.toHaveBeenCalled();
    };

    describe('withdrawIfResolved', () => {
        it('withdraws a request whose findings are resolved, then forgets it', async () => {
            const built = build();

            await expect(built.run()).resolves.toBe(true);

            expect(
                built.codeManagement.dismissOwnPullRequestChangeRequests,
            ).toHaveBeenCalledWith(
                { ...request, reason: OWN_CHANGE_REQUEST_WITHDRAWN_REASON },
                PlatformType.GITHUB,
            );
            expect(
                built.pullRequests.clearKodyChangeRequest,
            ).toHaveBeenCalledWith(
                'org-1',
                'repo-1',
                7,
                '2026-11-11T17:23:13.000Z',
            );
        });

        it.each([
            PullRequestReviewState.APPROVED,
            PullRequestReviewState.DISMISSED,
        ])(
            'forgets a request the host no longer shows, dismissing nothing (%s)',
            async (status) => {
                const built = build(status);

                await expect(built.run()).resolves.toBe(false);

                expect(
                    built.pullRequests.clearKodyChangeRequest,
                ).toHaveBeenCalledTimes(1);
                expect(
                    built.codeManagement.dismissOwnPullRequestChangeRequests,
                ).not.toHaveBeenCalled();
            },
        );

        // Kody approved since: the vote is gone, the summary thread is not.
        it('still resolves the summary of a request the host no longer shows', async () => {
            const built = build(PullRequestReviewState.APPROVED);
            const pullRequest = marked(PlatformType.AZURE_REPOS, {
                summaryCommentIds: ['77'],
            });
            built.codeManagement.getPullRequestReviewComments.mockResolvedValue(
                [{ threadId: 11, isResolved: true }],
            );

            await expect(built.run(pullRequest)).resolves.toBe(true);

            expect(
                built.codeManagement.dismissOwnPullRequestChangeRequests,
            ).not.toHaveBeenCalled();
            expect(
                built.codeManagement.markReviewCommentAsResolved,
            ).toHaveBeenCalledWith(
                { ...request, commentId: '77' },
                PlatformType.AZURE_REPOS,
            );
            expect(
                built.pullRequests.clearKodyChangeRequest,
            ).toHaveBeenCalledTimes(1);
        });

        // Nothing on record to check the request against is not "all resolved".
        it.each([[[]], [undefined]])(
            'keeps a request with no comment on record (%p)',
            async (commentIds) => {
                const built = build();

                await expect(
                    built.run(marked(PlatformType.GITHUB, { commentIds })),
                ).resolves.toBe(false);
                expectKept(built);
            },
        );

        it('keeps the request when the host does not answer its state', async () => {
            const built = build(null);

            await expect(built.run()).resolves.toBe(false);
            expectKept(built);
        });

        it('keeps the request while a finding behind it is open', async () => {
            const built = build();
            built.codeManagement.getPullRequestReviewThreads.mockResolvedValue([
                { fullDatabaseId: 11, isResolved: false },
            ]);

            await expect(built.run()).resolves.toBe(false);
            expectKept(built);
            expect(built.isReviewRunning).not.toHaveBeenCalled();
            // The comments are all the host is asked for while one is open.
            expect(
                built.codeManagement.getReviewStatusByPullRequest,
            ).not.toHaveBeenCalled();
        });

        it('keeps the request when the host does not answer with its comments', async () => {
            const built = build();
            built.codeManagement.getPullRequestReviewThreads.mockResolvedValue(
                null,
            );

            await expect(built.run()).resolves.toBe(false);
            expectKept(built);
        });

        it('keeps the request while a review of the PR is running', async () => {
            const built = build();
            built.isReviewRunning.mockResolvedValue(true);

            await expect(built.run()).resolves.toBe(false);
            expectKept(built);
        });

        // A review that finished meanwhile requested changes again, over a
        // finding this reading of the request does not hold.
        it('keeps a request made again since it was read', async () => {
            const built = build();
            built.pullRequests.hasOpenKodyChangeRequest.mockResolvedValue(
                false,
            );

            await expect(built.run()).resolves.toBe(false);
            expectKept(built);
        });

        it('asks whether this PR still carries the request it read', async () => {
            const built = build();

            await built.run();

            expect(
                built.pullRequests.hasOpenKodyChangeRequest,
            ).toHaveBeenCalledWith(
                'org-1',
                'repo-1',
                7,
                '2026-11-11T17:23:13.000Z',
            );
        });

        it('keeps the request, on record too, when the host refuses to withdraw it', async () => {
            const built = build();
            const refused = new Error('403');
            built.codeManagement.dismissOwnPullRequestChangeRequests.mockRejectedValue(
                refused,
            );

            await expect(built.run()).rejects.toBe(refused);
            expect(
                built.pullRequests.clearKodyChangeRequest,
            ).not.toHaveBeenCalled();
        });

        it('resolves the summary the host kept open next to the request', async () => {
            const built = build();
            const pullRequest = marked(PlatformType.AZURE_REPOS, {
                summaryCommentIds: ['77'],
            });
            built.codeManagement.getPullRequestReviewComments.mockResolvedValue(
                [{ threadId: 11, isResolved: true }],
            );

            await expect(built.run(pullRequest)).resolves.toBe(true);

            expect(
                built.codeManagement.dismissOwnPullRequestChangeRequests,
            ).toHaveBeenCalledTimes(1);
            expect(
                built.codeManagement.markReviewCommentAsResolved,
            ).toHaveBeenCalledWith(
                { ...request, commentId: '77' },
                PlatformType.AZURE_REPOS,
            );
        });

        // GitLab keeps no review state: the request there is the summary
        // discussion, which blocks where every thread must be resolved.
        it('on GitLab resolves the summary discussion, asking for no review state', async () => {
            const built = build();
            const pullRequest = marked(PlatformType.GITLAB, {
                summaryCommentIds: ['d-1'],
            });

            await expect(built.run(pullRequest)).resolves.toBe(true);

            expect(
                built.codeManagement.getReviewStatusByPullRequest,
            ).not.toHaveBeenCalled();
            expect(
                built.codeManagement.dismissOwnPullRequestChangeRequests,
            ).not.toHaveBeenCalled();
            expect(
                built.codeManagement.getPullRequestReviewComments,
            ).toHaveBeenCalledWith(request, PlatformType.GITLAB);
            expect(
                built.codeManagement.markReviewCommentAsResolved,
            ).toHaveBeenCalledWith(
                { ...request, commentId: 'd-1' },
                PlatformType.GITLAB,
            );
            expect(
                built.pullRequests.clearKodyChangeRequest,
            ).toHaveBeenCalledTimes(1);
        });
    });

    describe('withdrawIfResolved, with a list of who can dismiss findings', () => {
        const judge = () =>
            dismissalJudgeFor({ findingDismissal: { users: ['42'] } }, () =>
                Promise.resolve('not-member' as const),
            );
        const runWith = (
            built: ReturnType<typeof build>,
            dismissal: () => Promise<unknown>,
        ) =>
            built.service.withdrawIfResolved({
                organizationAndTeamData,
                pullRequest: marked() as any,
                isReviewRunning: built.isReviewRunning,
                dismissal: dismissal as any,
            });

        it('keeps the request when someone not listed resolved a finding', async () => {
            const built = build();
            built.codeManagement.getPullRequestReviewThreads.mockResolvedValue([
                { fullDatabaseId: 11, isResolved: true, resolvedBy: { id: 7 } },
            ]);

            await expect(runWith(built, async () => judge())).resolves.toBe(
                false,
            );
            expectKept(built);
        });

        it('withdraws when a listed person resolved them', async () => {
            const built = build();
            built.codeManagement.getPullRequestReviewThreads.mockResolvedValue([
                {
                    fullDatabaseId: 11,
                    isResolved: true,
                    resolvedBy: { id: 42 },
                },
            ]);

            await expect(runWith(built, async () => judge())).resolves.toBe(
                true,
            );
        });

        it('reads no list while a finding is open', async () => {
            const built = build();
            built.codeManagement.getPullRequestReviewThreads.mockResolvedValue([
                { fullDatabaseId: 11, isResolved: false },
            ]);
            const dismissal = jest.fn().mockResolvedValue(judge());

            await expect(runWith(built, dismissal)).resolves.toBe(false);
            expect(dismissal).not.toHaveBeenCalled();
        });

        it('withdraws once the findings are implemented, though Kody resolved their threads itself', async () => {
            const built = build();
            // Kody's own resolution: GitHub names no User for an app.
            built.codeManagement.getPullRequestReviewThreads.mockResolvedValue([
                { fullDatabaseId: 11, isResolved: true },
            ]);
            built.pullRequests.findKodyChangeRequestFindings.mockResolvedValue([
                {
                    suggestionId: 's-1',
                    commentId: '11',
                    implementationStatus: 'implemented',
                },
            ]);

            await expect(
                built.service.withdrawIfResolved({
                    organizationAndTeamData,
                    pullRequest: marked(PlatformType.GITHUB, {
                        suggestionIds: ['s-1'],
                    }) as any,
                    isReviewRunning: built.isReviewRunning,
                    dismissal: async () => judge(),
                }),
            ).resolves.toBe(true);
        });

        it('keeps the request when the list cannot be read', async () => {
            const built = build();

            await expect(
                runWith(built, () => Promise.reject(new Error('mongo down'))),
            ).rejects.toThrow('mongo down');
            expectKept(built);
        });
    });

    describe('withdrawIfResolved, by the findings behind the request', () => {
        it('withdraws once every finding is implemented, with no comment id on record', async () => {
            const built = build();
            built.codeManagement.getPullRequestReviewThreads.mockResolvedValue(
                [],
            );
            built.pullRequests.findKodyChangeRequestFindings.mockResolvedValue([
                { suggestionId: 's-1', implementationStatus: 'implemented' },
            ]);

            await expect(
                built.run(
                    marked(PlatformType.GITHUB, {
                        commentIds: [],
                        suggestionIds: ['s-1'],
                    }),
                ),
            ).resolves.toBe(true);

            expect(
                built.pullRequests.findKodyChangeRequestFindings,
            ).toHaveBeenCalledWith('org-1', 'repo-1', 7, ['s-1']);
            expect(
                built.codeManagement.dismissOwnPullRequestChangeRequests,
            ).toHaveBeenCalledTimes(1);
        });

        it('keeps the request while one finding is neither implemented nor resolved', async () => {
            const built = build();
            built.pullRequests.findKodyChangeRequestFindings.mockResolvedValue([
                {
                    suggestionId: 's-1',
                    commentId: '11',
                    implementationStatus: 'implemented',
                },
                {
                    suggestionId: 's-2',
                    implementationStatus: 'not_implemented',
                },
            ]);

            await expect(
                built.run(
                    marked(PlatformType.GITHUB, {
                        commentIds: ['11'],
                        suggestionIds: ['s-1', 's-2'],
                    }),
                ),
            ).resolves.toBe(false);

            expectKept(built);
        });

        // Kody resolves no thread on Forgejo: the status is what lets the
        // request leave there.
        it('withdraws on Forgejo though the thread stays open', async () => {
            const built = build();
            built.codeManagement.getPullRequestReviewComments.mockResolvedValue(
                [{ id: 11, isResolved: false }],
            );
            built.pullRequests.findKodyChangeRequestFindings.mockResolvedValue([
                {
                    suggestionId: 's-1',
                    commentId: '11',
                    implementationStatus: 'implemented',
                },
            ]);

            await expect(
                built.run(
                    marked(PlatformType.FORGEJO, { suggestionIds: ['s-1'] }),
                ),
            ).resolves.toBe(true);
        });

        it('reads no suggestion for a request recorded before them', async () => {
            const built = build();

            await built.run();

            expect(
                built.pullRequests.findKodyChangeRequestFindings,
            ).not.toHaveBeenCalled();
        });
    });

    describe('record', () => {
        beforeEach(() => {
            jest.useFakeTimers().setSystemTime(
                new Date('2026-11-11T17:23:13.000Z'),
            );
        });
        afterEach(() => jest.useRealTimers());

        it('writes the request with its findings and their comments, and answers when', async () => {
            const { service, pullRequests } = build();

            await expect(
                service.record({
                    ...request,
                    suggestionIds: ['s-1', 's-2'],
                    commentIds: ['11'],
                    findingComments: [{ suggestionId: 's-1', commentId: '11' }],
                }),
            ).resolves.toBe('2026-11-11T17:23:13.000Z');

            expect(pullRequests.recordKodyChangeRequest).toHaveBeenCalledWith(
                'org-1',
                'repo-1',
                7,
                {
                    requestedAt: '2026-11-11T17:23:13.000Z',
                    commentIds: ['11'],
                    suggestionIds: ['s-1', 's-2'],
                    findingComments: [{ suggestionId: 's-1', commentId: '11' }],
                },
            );
        });

        it('answers null when the write fails or matches no PR', async () => {
            const { service, pullRequests } = build();
            pullRequests.recordKodyChangeRequest
                .mockRejectedValueOnce(new Error('mongo down'))
                .mockResolvedValueOnce(false);
            const input = {
                ...request,
                suggestionIds: ['s-1'],
                commentIds: [],
                findingComments: [],
            };

            await expect(service.record(input)).resolves.toBeNull();
            await expect(service.record(input)).resolves.toBeNull();
        });

        it('writes a request whose findings only have comment ids', async () => {
            const { service } = build();

            await expect(
                service.record({
                    ...request,
                    suggestionIds: [],
                    commentIds: ['11'],
                    findingComments: [],
                }),
            ).resolves.toBe('2026-11-11T17:23:13.000Z');
        });

        it('writes nothing for a request with no finding behind it', async () => {
            const { service, pullRequests } = build();

            await expect(
                service.record({
                    ...request,
                    suggestionIds: [],
                    commentIds: [],
                    findingComments: [],
                }),
            ).resolves.toBeNull();

            expect(pullRequests.recordKodyChangeRequest).not.toHaveBeenCalled();
        });

        it('adds the summary to the request it belongs to', async () => {
            const { service, pullRequests } = build();

            await service.recordSummary({
                ...request,
                requestedAt: '2026-11-11T17:23:13.000Z',
                summaryCommentId: 'd-1',
            });

            expect(
                pullRequests.addKodyChangeRequestSummary,
            ).toHaveBeenCalledWith(
                'org-1',
                'repo-1',
                7,
                '2026-11-11T17:23:13.000Z',
                'd-1',
            );
            expect(pullRequests.recordKodyChangeRequest).not.toHaveBeenCalled();
        });
    });
});
