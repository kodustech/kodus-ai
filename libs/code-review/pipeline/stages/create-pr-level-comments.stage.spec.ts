import { frozenContext } from '../../../../test/fixtures/frozen-pipeline-context';
import { CreatePrLevelCommentsStage } from './create-pr-level-comments.stage';
import { CodeReviewPipelineContext } from '../context/code-review-pipeline.context';

/**
 * Input-contract spec for the PR-level comment stage: it must guard on the
 * context it needs, combine PR-level suggestions from BOTH sources, hand the
 * comment manager the exact shape it expects, and — critically — degrade
 * without throwing when comment delivery fails (a failed GitHub call must not
 * take down the pipeline or persist phantom comments).
 */
describe('CreatePrLevelCommentsStage — input contract', () => {
    let commentManagerService: { createPrLevelReviewComments: jest.Mock };
    let suggestionService: {
        transformCommentResultsToPrLevelSuggestions: jest.Mock;
    };
    let pullRequestsService: { addPrLevelSuggestions: jest.Mock };
    let stage: CreatePrLevelCommentsStage;

    const ORG = { organizationId: 'org-1', teamId: 'team-1' };

    const buildContext = (
        overrides: Partial<CodeReviewPipelineContext> = {},
    ): CodeReviewPipelineContext =>
        ({
            organizationAndTeamData: ORG,
            pullRequest: { number: 42 },
            repository: { name: 'repo', id: 'r1', language: 'TypeScript' },
            validSuggestionsByPR: [],
            businessLogicResults: [],
            codeReviewConfig: {},
            pullRequestMessagesConfig: {},
            ...overrides,
        }) as unknown as CodeReviewPipelineContext;

    const run = (ctx: CodeReviewPipelineContext) =>
        (stage as any).executeStage(ctx);

    beforeEach(() => {
        commentManagerService = {
            createPrLevelReviewComments: jest.fn().mockResolvedValue({
                commentResults: [],
            }),
        };
        suggestionService = {
            transformCommentResultsToPrLevelSuggestions: jest
                .fn()
                .mockReturnValue([]),
        };
        pullRequestsService = { addPrLevelSuggestions: jest.fn() };
        stage = new CreatePrLevelCommentsStage(
            commentManagerService as any,
            suggestionService as any,
            pullRequestsService as any,
        );
        (stage as any).logger = {
            log: jest.fn(),
            warn: jest.fn(),
            error: jest.fn(),
        };
    });

    it.each([
        ['organizationAndTeamData', { organizationAndTeamData: undefined }],
        ['pullRequest.number', { pullRequest: {} }],
        ['repository id/name', { repository: { name: 'repo' } }],
    ])(
        'returns the context untouched and posts nothing when %s is missing',
        async (_l, patch) => {
            const ctx = buildContext({
                validSuggestionsByPR: [{ id: 's1' }],
            } as any);
            Object.assign(ctx, patch);

            const out = await run(ctx);

            expect(out).toBe(ctx);
            expect(
                commentManagerService.createPrLevelReviewComments,
            ).not.toHaveBeenCalled();
        },
    );

    it('does nothing when there are no PR-level suggestions from either source', async () => {
        await run(buildContext());
        expect(
            commentManagerService.createPrLevelReviewComments,
        ).not.toHaveBeenCalled();
    });

    it('combines validSuggestionsByPR AND businessLogicResults, and passes the repo shape the manager expects', async () => {
        await run(
            buildContext({
                validSuggestionsByPR: [{ id: 'a' }],
                businessLogicResults: [{ id: 'b' }],
                platformType: 'BITBUCKET',
            } as any),
        );

        expect(
            commentManagerService.createPrLevelReviewComments,
        ).toHaveBeenCalledWith(
            ORG,
            42,
            { name: 'repo', id: 'r1', language: 'TypeScript' },
            [{ id: 'a' }, { id: 'b' }], // both sources merged
            undefined, // languageResultPrompt (unset in this context)
            undefined, // suggestionCopyPrompt (unset in this context)
            'BITBUCKET', // platformType, so Bitbucket can reply with the prompt
            expect.any(Function),
        );
    });

    it('transforms and persists the delivered comments', async () => {
        commentManagerService.createPrLevelReviewComments.mockResolvedValue({
            commentResults: [{ deliveryStatus: 'sent', id: 'c1' }],
        });
        suggestionService.transformCommentResultsToPrLevelSuggestions.mockReturnValue(
            [{ id: 'x' }],
        );

        await run(buildContext({ validSuggestionsByPR: [{ id: 'a' }] } as any));

        expect(
            suggestionService.transformCommentResultsToPrLevelSuggestions,
        ).toHaveBeenCalledWith([{ deliveryStatus: 'sent', id: 'c1' }]);
        expect(pullRequestsService.addPrLevelSuggestions).toHaveBeenCalledWith(
            42,
            'r1',
            'repo',
            [{ id: 'x' }],
            ORG,
        );
    });

    it('records that nothing was left to store when there are no PR-level suggestions', async () => {
        const result = await run(buildContext());
        expect(result.prLevelSuggestionsSaved).toBe(true);
    });

    it.each([
        [null, false],
        [{ uuid: 'pr-1' }, true],
    ])(
        'records whether the save stored the findings (save returned %j)',
        async (saved, expected) => {
            commentManagerService.createPrLevelReviewComments.mockResolvedValue(
                { commentResults: [{ deliveryStatus: 'sent', id: 'c1' }] },
            );
            suggestionService.transformCommentResultsToPrLevelSuggestions.mockReturnValue(
                [{ id: 'x' }],
            );
            pullRequestsService.addPrLevelSuggestions.mockResolvedValue(saved);

            const result = await run(
                buildContext({ validSuggestionsByPR: [{ id: 'a' }] } as any),
            );

            expect(result.prLevelSuggestionsSaved).toBe(expected);
        },
    );

    it('stamps each saved suggestion with the execution that produced it (#2412)', async () => {
        commentManagerService.createPrLevelReviewComments.mockResolvedValue({
            commentResults: [{ deliveryStatus: 'sent', id: 'c1' }],
        });
        suggestionService.transformCommentResultsToPrLevelSuggestions.mockReturnValue(
            [{ id: 'x' }],
        );

        await run(
            buildContext({
                validSuggestionsByPR: [{ id: 'a' }],
                pipelineMetadata: { lastExecution: { uuid: 'exec-1' } },
            } as any),
        );

        expect(
            pullRequestsService.addPrLevelSuggestions.mock.calls[0][3],
        ).toEqual([{ id: 'x', executionId: 'exec-1' }]);
    });

    it('is fail-safe: a failed comment call does not throw, saves every suggestion as not delivered, and reports no comment', async () => {
        commentManagerService.createPrLevelReviewComments.mockRejectedValue(
            new Error('GitHub 503'),
        );
        suggestionService.transformCommentResultsToPrLevelSuggestions.mockImplementation(
            (results: any[]) =>
                results.map((r) => ({
                    id: r.comment.suggestion.id,
                    deliveryStatus: r.deliveryStatus,
                })),
        );

        const out = await run(
            buildContext({
                validSuggestionsByPR: [{ id: 'a', label: 'kody_rules' }],
                pipelineMetadata: { lastExecution: { uuid: 'exec-1' } },
            } as any),
        );

        // A retry must not reuse Kody Rules whose comments never went out
        // (#2412).
        expect(
            suggestionService.transformCommentResultsToPrLevelSuggestions,
        ).toHaveBeenCalledWith([
            {
                comment: {
                    type: 'pr_level',
                    suggestion: { id: 'a', label: 'kody_rules' },
                },
                deliveryStatus: 'failed',
            },
        ]);
        expect(
            pullRequestsService.addPrLevelSuggestions.mock.calls[0][3],
        ).toEqual([
            { id: 'a', deliveryStatus: 'failed', executionId: 'exec-1' },
        ]);
        // Approval reads these: nothing was posted.
        expect(out.prLevelCommentResults ?? []).toEqual([]);
    });
    it('records missing prompt delivery as partial without mutating frozen context', async () => {
        const error = new Error('reply failed');
        commentManagerService.createPrLevelReviewComments.mockImplementation(
            async (...args: unknown[]) => {
                (args[7] as (error: Error) => void)(error);
                return { commentResults: [] };
            },
        );
        const ctx = frozenContext(
            buildContext({
                validSuggestionsByPR: [{ id: 's1' }] as never,
                errors: [],
            }),
        );
        const out = await run(ctx);
        expect(ctx.errors).toEqual([]);
        expect(out.errors).toEqual([
            expect.objectContaining({
                severity: 'partial',
                substage: 'bitbucket-prompt-reply',
                error,
            }),
        ]);
    });
});
