import { Test, TestingModule } from '@nestjs/testing';
import { frozenContext } from '../../../../test/fixtures/frozen-pipeline-context';
import { CreateFileCommentsStage } from './create-file-comments.stage';
import { COMMENT_MANAGER_SERVICE_TOKEN } from '@libs/code-review/domain/contracts/CommentManagerService.contract';
import { SUGGESTION_SERVICE_TOKEN } from '@libs/code-review/domain/contracts/SuggestionService.contract';
import { PULL_REQUEST_MANAGER_SERVICE_TOKEN } from '@libs/code-review/domain/contracts/PullRequestManagerService.contract';
import { PULL_REQUESTS_SERVICE_TOKEN } from '@libs/platformData/domain/pullRequests/contracts/pullRequests.service.contracts';
import { CodeReviewPipelineContext } from '../context/code-review-pipeline.context';

/**
 * Regression coverage for the silent data-loss bug where the stage took the
 * "no valid suggestions" branch and only persisted the PR if there were
 * discarded suggestions. PRs with nothing to comment on (validSuggestions=0
 * and discardedSuggestions=0) used to land in Mongo with files: [].
 *
 * The fix removed the `if (discardedSuggestions.length > 0)` gate so the
 * save runs whenever validSuggestions is empty, regardless of discarded.
 */
describe('CreateFileCommentsStage — empty-suggestions persistence', () => {
    let stage: CreateFileCommentsStage;
    let mockCommentManagerService: any;
    let mockPullRequestService: any;
    let mockSuggestionService: any;
    let mockPullRequestManager: any;

    // Frozen by DEFAULT: that is the shape production hands every stage after
    // the first produce(). See test/fixtures/frozen-pipeline-context.ts.
    const baseContext = (overrides: Partial<CodeReviewPipelineContext> = {}) =>
        frozenContext({
            organizationAndTeamData: {
                organizationId: 'org-A',
                teamId: 'team-1',
            },
            pullRequest: { number: 99 },
            repository: { id: 'repo-1', name: 'cal.com' },
            platformType: 'GITHUB',
            changedFiles: [
                {
                    filename: 'src/foo.ts',
                    additions: 1,
                    deletions: 0,
                    changes: 1,
                },
            ],
            validSuggestions: [],
            discardedSuggestions: [],
            prAllCommits: [{ sha: 'commit-1' }],
            fileMetadata: new Map(),
            ...overrides,
        }) as any as CodeReviewPipelineContext;

    beforeEach(async () => {
        mockCommentManagerService = {};
        let nextId = 0;
        mockPullRequestService = {
            aggregateAndSaveDataStructure: jest.fn().mockResolvedValue(null),
            newSuggestionId: jest.fn(() => `new-${++nextId}`),
        };
        mockSuggestionService = {
            resolveImplementedSuggestionsOnPlatform: jest
                .fn()
                .mockResolvedValue(undefined),
            verifyIfSuggestionsWereSent: jest.fn().mockResolvedValue([]),
            extractRepriorizedSuggestions: jest.fn().mockReturnValue({
                repriorizedSuggestions: [],
                filteredDiscardedSuggestions: [],
            }),
        };

        mockPullRequestManager = {
            getChangedFilesMetadata: jest.fn().mockResolvedValue([]),
        };

        const module: TestingModule = await Test.createTestingModule({
            providers: [
                CreateFileCommentsStage,
                {
                    provide: PULL_REQUEST_MANAGER_SERVICE_TOKEN,
                    useValue: mockPullRequestManager,
                },
                {
                    provide: COMMENT_MANAGER_SERVICE_TOKEN,
                    useValue: mockCommentManagerService,
                },
                {
                    provide: PULL_REQUESTS_SERVICE_TOKEN,
                    useValue: mockPullRequestService,
                },
                {
                    provide: SUGGESTION_SERVICE_TOKEN,
                    useValue: mockSuggestionService,
                },
            ],
        }).compile();

        stage = module.get<CreateFileCommentsStage>(CreateFileCommentsStage);
    });

    it('stamps each saved suggestion with the execution that produced it (#2412)', async () => {
        const ctx = baseContext({
            validSuggestions: [],
            discardedSuggestions: [{ id: 'd1', relevantFile: 'src/foo.ts' }],
            pipelineMetadata: { lastExecution: { uuid: 'exec-1' } },
        } as any);
        mockSuggestionService.extractRepriorizedSuggestions.mockReturnValue({
            repriorizedSuggestions: [],
            filteredDiscardedSuggestions: [
                { id: 'd1', relevantFile: 'src/foo.ts' },
            ],
        });

        await stage.execute(ctx);

        const callArgs =
            mockPullRequestService.aggregateAndSaveDataStructure.mock.calls[0];
        expect(callArgs[4]).toEqual([
            { id: 'd1', relevantFile: 'src/foo.ts', executionId: 'exec-1' },
        ]);
    });

    it.each([
        [null, false],
        [{ uuid: 'pr-1' }, true],
    ])(
        'records whether the save stored the findings (save returned %j)',
        async (saved, expected) => {
            mockPullRequestService.aggregateAndSaveDataStructure.mockResolvedValue(
                saved,
            );
            const result = await stage.execute(
                baseContext({ validSuggestions: [] } as any),
            );
            expect(result.fileSuggestionsSaved).toBe(expected);
        },
    );

    it('records the findings as not stored when a file write was rejected', async () => {
        mockPullRequestService.aggregateAndSaveDataStructure.mockImplementation(
            async (...args: any[]) => {
                args[9]?.onWriteErrors?.(1);
                return { uuid: 'pr-1' };
            },
        );
        const result = await stage.execute(
            baseContext({ validSuggestions: [] } as any),
        );
        expect(result.fileSuggestionsSaved).toBe(false);
    });

    it('persists changedFiles even when there are no valid AND no discarded suggestions', async () => {
        // The bug: this exact combination (both arrays empty) used to skip
        // the save call entirely and leave files: [] in the document.
        // baseContext() is Immer-frozen, so this also guards c886e369a (a
        // direct write to the frozen pullRequest threw before the save).
        const ctx = baseContext({
            validSuggestions: [],
            discardedSuggestions: [],
        } as any);

        const result = await stage.execute(ctx);

        expect(
            mockPullRequestService.aggregateAndSaveDataStructure,
        ).toHaveBeenCalledTimes(1);

        const callArgs =
            mockPullRequestService.aggregateAndSaveDataStructure.mock.calls[0];
        // Signature: (pullRequest, repository, enrichedFiles, prioritized,
        //            unused, platformType, organizationAndTeamData, commits,
        //            prLevelSuggestions, options)
        const enrichedFiles = callArgs[2];
        const orgAndTeam = callArgs[6];

        expect(callArgs[0].number).toBe(99);
        expect(enrichedFiles).toHaveLength(1);
        expect(enrichedFiles[0].filename).toBe('src/foo.ts');
        expect(orgAndTeam.organizationId).toBe('org-A');
        // The pull request here is the one the review started with: the save
        // keeps a close or merge stored while it ran.
        expect(callArgs[9]).toEqual(
            expect.objectContaining({ keepStoredState: true }),
        );

        // An empty (not missing) lineComments is what lets
        // RequestChangesOrApproveStage approve a clean PR.
        expect(result.lineComments).toEqual([]);
        // Comments on suggestions implemented since the last run are
        // resolved on every review, even one with nothing new to post.
        expect(
            mockSuggestionService.resolveImplementedSuggestionsOnPlatform,
        ).toHaveBeenCalledWith(
            expect.objectContaining({
                organizationAndTeamData: expect.objectContaining({
                    organizationId: 'org-A',
                }),
                prNumber: 99,
            }),
        );
    });

    it('records on the PR whether the review ran in heavy mode', async () => {
        // The context is Immer-frozen, so the stage must copy the PR to stamp
        // the flag, never assign to it.
        await stage.execute(baseContext({ heavy: true } as any));
        await stage.execute(baseContext());

        const saved =
            mockPullRequestService.aggregateAndSaveDataStructure.mock.calls.map(
                (c) => c[0],
            );
        expect(saved[0].heavy).toBe(true);
        // A normal review clears the badge a heavy one left.
        expect(saved[1].heavy).toBe(false);
    });

    it('records the reviewed head as analyzed, not whichever commit sorts last (#2037)', async () => {
        // Rebased commits share one committer date, so a date-sorted list can
        // end on the oldest commit. Bitbucket's head sha is 12 characters.
        const head = 'abcdef123456' + '0'.repeat(28);
        const ctx = baseContext({
            pullRequest: { number: 99, head: { sha: 'abcdef123456' } },
            prAllCommits: [{ sha: head }, { sha: 'oldest' }],
        } as any);

        const result = await stage.execute(ctx);

        expect(result.lastAnalyzedCommit).toEqual({ sha: head });
    });

    it('falls back to the last listed commit when the head is not in the list', async () => {
        const ctx = baseContext({
            pullRequest: { number: 99, head: { sha: 'gone-by-force-push' } },
            prAllCommits: [{ sha: 'commit-1' }, { sha: 'commit-2' }],
        } as any);

        const result = await stage.execute(ctx);

        expect(result.lastAnalyzedCommit).toEqual({ sha: 'commit-2' });
    });

    it('aborts early (no save) when there are no commits', async () => {
        // The early-return on missing commits predates the fix and must
        // still hold — otherwise we would call aggregateAndSave with stale
        // commit context.
        const ctx = baseContext({ prAllCommits: [] } as any);

        await stage.execute(ctx);

        expect(
            mockPullRequestService.aggregateAndSaveDataStructure,
        ).not.toHaveBeenCalled();
    });
    it('records missing prompt delivery as partial while preserving frozen input', async () => {
        const error = new Error('reply failed');
        mockCommentManagerService.createLineComments = jest.fn(
            async (...args: unknown[]) => {
                (args[8] as (error: Error) => void)(error);
                return { commentResults: [], lastAnalyzedCommit: 'abc' };
            },
        );
        const ctx = baseContext({
            errors: [],
            codeReviewConfig: {} as never,
            validSuggestions: [
                {
                    relevantFile: 'src/foo.ts',
                    relevantLinesStart: 1,
                    relevantLinesEnd: 1,
                    suggestionContent: 'Guard null.',
                    severity: 'high',
                    label: 'bug',
                },
            ] as never,
        });
        const out = await stage.execute(ctx);
        expect(ctx.errors).toEqual([]);
        expect(out.errors).toEqual([
            expect.objectContaining({
                severity: 'partial',
                substage: 'bitbucket-prompt-reply',
                error,
            }),
        ]);
        expect(out.lastAnalyzedCommit).toBe('abc');
    });

    // A change request is recorded over these ids after the comments are
    // posted, so the posted suggestion must already carry the id it is
    // stored under.
    it('gives every suggestion its id before posting, the same one it is stored under', async () => {
        mockCommentManagerService.createLineComments = jest
            .fn()
            .mockResolvedValue({
                commentResults: [],
                lastAnalyzedCommit: 'abc',
            });
        const ctx = baseContext({
            codeReviewConfig: {} as never,
            validSuggestions: [
                { relevantFile: 'src/foo.ts', severity: 'critical' },
                { id: 'kept', relevantFile: 'src/foo.ts', severity: 'high' },
            ] as never,
            discardedSuggestions: [
                {
                    relevantFile: 'src/foo.ts',
                    severity: 'low',
                    priorityStatus: 'discarded-by-quantity',
                },
            ] as never,
        });

        await stage.execute(ctx);

        const saved =
            mockSuggestionService.verifyIfSuggestionsWereSent.mock.calls[0][2];
        expect(saved.map((s: { id: string }) => s.id)).toEqual([
            'new-1',
            'kept',
        ]);
        const posted =
            mockCommentManagerService.createLineComments.mock.calls[0][3];
        expect(
            posted.map((c: { suggestion: { id: string } }) => c.suggestion.id),
        ).toEqual(['new-1', 'kept']);
        const fallbacks =
            mockCommentManagerService.createLineComments.mock.calls[0][6];
        expect(fallbacks.low.map((s: { id: string }) => s.id)).toEqual([
            'new-2',
        ]);
    });
    // A severity named like an Object.prototype key used to rank as NaN,
    // which left the sort in insertion order.
    it('ranks a severity named like a prototype key below a critical one', async () => {
        mockCommentManagerService.createLineComments = jest
            .fn()
            .mockResolvedValue({
                commentResults: [],
                lastAnalyzedCommit: 'abc',
            });
        const ctx = baseContext({
            codeReviewConfig: {} as never,
            validSuggestions: [
                {
                    id: 'odd',
                    relevantFile: 'src/foo.ts',
                    severity: 'constructor',
                },
                {
                    id: 'crit',
                    relevantFile: 'src/foo.ts',
                    severity: 'critical',
                },
            ] as never,
        });

        await stage.execute(ctx);

        const sorted =
            mockSuggestionService.verifyIfSuggestionsWereSent.mock.calls[0][2];
        expect(sorted.map((s: { id: string }) => s.id)).toEqual([
            'crit',
            'odd',
        ]);
    });

    describe('GitLab range highlight (#2157)', () => {
        const patch = [
            '@@ -4,8 +4,11 @@',
            ' [*]',
            ' indent_style = space',
            ' indent_size = 4',
            '-end_of_line = lf',
            ' charset = utf-8',
            '+max_line_length = 100',
            '+# added 1',
            '+# added 2',
            '+# added 3',
            ' trim_trailing_whitespace = true',
        ].join('\n');

        const postedFor = async (
            platformType: string,
            lines: { relevantLinesStart: number; relevantLinesEnd: number },
            fullPrFiles: unknown = [{ filename: '.editorconfig', patch }],
        ) => {
            const createLineComments = jest.fn().mockResolvedValue({
                lastAnalyzedCommit: null,
                commentResults: [],
            });
            mockCommentManagerService.createLineComments = createLineComments;

            await (stage as any).createLineComments(
                { organizationId: 'org-A', teamId: 'team-1' },
                { number: 99 },
                [{ id: 's1', relevantFile: '.editorconfig', ...lines }],
                { id: 'repo-1', name: 'r' },
                {},
                null,
                true,
                undefined,
                [],
                [{ filename: '.editorconfig', patch }],
                platformType,
                undefined,
                undefined,
                fullPrFiles,
            );

            return createLineComments.mock.calls[0][3][0];
        };

        it('hands GitLab the ends of the range, so the note highlights the defect inside it', async () => {
            const comment = await postedFor('GITLAB', {
                relevantLinesStart: 8,
                relevantLinesEnd: 10,
            });

            expect(comment.start_line).toBe(8);
            expect(comment.line).toBe(10);
            expect(comment.gitlabRange).toEqual({
                start: { line: 8, oldLine: 9, added: true },
                end: { line: 10, oldLine: 9, added: true },
            });
        });

        it('sends no range for a single line', async () => {
            const comment = await postedFor('GITLAB', {
                relevantLinesStart: 9,
                relevantLinesEnd: 9,
            });

            expect(comment.gitlabRange).toBeUndefined();
        });

        it('leaves other providers without it', async () => {
            const comment = await postedFor('GITHUB', {
                relevantLinesStart: 8,
                relevantLinesEnd: 10,
            });

            expect(comment.gitlabRange).toBeUndefined();
        });

        it('sends no range on an incremental review without the full diff', async () => {
            const comment = await postedFor(
                'GITLAB',
                { relevantLinesStart: 8, relevantLinesEnd: 10 },
                null,
            );

            expect(comment.start_line).toBe(8);
            expect(comment.line).toBe(10);
            expect(comment.gitlabRange).toBeUndefined();
        });

        it("counts old lines on the merge request's diff, not the incremental one", async () => {
            const fullPatch = patch.replace(
                '@@ -4,8 +4,11 @@',
                '@@ -40,8 +4,11 @@',
            );
            const comment = await postedFor(
                'GITLAB',
                { relevantLinesStart: 8, relevantLinesEnd: 10 },
                [{ filename: '.editorconfig', patch: fullPatch }],
            );

            expect(comment.gitlabRange.start.oldLine).toBe(45);
        });

        describe('full diff on an incremental review', () => {
            const multi = [{ relevantLinesStart: 8, relevantLinesEnd: 10 }];
            const single = [{ relevantLinesStart: 9, relevantLinesEnd: 9 }];
            const ask = (
                platformType: string,
                lines: Array<Record<string, number>>,
                overrides: Record<string, unknown> = {},
            ) =>
                (stage as any).fullDiffForGitlabRanges(
                    {
                        platformType,
                        organizationAndTeamData: { organizationId: 'org-A' },
                        repository: { id: 'repo-1' },
                        pullRequest: { number: 99 },
                        ...overrides,
                    },
                    lines.map((l) => ({ relevantFile: 'a.ts', ...l })),
                );

            it('reads the merge request diff once when a GitLab note spans lines', async () => {
                const full = [{ filename: 'a.ts', patch }];
                mockPullRequestManager.getChangedFilesMetadata.mockResolvedValue(
                    full,
                );

                await expect(ask('GITLAB', multi)).resolves.toBe(full);
                expect(
                    mockPullRequestManager.getChangedFilesMetadata,
                ).toHaveBeenCalledTimes(1);
                expect(
                    mockPullRequestManager.getChangedFilesMetadata.mock
                        .calls[0],
                ).toHaveLength(3);
            });

            it('does not read it when the context already has it', async () => {
                const have = [{ filename: 'a.ts', patch }];
                await expect(
                    ask('GITLAB', multi, { fullPrFiles: have }),
                ).resolves.toBe(have);
                expect(
                    mockPullRequestManager.getChangedFilesMetadata,
                ).not.toHaveBeenCalled();
            });

            it.each([
                ['single-line notes', 'GITLAB', single],
                ['other providers', 'GITHUB', multi],
            ])('does not read it for %s', async (_n, platform, lines) => {
                await expect(ask(platform, lines)).resolves.toBeUndefined();
                expect(
                    mockPullRequestManager.getChangedFilesMetadata,
                ).not.toHaveBeenCalled();
            });

            it('keeps the single line when the diff cannot be read', async () => {
                mockPullRequestManager.getChangedFilesMetadata.mockRejectedValue(
                    new Error('boom'),
                );
                await expect(ask('GITLAB', multi)).resolves.toBeUndefined();
            });
        });
    });
});
