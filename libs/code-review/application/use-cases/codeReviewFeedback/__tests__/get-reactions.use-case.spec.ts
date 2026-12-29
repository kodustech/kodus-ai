import { GithubService } from '@libs/platform/infrastructure/adapters/services/github/github.service';
import { GetReactionsUseCase } from '../get-reactions.use-case';
import { PlatformType } from '@libs/core/domain/enums/platform-type.enum';
import { DeliveryStatus } from '@libs/platformData/domain/pullRequests/enums/deliveryStatus.enum';
import { AzureReposService } from '@libs/platform/infrastructure/adapters/services/azureRepos/azureRepos.service';
import {
    ReactionSyncAbortedError,
    ReactionSyncDeadlineError,
} from '@libs/code-review/domain/codeReviewFeedback/errors/reaction-sync-aborted.error';
import { PullRequestState } from '@libs/core/domain/enums/pullRequestState.enum';
import {
    isRateLimitError,
    RateLimitError,
} from '@libs/core/workflow/domain/errors/rate-limit.error';
import {
    createSampleOrganizationAndTeamData,
    createSamplePullRequestWithSuggestions,
    createSampleComment,
    createSampleReactionResult,
} from './fixtures';

// The reaction counters are real. No OAuth signing or MCP calls are needed.
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));
jest.mock('@libs/mcp-server/services/mcp-manager.service', () => ({
    MCPManagerService: class {},
}));

jest.mock('@libs/core/log/logger', () => ({
    createLogger: () => ({
        log: jest.fn(),
        error: jest.fn(),
        warn: jest.fn(),
        debug: jest.fn(),
    }),
}));

describe('GetReactionsUseCase', () => {
    let useCase: GetReactionsUseCase;
    let codeManagementService: {
        getAllCommentsInPullRequest: jest.Mock;
        getPullRequestReviewComment: jest.Mock;
        countReactions: jest.Mock;
    };
    let pullRequestService: {
        findPullRequestsWithDeliveredSuggestions: jest.Mock;
    };

    const orgAndTeam = createSampleOrganizationAndTeamData();

    beforeEach(() => {
        codeManagementService = {
            getAllCommentsInPullRequest: jest.fn(),
            getPullRequestReviewComment: jest.fn().mockResolvedValue([]),
            countReactions: jest.fn().mockResolvedValue([]),
        };
        pullRequestService = {
            findPullRequestsWithDeliveredSuggestions: jest
                .fn()
                .mockResolvedValue([]),
        };

        useCase = new GetReactionsUseCase(
            codeManagementService as any,
            pullRequestService as any,
        );
    });

    it('should return [] when automationExecutionsPRs is empty', async () => {
        const result = await useCase.execute(orgAndTeam, []);
        expect(result).toEqual([]);
        expect(
            pullRequestService.findPullRequestsWithDeliveredSuggestions,
        ).not.toHaveBeenCalled();
    });

    it('should return [] when no pull requests found', async () => {
        pullRequestService.findPullRequestsWithDeliveredSuggestions.mockResolvedValue(
            [],
        );

        const result = await useCase.execute(orgAndTeam, [1, 2]);

        expect(
            pullRequestService.findPullRequestsWithDeliveredSuggestions,
        ).toHaveBeenCalledWith(
            orgAndTeam.organizationId,
            [1, 2],
            [PullRequestState.MERGED, PullRequestState.CLOSED],
            undefined,
            true,
            expect.any(AbortSignal),
        );
        expect(result).toEqual([]);
    });

    it('should return [] when PR has no suggestions', async () => {
        const pr = createSamplePullRequestWithSuggestions({
            suggestions: [],
        });
        pullRequestService.findPullRequestsWithDeliveredSuggestions.mockResolvedValue(
            [pr],
        );

        const result = await useCase.execute(orgAndTeam, [42]);

        expect(
            codeManagementService.getPullRequestReviewComment,
        ).not.toHaveBeenCalled();
        expect(result).toEqual([]);
    });

    it.each([0, 1])(
        'syncs %i GitHub OAuth votes on a summary with no inline comments',
        async (votes) => {
            const pr = createSamplePullRequestWithSuggestions();
            pr.suggestions = [
                { ...pr.suggestions[0], id: 'summary', prLevel: true },
            ];
            pullRequestService.findPullRequestsWithDeliveredSuggestions.mockResolvedValue(
                [pr],
            );
            codeManagementService.getAllCommentsInPullRequest.mockResolvedValue(
                [
                    {
                        id: 100,
                        reactions: {
                            'total_count': votes,
                            '+1': votes,
                            '-1': 0,
                        },
                    },
                ],
            );
            const github = Object.create(GithubService.prototype);
            github.getGithubAuthDetails = async () => ({ authMode: 'oauth' });
            codeManagementService.countReactions.mockImplementation(
                github.countReactions.bind(github),
            );
            expect(await useCase.execute(orgAndTeam, [42])).toStrictEqual([
                {
                    organizationId: orgAndTeam.organizationId,
                    comment: { id: 100, pullRequestReviewId: undefined },
                    pullRequest: {
                        id: undefined,
                        number: 42,
                        repository: { id: 'repo-id-001', fullName: 'my-repo' },
                    },
                    suggestionId: 'summary',
                    reactions: { thumbsUp: votes, thumbsDown: 0 },
                },
            ]);
            expect(
                codeManagementService.getPullRequestReviewComment,
            ).not.toHaveBeenCalled();
        },
    );

    it('reports an incomplete run if a provider hangs during counting', async () => {
        const controller = new AbortController();
        const timeout = jest
            .spyOn(AbortSignal, 'timeout')
            .mockReturnValue(controller.signal);
        try {
            pullRequestService.findPullRequestsWithDeliveredSuggestions.mockResolvedValue(
                [createSamplePullRequestWithSuggestions()],
            );
            codeManagementService.getPullRequestReviewComment.mockResolvedValue(
                [createSampleComment({ id: 100 })],
            );
            codeManagementService.countReactions.mockImplementation(
                () =>
                    new Promise(() => queueMicrotask(() => controller.abort())),
            );
            await expect(
                useCase.execute(orgAndTeam, [42]),
            ).rejects.toBeInstanceOf(ReactionSyncDeadlineError);
            expect(
                codeManagementService.countReactions.mock.calls[0][0].signal,
            ).toBe(controller.signal);
        } finally {
            timeout.mockRestore();
        }
    });

    it('does not start the summary list after the inline read consumes the deadline', async () => {
        const pr = createSamplePullRequestWithSuggestions();
        pr.suggestions.push({
            ...pr.suggestions[0],
            id: 'summary',
            prLevel: true,
        });
        pullRequestService.findPullRequestsWithDeliveredSuggestions.mockResolvedValue(
            [pr],
        );
        const clock = jest.spyOn(Date, 'now').mockReturnValue(100);
        try {
            codeManagementService.getPullRequestReviewComment.mockImplementation(
                async () => {
                    clock.mockReturnValue(300000);
                    return [];
                },
            );
            await expect(
                useCase.execute(orgAndTeam, [42]),
            ).rejects.toBeInstanceOf(ReactionSyncDeadlineError);
            expect(
                codeManagementService.getAllCommentsInPullRequest,
            ).not.toHaveBeenCalled();
        } finally {
            clock.mockRestore();
        }
    });

    it.each([PlatformType.GITHUB, PlatformType.FORGEJO])(
        '%s keeps votes separate when a summary and an inline comment share an id',
        async (provider) => {
            const pr = createSamplePullRequestWithSuggestions({ provider });
            pr.suggestions.push({
                ...pr.suggestions[0],
                id: 'summary',
                prLevel: true,
            });
            pullRequestService.findPullRequestsWithDeliveredSuggestions.mockResolvedValue(
                [pr],
            );
            codeManagementService.getPullRequestReviewComment.mockResolvedValue(
                [{ id: 100 }],
            );
            codeManagementService.getAllCommentsInPullRequest.mockResolvedValue(
                [{ id: 100 }, { id: 999 }],
            );
            codeManagementService.countReactions.mockImplementation(
                ({ comments, prLevel }) =>
                    comments.map(({ id }) =>
                        createSampleReactionResult({
                            comment: { id },
                            reactions: {
                                thumbsUp: prLevel ? 1 : 0,
                                thumbsDown: prLevel ? 0 : 1,
                            },
                        }),
                    ),
            );
            const result = await useCase.execute(orgAndTeam, [42]);
            const common = {
                organizationId: orgAndTeam.organizationId,
                comment: { id: 100, pullRequestReviewId: undefined },
                pullRequest: {
                    id: 'pr-id-001',
                    number: 42,
                    repository: { id: 'repo-id-001', fullName: 'org/my-repo' },
                },
            };
            expect(result).toStrictEqual([
                {
                    ...common,
                    suggestionId: 'suggestion-001',
                    reactions: { thumbsUp: 0, thumbsDown: 1 },
                },
                {
                    ...common,
                    suggestionId: 'summary',
                    reactions: { thumbsUp: 1, thumbsDown: 0 },
                },
            ]);
        },
    );

    it('links a comment whose first identifier is not the stored one (Forgejo)', async () => {
        // Forgejo's adapter fills threadId with the review id, so the first
        // candidate misses; the comment's own id is what the suggestion was
        // stored under (#2054), and the lookup has to try it too.
        const pr = createSamplePullRequestWithSuggestions({
            provider: PlatformType.FORGEJO,
        });
        pullRequestService.findPullRequestsWithDeliveredSuggestions.mockResolvedValue(
            [pr],
        );

        const comment = createSampleComment({
            id: 100,
            threadId: 'review-999',
        });
        codeManagementService.getPullRequestReviewComment.mockResolvedValue([
            comment,
        ]);

        const reaction = createSampleReactionResult({
            comment: { id: 100, pull_request_review_id: 'pr-review-999' },
        });
        codeManagementService.countReactions.mockResolvedValue([reaction]);

        const result = await useCase.execute(orgAndTeam, [42]);

        expect(codeManagementService.countReactions).toHaveBeenCalledWith(
            expect.objectContaining({ comments: [comment] }),
        );
        expect(result).toHaveLength(1);
        expect(result[0]).toMatchObject({
            reactions: { thumbsUp: 1, thumbsDown: 0 },
            suggestionId: 'suggestion-001',
        });
    });

    it.each([
        { id: 100, threadId: 9999 },
        { id: 888, threadId: 9999, notes: [{ id: 100 }] },
        { id: 100 },
    ])(
        'rejects an Azure comment outside a suggestion thread: %j',
        async (comment) => {
            const pr = createSamplePullRequestWithSuggestions({
                provider: PlatformType.AZURE_REPOS,
            });
            pullRequestService.findPullRequestsWithDeliveredSuggestions.mockResolvedValue(
                [pr],
            );
            codeManagementService.getPullRequestReviewComment.mockResolvedValue(
                [comment],
            );
            codeManagementService.countReactions.mockResolvedValue([
                createSampleReactionResult({ comment: { id: 9999 } }),
            ]);

            const result = await useCase.execute(orgAndTeam, [42]);

            expect(result).toEqual([]);
            expect(codeManagementService.countReactions).not.toHaveBeenCalled();
        },
    );

    it.each([false, true])(
        'keeps Azure thread and note ids separate in both listing orders (reverse=%s)',
        async (reverse) => {
            const pr = createSamplePullRequestWithSuggestions({
                provider: PlatformType.AZURE_REPOS,
                suggestions: [
                    {
                        id: 'suggestion-A',
                        deliveryStatus: DeliveryStatus.SENT,
                        comment: { id: 10, pullRequestReviewId: null },
                    },
                    {
                        id: 'suggestion-B',
                        deliveryStatus: DeliveryStatus.SENT,
                        comment: { id: 20, pullRequestReviewId: null },
                    },
                ],
            });
            const reply = (user: string) => ({
                author: { id: user },
                body: String.fromCodePoint(0x1f44d),
            });
            // A's note id equals B's thread id. Azure returns the thread id on reactions.
            const comments = [
                { id: 20, threadId: 10, replies: [reply('user-A')] },
                {
                    id: 30,
                    threadId: 20,
                    replies: [reply('user-B'), reply('user-C')],
                },
            ];
            pullRequestService.findPullRequestsWithDeliveredSuggestions.mockResolvedValue(
                [pr],
            );
            codeManagementService.getPullRequestReviewComment.mockResolvedValue(
                reverse ? [...comments].reverse() : comments,
            );
            // Exercise the real adapter's thread-id output, not a guessed reaction shape.
            const azure = Object.create(
                AzureReposService.prototype,
            ) as AzureReposService;
            codeManagementService.countReactions.mockImplementation((input) =>
                azure.countReactions(input),
            );

            const result = await useCase.execute(orgAndTeam, [42]);

            expect(
                result
                    .map((reaction) => ({
                        commentId: reaction.comment.id,
                        suggestionId: reaction.suggestionId,
                        thumbsUp: reaction.reactions.thumbsUp,
                    }))
                    .sort((a, b) => a.commentId - b.commentId),
            ).toEqual([
                { commentId: 10, suggestionId: 'suggestion-A', thumbsUp: 1 },
                { commentId: 20, suggestionId: 'suggestion-B', thumbsUp: 2 },
            ]);
        },
    );

    it('keeps the caller repository id when the GitHub reaction omits it', async () => {
        const pr = createSamplePullRequestWithSuggestions({
            provider: PlatformType.GITHUB,
        });
        pullRequestService.findPullRequestsWithDeliveredSuggestions.mockResolvedValue(
            [pr],
        );
        codeManagementService.getPullRequestReviewComment.mockResolvedValue([
            createSampleComment({ id: 100 }),
        ]);
        codeManagementService.countReactions.mockResolvedValue([
            createSampleReactionResult({
                pullRequest: { id: 'provider-pr', number: 42 },
            }),
        ]);
        const result = await useCase.execute(orgAndTeam, [42]);
        expect(result).toHaveLength(1);
        expect(result[0].pullRequest.repository).toEqual({
            id: pr.repository.id,
            fullName: pr.repository.name,
        });
    });

    it('should fetch comments and reactions for PRs with suggestions', async () => {
        const pr = createSamplePullRequestWithSuggestions();
        pullRequestService.findPullRequestsWithDeliveredSuggestions.mockResolvedValue(
            [pr],
        );

        const comment = createSampleComment({ id: 100 });
        codeManagementService.getPullRequestReviewComment.mockResolvedValue([
            comment,
        ]);

        const reaction = createSampleReactionResult({
            comment: { id: 100, pull_request_review_id: 'pr-review-200' },
        });
        codeManagementService.countReactions.mockResolvedValue([reaction]);

        const result = await useCase.execute(orgAndTeam, [42]);

        expect(
            codeManagementService.getPullRequestReviewComment,
        ).toHaveBeenCalled();
        expect(codeManagementService.countReactions).toHaveBeenCalled();
        expect(result).toHaveLength(1);
        expect(result[0]).toMatchObject({
            reactions: { thumbsUp: 1, thumbsDown: 0 },
            suggestionId: 'suggestion-001',
            organizationId: orgAndTeam.organizationId,
        });
    });

    // Providers return null when the comment listing fails (they log it);
    // `comments.filter` then threw and a second, misleading error was logged.
    it('treats a null comment listing as no comments', async () => {
        const pr = createSamplePullRequestWithSuggestions();
        pullRequestService.findPullRequestsWithDeliveredSuggestions.mockResolvedValue(
            [pr],
        );
        codeManagementService.getPullRequestReviewComment.mockResolvedValue(
            null,
        );

        const result = await useCase.execute(orgAndTeam, [42]);

        expect(result).toEqual([]);
        expect(codeManagementService.countReactions).not.toHaveBeenCalled();
        expect((useCase as any).logger.error).not.toHaveBeenCalled();
    });

    it('should match comments by threadId (GitLab/Azure pattern)', async () => {
        const pr = createSamplePullRequestWithSuggestions({
            suggestions: [
                {
                    id: 'suggestion-001',
                    deliveryStatus: 'DELIVERED' as any,
                    comment: { id: 500, pullRequestReviewId: null },
                },
            ],
        });
        pullRequestService.findPullRequestsWithDeliveredSuggestions.mockResolvedValue(
            [pr],
        );

        // Comment has threadId=500 matching suggestion's comment.id=500
        // but the comment's own id is 999 (platform-specific)
        const comment = createSampleComment({
            id: 999,
            threadId: 500,
        });
        codeManagementService.getPullRequestReviewComment.mockResolvedValue([
            comment,
        ]);

        // countReactions returns reaction with comment.id=999 (the platform comment ID)
        // The new mapping resolves 999 → suggestion via reactionCommentIdToSuggestion
        const reaction = createSampleReactionResult({
            comment: { id: 999 },
        });
        codeManagementService.countReactions.mockResolvedValue([reaction]);

        const result = await useCase.execute(orgAndTeam, [42]);

        expect(codeManagementService.countReactions).toHaveBeenCalledWith(
            expect.objectContaining({
                comments: [expect.objectContaining({ threadId: 500 })],
            }),
        );
        expect(result).toHaveLength(1);
        expect(result[0].suggestionId).toBe('suggestion-001');
    });

    it('should match comments by notes[0].id (GitLab notes pattern)', async () => {
        const pr = createSamplePullRequestWithSuggestions({
            suggestions: [
                {
                    id: 'suggestion-001',
                    deliveryStatus: 'DELIVERED' as any,
                    comment: { id: 700, pullRequestReviewId: null },
                },
            ],
        });
        pullRequestService.findPullRequestsWithDeliveredSuggestions.mockResolvedValue(
            [pr],
        );

        // Comment thread with notes[0].id=700 matching suggestion's comment.id=700
        const comment = {
            id: 888,
            notes: [{ id: 700 }, { id: 701 }],
            reactions: { thumbsUp: 0, thumbsDown: 0 },
        };
        codeManagementService.getPullRequestReviewComment.mockResolvedValue([
            comment,
        ]);

        // countReactions returns reaction with noteId=700
        // The new mapping registers both note IDs (700, 701) → suggestion
        const reaction = createSampleReactionResult({
            comment: { id: 700 },
        });
        codeManagementService.countReactions.mockResolvedValue([reaction]);

        const result = await useCase.execute(orgAndTeam, [42]);

        expect(codeManagementService.countReactions).toHaveBeenCalled();
        expect(result).toHaveLength(1);
        expect(result[0].suggestionId).toBe('suggestion-001');
    });

    it('should filter out comments not linked to suggestions', async () => {
        const pr = createSamplePullRequestWithSuggestions();
        pullRequestService.findPullRequestsWithDeliveredSuggestions.mockResolvedValue(
            [pr],
        );

        // Comments with IDs that don't match any suggestion
        const unrelatedComment = createSampleComment({ id: 9999 });
        codeManagementService.getPullRequestReviewComment.mockResolvedValue([
            unrelatedComment,
        ]);

        const result = await useCase.execute(orgAndTeam, [42]);

        // No comments linked → countReactions not called
        expect(codeManagementService.countReactions).not.toHaveBeenCalled();
        expect(result).toEqual([]);
    });

    it('should process multiple PRs in parallel', async () => {
        const pr1 = createSamplePullRequestWithSuggestions({
            _id: 'pr-1',
            number: 10,
        });
        const pr2 = createSamplePullRequestWithSuggestions({
            _id: 'pr-2',
            number: 20,
            suggestions: [
                {
                    id: 'suggestion-003',
                    deliveryStatus: 'DELIVERED' as any,
                    comment: { id: 300, pullRequestReviewId: null },
                },
            ],
        });
        pullRequestService.findPullRequestsWithDeliveredSuggestions.mockResolvedValue(
            [pr1, pr2],
        );

        codeManagementService.getPullRequestReviewComment.mockResolvedValue([
            createSampleComment({ id: 100 }),
        ]);

        codeManagementService.countReactions.mockResolvedValue([
            createSampleReactionResult(),
        ]);

        const result = await useCase.execute(orgAndTeam, [10, 20]);

        // Called once per PR
        expect(
            codeManagementService.getPullRequestReviewComment,
        ).toHaveBeenCalledTimes(2);
        expect(result.length).toBeGreaterThanOrEqual(1);
    });

    it('should isolate PR failure and return [] for that PR without affecting others', async () => {
        const pr1 = createSamplePullRequestWithSuggestions({
            _id: 'pr-1',
            number: 10,
        });
        const pr2 = createSamplePullRequestWithSuggestions({
            _id: 'pr-2',
            number: 20,
        });
        pullRequestService.findPullRequestsWithDeliveredSuggestions.mockResolvedValue(
            [pr1, pr2],
        );

        // PR 10 fails, PR 20 succeeds
        codeManagementService.getPullRequestReviewComment
            .mockRejectedValueOnce(
                new Error("Repository service for type 'null' not found."),
            )
            .mockResolvedValueOnce([createSampleComment({ id: 100 })]);

        codeManagementService.countReactions.mockResolvedValue([
            createSampleReactionResult(),
        ]);

        const result = await useCase.execute(orgAndTeam, [10, 20]);

        // PR 10 error is isolated — PR 20 reactions still returned
        expect(result).toHaveLength(1);
        expect(result[0].suggestionId).toBe('suggestion-001');
    });

    it('should re-read suggestions that were already synced, so moving counts are seen', async () => {
        const pr = createSamplePullRequestWithSuggestions();
        pullRequestService.findPullRequestsWithDeliveredSuggestions.mockResolvedValue(
            [pr],
        );
        codeManagementService.getPullRequestReviewComment.mockResolvedValue([
            createSampleComment({ id: 100 }),
        ]);
        codeManagementService.countReactions.mockResolvedValue([
            createSampleReactionResult({
                reactions: { thumbsUp: 4, thumbsDown: 0 },
            }),
        ]);

        const result = await useCase.execute(orgAndTeam, [42]);

        // Nothing here filters on prior state — the current count always wins
        expect(codeManagementService.countReactions).toHaveBeenCalled();
        expect(result[0].reactions).toEqual({ thumbsUp: 4, thumbsDown: 0 });
    });

    describe('concurrency', () => {
        it('should never have more than PR_CONCURRENCY PRs in flight', async () => {
            const prs = Array.from({ length: 20 }, (_, i) =>
                createSamplePullRequestWithSuggestions({
                    _id: `pr-${i}`,
                    number: i + 1,
                }),
            );
            pullRequestService.findPullRequestsWithDeliveredSuggestions.mockResolvedValue(
                prs,
            );

            let inFlight = 0;
            let peakInFlight = 0;
            codeManagementService.getPullRequestReviewComment.mockImplementation(
                async () => {
                    inFlight += 1;
                    peakInFlight = Math.max(peakInFlight, inFlight);
                    await new Promise((resolve) => setImmediate(resolve));
                    inFlight -= 1;
                    return [createSampleComment({ id: 100 })];
                },
            );
            codeManagementService.countReactions.mockResolvedValue([]);

            await useCase.execute(
                orgAndTeam,
                prs.map((pr) => pr.number),
            );

            expect(
                codeManagementService.getPullRequestReviewComment,
            ).toHaveBeenCalledTimes(20);
            expect(peakInFlight).toBeLessThanOrEqual(10);
        });
    });

    describe('rate-limit breaker', () => {
        const rateLimitError = () =>
            new RateLimitError({
                resetAt: new Date('2026-08-20T00:01:00.000Z'),
                message: 'GitLab refused the request rate',
            });

        const manyPrs = (count: number) =>
            Array.from({ length: count }, (_, i) =>
                createSamplePullRequestWithSuggestions({
                    _id: `pr-${i}`,
                    number: i + 1,
                }),
            );

        it.each([
            { perRepo: 1, every: 3, reads: 9 },
            { perRepo: 2, every: 4, reads: 12 },
        ])(
            'counts intermittent 429s across batches of $perRepo PRs per repository',
            async ({ perRepo, every, reads }) => {
                const prs = manyPrs(60);
                const refs = prs.map((pr, i) => ({
                    repositoryId: String(Math.floor(i / perRepo)),
                    number: pr.number,
                }));
                const lookup =
                    pullRequestService.findPullRequestsWithDeliveredSuggestions;
                lookup.mockImplementation(async (_org, numbers: number[]) =>
                    numbers.map((n) => ({
                        ...prs[n - 1],
                        repository: {
                            ...prs[n - 1].repository,
                            id: refs[n - 1].repositoryId,
                        },
                    })),
                );
                const latestReset = new Date('2026-08-20T00:05:00.000Z');
                let calls = 0;
                codeManagementService.getPullRequestReviewComment.mockImplementation(
                    async () => {
                        calls++;
                        if (calls === every) {
                            throw new RateLimitError({
                                resetAt: latestReset,
                                message: 'First rate window',
                            });
                        }
                        if (calls % every === 0) throw rateLimitError();
                        return [createSampleComment({ id: 100 })];
                    },
                );
                codeManagementService.countReactions.mockResolvedValue([
                    createSampleReactionResult(),
                ]);
                const error = await useCase
                    .execute(
                        orgAndTeam,
                        prs.map((pr) => pr.number),
                        refs,
                    )
                    .catch((e) => e);
                expect(error).toBeInstanceOf(ReactionSyncAbortedError);
                expect(error.resetAt).toEqual(latestReset);
                expect(error.partialReactions).toHaveLength(reads - 3);
                expect(error.batchSize).toBe(60);
                expect(error.unreadRefs).toStrictEqual(
                    refs.filter(
                        (ref) => ref.number > reads || ref.number % every === 0,
                    ),
                );
                expect(calls).toBe(reads);
                expect(lookup).toHaveBeenCalledTimes(reads / perRepo);
            },
        );

        it('should tolerate rate limits below the abort threshold', async () => {
            const prs = manyPrs(3);
            pullRequestService.findPullRequestsWithDeliveredSuggestions.mockResolvedValue(
                prs,
            );

            codeManagementService.getPullRequestReviewComment
                .mockRejectedValueOnce(rateLimitError())
                .mockRejectedValueOnce(rateLimitError())
                .mockResolvedValue([createSampleComment({ id: 100 })]);
            codeManagementService.countReactions.mockResolvedValue([
                createSampleReactionResult(),
            ]);

            const result = await useCase.execute(orgAndTeam, [1, 2, 3]);

            expect(result).toHaveLength(1);
        });

        it('should abort the run once the threshold is reached', async () => {
            const prs = manyPrs(3);
            pullRequestService.findPullRequestsWithDeliveredSuggestions.mockResolvedValue(
                prs,
            );

            codeManagementService.getPullRequestReviewComment.mockRejectedValue(
                rateLimitError(),
            );

            await expect(
                useCase.execute(orgAndTeam, [1, 2, 3]),
            ).rejects.toBeInstanceOf(ReactionSyncAbortedError);
        });

        it('should stop issuing provider calls for PRs still queued after aborting', async () => {
            const prs = manyPrs(40);
            pullRequestService.findPullRequestsWithDeliveredSuggestions.mockResolvedValue(
                prs,
            );

            codeManagementService.getPullRequestReviewComment.mockImplementation(
                async () => {
                    throw rateLimitError();
                },
            );

            await expect(
                useCase.execute(
                    orgAndTeam,
                    prs.map((pr) => pr.number),
                ),
            ).rejects.toBeInstanceOf(ReactionSyncAbortedError);

            // Only the first concurrency window runs; the queue drains without
            // touching the provider once the breaker opens.
            expect(
                codeManagementService.getPullRequestReviewComment.mock.calls
                    .length,
            ).toBeLessThanOrEqual(10);
        });

        it('should carry reactions already collected on the abort error', async () => {
            const prs = manyPrs(4);
            pullRequestService.findPullRequestsWithDeliveredSuggestions.mockResolvedValue(
                prs,
            );

            // First PR succeeds, the rest are rate limited
            codeManagementService.getPullRequestReviewComment
                .mockResolvedValueOnce([createSampleComment({ id: 100 })])
                .mockRejectedValue(rateLimitError());
            codeManagementService.countReactions.mockResolvedValue([
                createSampleReactionResult(),
            ]);

            const error = await useCase
                .execute(orgAndTeam, [1, 2, 3, 4])
                .catch((e) => e);

            expect(error).toBeInstanceOf(ReactionSyncAbortedError);
            expect(error.partialReactions).toHaveLength(1);
            expect(error.partialReactions[0].suggestionId).toBe(
                'suggestion-001',
            );
        });

        it('should expose the provider reset window so the consumer can reschedule', async () => {
            const prs = manyPrs(3);
            pullRequestService.findPullRequestsWithDeliveredSuggestions.mockResolvedValue(
                prs,
            );
            codeManagementService.getPullRequestReviewComment.mockRejectedValue(
                rateLimitError(),
            );

            const error = await useCase
                .execute(orgAndTeam, [1, 2, 3])
                .catch((e) => e);

            expect(isRateLimitError(error)).toBe(true);
            expect(error.resetAt).toEqual(new Date('2026-08-20T00:01:00.000Z'));
        });

        it('should not abort on ordinary errors, however many', async () => {
            const prs = manyPrs(6);
            pullRequestService.findPullRequestsWithDeliveredSuggestions.mockResolvedValue(
                prs,
            );
            codeManagementService.getPullRequestReviewComment.mockRejectedValue(
                new Error('boom'),
            );

            const result = await useCase.execute(
                orgAndTeam,
                prs.map((pr) => pr.number),
            );

            expect(result).toEqual([]);
            expect(
                codeManagementService.getPullRequestReviewComment,
            ).toHaveBeenCalledTimes(6);
        });
    });

    /**
     * Each adapter echoes a different identifier back on the reaction, and a
     * comment can carry all three with different values: GitLab returns
     * notes[0].id, Azure the threadId, GitHub the comment id. Registering only
     * one of them meant the reaction was counted and then silently dropped when
     * mapped back to its suggestion — observed live on Azure, where
     * reactionsFound was 1 and collectedReactions 0.
     */
    describe('mapping a reaction back to its suggestion', () => {
        const prWithCommentId = (commentId: number) =>
            createSamplePullRequestWithSuggestions({
                suggestions: [
                    {
                        id: 'suggestion-001',
                        deliveryStatus: 'DELIVERED' as any,
                        comment: { id: commentId, pullRequestReviewId: null },
                    },
                ],
            });

        it('resolves when the adapter echoes the threadId (Azure)', async () => {
            pullRequestService.findPullRequestsWithDeliveredSuggestions.mockResolvedValue(
                [prWithCommentId(500)],
            );
            // Azure carries both, with different values
            codeManagementService.getPullRequestReviewComment.mockResolvedValue(
                [{ id: 999, threadId: 500, replies: [] }],
            );
            codeManagementService.countReactions.mockResolvedValue([
                createSampleReactionResult({ comment: { id: 500 } }),
            ]);

            const result = await useCase.execute(orgAndTeam, [42]);

            expect(result).toHaveLength(1);
            expect(result[0].suggestionId).toBe('suggestion-001');
        });

        it('resolves when the adapter echoes the comment id (GitHub)', async () => {
            pullRequestService.findPullRequestsWithDeliveredSuggestions.mockResolvedValue(
                [prWithCommentId(100)],
            );
            // GitHub comments carry neither threadId nor notes
            codeManagementService.getPullRequestReviewComment.mockResolvedValue(
                [createSampleComment({ id: 100 })],
            );
            codeManagementService.countReactions.mockResolvedValue([
                createSampleReactionResult({ comment: { id: 100 } }),
            ]);

            const result = await useCase.execute(orgAndTeam, [42]);

            expect(result).toHaveLength(1);
            expect(result[0].suggestionId).toBe('suggestion-001');
        });

        it('resolves when the adapter echoes a note id (GitLab)', async () => {
            pullRequestService.findPullRequestsWithDeliveredSuggestions.mockResolvedValue(
                [prWithCommentId(700)],
            );
            codeManagementService.getPullRequestReviewComment.mockResolvedValue(
                [{ id: 888, notes: [{ id: 700 }, { id: 701 }] }],
            );
            codeManagementService.countReactions.mockResolvedValue([
                createSampleReactionResult({ comment: { id: 701 } }),
            ]);

            const result = await useCase.execute(orgAndTeam, [42]);

            expect(result).toHaveLength(1);
            expect(result[0].suggestionId).toBe('suggestion-001');
        });

        it('does not let an alias steal a mapping another comment already owns', async () => {
            pullRequestService.findPullRequestsWithDeliveredSuggestions.mockResolvedValue(
                [
                    createSamplePullRequestWithSuggestions({
                        suggestions: [
                            {
                                id: 'suggestion-A',
                                deliveryStatus: 'DELIVERED' as any,
                                comment: { id: 10, pullRequestReviewId: null },
                            },
                            {
                                id: 'suggestion-B',
                                deliveryStatus: 'DELIVERED' as any,
                                comment: { id: 20, pullRequestReviewId: null },
                            },
                        ],
                    }),
                ],
            );

            // B's own id collides with A's threadId — A registered it first
            codeManagementService.getPullRequestReviewComment.mockResolvedValue(
                [
                    { id: 11, threadId: 10, notes: [{ id: 10 }] },
                    { id: 20, threadId: 20 },
                ],
            );
            codeManagementService.countReactions.mockResolvedValue([
                createSampleReactionResult({ comment: { id: 10 } }),
                createSampleReactionResult({ comment: { id: 20 } }),
            ]);

            const result = await useCase.execute(orgAndTeam, [42]);

            expect(result.map((r) => r.suggestionId).sort()).toEqual([
                'suggestion-A',
                'suggestion-B',
            ]);
        });
    });

    /**
     * A run that finds nothing used to look identical in the logs whether the
     * provider returned no comments at all, returned comments that matched no
     * suggestion, or matched them and found every count at zero. Three
     * different causes, one log line — which is exactly what blocked the live
     * debugging of a "synced nothing" report.
     */
    describe('why a run found nothing', () => {
        const runAndReadSummary = async () => {
            const logger = (useCase as any).logger;
            await useCase.execute(orgAndTeam, [42]);

            const summary = logger.log.mock.calls
                .map(([entry]: [any]) => entry)
                .find(
                    (entry: any) =>
                        entry.message === 'Reaction sync run finished',
                );

            return summary?.metadata;
        };

        beforeEach(() => {
            pullRequestService.findPullRequestsWithDeliveredSuggestions.mockResolvedValue(
                [createSamplePullRequestWithSuggestions()],
            );
        });

        it('distinguishes "the provider returned no comments"', async () => {
            codeManagementService.getPullRequestReviewComment.mockResolvedValue(
                [],
            );

            expect(await runAndReadSummary()).toMatchObject({
                commentsReturned: 0,
                commentsLinked: 0,
                reactionsFound: 0,
            });
        });

        it('distinguishes "comments came back but none matched a suggestion"', async () => {
            codeManagementService.getPullRequestReviewComment.mockResolvedValue(
                [
                    createSampleComment({ id: 9998 }),
                    createSampleComment({ id: 9999 }),
                ],
            );

            expect(await runAndReadSummary()).toMatchObject({
                commentsReturned: 2,
                commentsLinked: 0,
                reactionsFound: 0,
            });
            // The distinguishing signal: countReactions is never reached
            expect(codeManagementService.countReactions).not.toHaveBeenCalled();
        });

        it('distinguishes "they matched but nobody reacted"', async () => {
            codeManagementService.getPullRequestReviewComment.mockResolvedValue(
                [createSampleComment({ id: 100 })],
            );
            codeManagementService.countReactions.mockResolvedValue([]);

            expect(await runAndReadSummary()).toMatchObject({
                commentsReturned: 1,
                commentsLinked: 1,
                reactionsFound: 0,
            });
            expect(codeManagementService.countReactions).toHaveBeenCalled();
        });

        it('reports the counts of a run that did find reactions', async () => {
            codeManagementService.getPullRequestReviewComment.mockResolvedValue(
                [createSampleComment({ id: 100 })],
            );
            codeManagementService.countReactions.mockResolvedValue([
                createSampleReactionResult(),
            ]);

            expect(await runAndReadSummary()).toMatchObject({
                commentsReturned: 1,
                commentsLinked: 1,
                reactionsFound: 1,
                collectedReactions: 1,
            });
        });
    });

    describe('run time budget', () => {
        it('preserves provider results when the next repository lookup fails', async () => {
            const refs = ['repo-id-001', 'b', 'c', 'd'].map((repositoryId) => ({
                repositoryId,
                number: 42,
            }));
            const lookup =
                pullRequestService.findPullRequestsWithDeliveredSuggestions;
            const cause = new Error('Mongo query timed out');
            lookup
                .mockResolvedValueOnce([
                    createSamplePullRequestWithSuggestions(),
                ])
                .mockRejectedValueOnce(cause)
                .mockResolvedValueOnce([
                    createSamplePullRequestWithSuggestions({
                        _id: 'other',
                        repository: { id: 'c', name: 'third' },
                        suggestions: [
                            {
                                ...createSamplePullRequestWithSuggestions()
                                    .suggestions[0],
                                id: 'third-suggestion',
                            },
                        ],
                    }),
                ])
                .mockResolvedValueOnce([]);
            codeManagementService.getPullRequestReviewComment.mockResolvedValue(
                [createSampleComment({ id: 100 })],
            );
            codeManagementService.countReactions.mockResolvedValue([
                createSampleReactionResult(),
            ]);
            const failure = await useCase
                .execute(orgAndTeam, [42], refs)
                .catch((error) => error);
            expect(lookup.mock.calls.map((call) => call[3])).toStrictEqual([
                ...refs.map((ref) => [ref]),
            ]);
            expect(failure).toBeInstanceOf(ReactionSyncDeadlineError);
            expect(failure.cause).toBe(cause);
            expect(failure.batchSize).toBe(4);
            expect(failure.unreadRefs).toStrictEqual([refs[1]]);
            expect(
                failure.partialReactions.map(
                    (r: { suggestionId: string }) => r.suggestionId,
                ),
            ).toStrictEqual(['suggestion-001', 'third-suggestion']);
        });

        it('aborts a stalled aggregate and keeps its entire batch for retry', async () => {
            const refs = [{ repositoryId: 'repo', number: 1 }];
            const lookup =
                pullRequestService.findPullRequestsWithDeliveredSuggestions;
            lookup.mockReturnValueOnce(new Promise(() => {}));
            const controller = new AbortController();
            const timeout = jest
                .spyOn(AbortSignal, 'timeout')
                .mockReturnValueOnce(controller.signal);
            try {
                const run = useCase.execute(orgAndTeam, [1], refs);
                controller.abort();
                const failure = await run.catch((error) => error);
                expect(failure).toBeInstanceOf(ReactionSyncDeadlineError);
                expect(failure.batchSize).toBe(1);
                expect(failure.unreadRefs).toStrictEqual(refs);
                expect(failure.partialReactions).toStrictEqual([]);
                expect(lookup.mock.calls[0][5]).toBe(controller.signal);
            } finally {
                timeout.mockRestore();
            }
        });

        it('keeps the unread tail when aggregation reaches the deadline', async () => {
            const refs = Array.from({ length: 55 }, (_, i) => ({
                repositoryId: 'repo',
                number: i + 1,
            }));
            const clock = jest.spyOn(Date, 'now').mockReturnValue(1000);
            try {
                pullRequestService.findPullRequestsWithDeliveredSuggestions.mockImplementationOnce(
                    async () => {
                        clock.mockReturnValue(240001);
                        return [];
                    },
                );
                const failure = await useCase
                    .execute(
                        orgAndTeam,
                        refs.map((ref) => ref.number),
                        refs,
                        240000,
                    )
                    .catch((error) => error);
                expect(failure).toBeInstanceOf(ReactionSyncDeadlineError);
                expect(failure.batchSize).toBe(55);
                expect(failure.unreadRefs).toStrictEqual(refs.slice(50));
                expect(failure.partialReactions).toStrictEqual([]);
                expect(
                    pullRequestService.findPullRequestsWithDeliveredSuggestions,
                ).toHaveBeenCalledTimes(1);
            } finally {
                clock.mockRestore();
            }
        });

        it('resumes unread PRs at the original deadline after 70 seconds of preparation', async () => {
            const prs = Array.from({ length: 30 }, (_, i) =>
                createSamplePullRequestWithSuggestions({
                    _id: `pr-${i}`,
                    number: i + 1,
                }),
            );
            pullRequestService.findPullRequestsWithDeliveredSuggestions.mockResolvedValue(
                prs,
            );

            const clock = jest.spyOn(Date, 'now').mockReturnValue(70000);
            try {
                codeManagementService.getPullRequestReviewComment.mockResolvedValue(
                    [createSampleComment({ id: 100 })],
                );
                codeManagementService.countReactions.mockImplementation(
                    async () => {
                        // Let exactly one count finish before the remaining budget expires.
                        clock.mockReturnValue(240001);
                        return [createSampleReactionResult()];
                    },
                );
                const error = await useCase
                    .execute(
                        orgAndTeam,
                        prs.map((pr) => pr.number),
                        undefined,
                        240000,
                    )
                    .catch((e) => e);
                expect(error).toBeInstanceOf(ReactionSyncDeadlineError);
                expect(error.batchSize).toBe(prs.length);
                expect(
                    (error as ReactionSyncDeadlineError).unreadRefs
                        .map((ref) => ref.number)
                        .sort((a, b) => a - b),
                ).toEqual(prs.slice(1).map((pr) => pr.number));
                const result = (error as ReactionSyncDeadlineError)
                    .partialReactions;
                expect(
                    codeManagementService.getPullRequestReviewComment,
                ).toHaveBeenCalledTimes(10);
                expect(
                    codeManagementService.countReactions,
                ).toHaveBeenCalledTimes(1);
                expect(
                    codeManagementService.countReactions.mock.calls[0][0].signal
                        .aborted,
                ).toBe(false);
                expect(result.map((r) => r.suggestionId)).toEqual([
                    'suggestion-001',
                ]);
            } finally {
                clock.mockRestore();
            }
        });
    });
});
