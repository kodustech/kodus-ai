import { frozenContext } from '../../../../test/fixtures/frozen-pipeline-context';
import { UpdateCommentsAndGenerateSummaryStage } from './finish-comments.stage';
import { describePipelineError } from '@libs/code-review/utils/describe-pipeline-error';
import {
    attachClassification,
    classifyLLMError,
} from '@libs/llm/error-classifier';

/** A failed model call as generateSummaryPR throws it: classified. */
const modelFailure = (error: Error) =>
    attachClassification(error, classifyLLMError(error));
import { PullRequestMessageStatus } from '@libs/core/infrastructure/config/types/general/pullRequestMessages.type';

/**
 * Guards the stage→commentManager seam that feeds the @agentPrompt
 * block: executeStage must forward `context.lineComments` as the (positional,
 * optional) lineComments argument to processEndReviewMessageTemplate. Reordering
 * or dropping that trailing arg wouldn't trip a typecheck — the class of silent
 * break that only an end-to-end assertion catches.
 */
describe('UpdateCommentsAndGenerateSummaryStage - lineComments forwarding', () => {
    const makeStage = () => {
        const commentManagerService = {
            processEndReviewMessageTemplate: jest
                .fn()
                .mockResolvedValue('rendered body'),
            updateOverallComment: jest.fn().mockResolvedValue(undefined),
            createComment: jest.fn().mockResolvedValue(undefined),
            postApprovalReason: jest.fn().mockResolvedValue(undefined),
        } as any;
        const stage = new UpdateCommentsAndGenerateSummaryStage(
            commentManagerService,
            {} as any, // pullRequestManagerService — unused when summary is off
            {
                execute: jest.fn().mockResolvedValue({
                    action: 'skipped',
                    reason: 'no-decisions',
                }),
            } as any, // postTracePrCommentUseCase
            {} as any, // codeManagementService — unused when summary is off
        );
        return { stage, commentManagerService };
    };

    const lineComments = [
        {
            comment: {
                path: 'src/x.ts',
                line: 4,
                body: {},
                suggestion: { llmPrompt: 'Fix it', improvedCode: '' },
            },
            deliveryStatus: 'sent',
        },
    ];

    // Frozen by DEFAULT — the shape production hands this stage. This spec's
    // own subject once threw INSIDE its catch because `context.errors.push()`
    // hit the freeze (#1548). See test/fixtures/frozen-pipeline-context.ts.
    const baseContext = (over: Record<string, unknown> = {}) =>
        frozenContext({
            lastExecution: undefined,
            errors: [],
            // No summary config → shouldGenerateOrUpdateSummary is false, so the
            // heavy generateSummaryPR branch is skipped entirely.
            codeReviewConfig: { languageResultPrompt: 'en-US' },
            repository: { id: 'r' },
            pullRequest: { number: 7 },
            organizationAndTeamData: { organizationId: 'o', teamId: 't' },
            platformType: undefined,
            initialCommentData: { commentId: 1, noteId: 2, threadId: 3 },
            changedFiles: [],
            lineComments,
            // Both messages ACTIVE → the branch that calls
            // processEndReviewMessageTemplate.
            pullRequestMessagesConfig: {
                startReviewMessage: {
                    status: PullRequestMessageStatus.ACTIVE,
                    content: 'Review started',
                },
                endReviewMessage: {
                    status: PullRequestMessageStatus.ACTIVE,
                    content: 'Done!\n\n@agentPrompt',
                },
            },
            ...over,
        }) as any;

    it('forwards context.lineComments as the trailing arg to processEndReviewMessageTemplate', async () => {
        const { stage, commentManagerService } = makeStage();
        const context = baseContext();

        await (stage as any).executeStage(context);

        expect(
            commentManagerService.processEndReviewMessageTemplate,
        ).toHaveBeenCalledTimes(1);
        expect(
            commentManagerService.processEndReviewMessageTemplate,
        ).toHaveBeenCalledWith(
            'Done!\n\n@agentPrompt',
            context.changedFiles,
            context.organizationAndTeamData,
            7,
            context.codeReviewConfig,
            'en-US',
            undefined,
            lineComments,
        );
    });

    // The start comment was refused, so there are no ids to edit. Reading them
    // anyway threw, and the PR never got the result of the review.
    it.each([
        ['a custom end message', {}],
        [
            'the default end message',
            {
                pullRequestMessagesConfig: {
                    startReviewMessage: {
                        status: PullRequestMessageStatus.ACTIVE,
                        content: 'Review started',
                    },
                },
            },
        ],
    ])('publishes %s when the start comment is missing', async (_, over) => {
        const { stage, commentManagerService } = makeStage();

        await (stage as any).executeStage(
            baseContext({ initialCommentData: undefined, ...over }),
        );

        expect(
            commentManagerService.updateOverallComment,
        ).toHaveBeenCalledTimes(1);
        const [, , , commentId, noteId] =
            commentManagerService.updateOverallComment.mock.calls[0];
        expect([commentId, noteId]).toEqual([undefined, undefined]);
    });

    const startCommentError = {
        stage: 'InitialCommentStage',
        severity: 'partial',
        error: new Error('Could not create initial review status for PR#7'),
    };
    const endMessage = {
        status: PullRequestMessageStatus.ACTIVE,
        content: 'Done!',
    };

    it.each([
        ['no messages configured', null],
        ['only an end message configured', { endReviewMessage: endMessage }],
    ])(
        'publishes the result when the start comment failed with %s',
        async (_, pullRequestMessagesConfig) => {
            const { stage, commentManagerService } = makeStage();

            const result = await (stage as any).executeStage(
                baseContext({
                    initialCommentData: undefined,
                    errors: [startCommentError],
                    pullRequestMessagesConfig,
                }),
            );

            expect(
                commentManagerService.updateOverallComment,
            ).toHaveBeenCalledTimes(1);
            expect(commentManagerService.createComment).not.toHaveBeenCalled();
            // reviewFailed and reviewHasPartialErrors: the comment is the
            // proof that nothing is missing.
            const args =
                commentManagerService.updateOverallComment.mock.calls[0];
            expect([args[10], args[12]]).toEqual([false, false]);
            expect(result.errors).toEqual([]);
        },
    );

    it('keeps where the new result comment is, for the next run to reuse', async () => {
        const { stage, commentManagerService } = makeStage();
        const ids = { commentId: 9, noteId: 9, threadId: null };
        commentManagerService.updateOverallComment.mockResolvedValue(ids);

        const result = await (stage as any).executeStage(
            baseContext({
                initialCommentData: undefined,
                errors: [startCommentError],
                pullRequestMessagesConfig: {
                    endReviewMessage: endMessage,
                    globalSettings: { hideComments: true },
                },
            }),
        );

        expect(result.initialCommentData).toEqual(ids);
        const args = commentManagerService.updateOverallComment.mock.calls[0];
        expect(args[args.length - 1]).toBe(true);
    });

    // The team asked for no result comment, so none is missing: the findings
    // are on the PR and the next push must stay incremental.
    it.each([PullRequestMessageStatus.OFF, PullRequestMessageStatus.INACTIVE])(
        'drops the start comment error when the end message is %s',
        async (status) => {
            const { stage, commentManagerService } = makeStage();

            const result = await (stage as any).executeStage(
                baseContext({
                    initialCommentData: undefined,
                    errors: [startCommentError],
                    pullRequestMessagesConfig: {
                        endReviewMessage: { ...endMessage, status },
                    },
                }),
            );

            expect(
                commentManagerService.updateOverallComment,
            ).not.toHaveBeenCalled();
            expect(result.errors).toEqual([]);
        },
    );

    it('keeps every other error when it drops the one of the start comment', async () => {
        const { stage } = makeStage();
        const other = {
            stage: 'CreatePrLevelCommentsStage',
            severity: 'partial',
            error: new Error('refused'),
        };

        const result = await (stage as any).executeStage(
            baseContext({
                initialCommentData: undefined,
                errors: [startCommentError, other],
            }),
        );

        expect(result.errors).toEqual([other]);
    });

    it('still posts nothing when no start comment was attempted', async () => {
        const { stage, commentManagerService } = makeStage();

        await (stage as any).executeStage(
            baseContext({
                initialCommentData: undefined,
                pullRequestMessagesConfig: null,
            }),
        );

        expect(
            commentManagerService.updateOverallComment,
        ).not.toHaveBeenCalled();
    });

    it('says that risk did not run in the result comment that replaces the start comment', async () => {
        const { stage, commentManagerService } = makeStage();

        const result = await (stage as any).executeStage(
            baseContext({
                initialCommentData: undefined,
                errors: [startCommentError],
                pullRequestMessagesConfig: null,
                riskAssessment: {
                    status: 'unavailable',
                    reason: 'Risk assessment is unavailable for this organization.',
                    expected: true,
                },
            }),
        );

        const args = commentManagerService.updateOverallComment.mock.calls[0];
        expect(args[3]).toBeUndefined();
        expect(args[18]).toBe(
            '> Risk assessment did not run: it is not available for this organization.',
        );
        expect(result.errors).toEqual([]);
    });

    it.each([
        [
            'no access',
            {
                status: 'unavailable',
                reason: 'Risk assessment is unavailable for this organization.',
                expected: true,
            },
            '> Risk assessment did not run: it is not available for this organization.',
        ],
        [
            'a push during the diff read',
            {
                status: 'unavailable',
                reason: 'The PR changed while Kody was reading its diff.',
                expected: true,
            },
            undefined,
        ],
        ['risk turned off', { status: 'disabled' }, undefined],
    ])(
        'says in the final comment that risk did not run only for no access (%s)',
        async (_, riskAssessment, line) => {
            const { stage, commentManagerService } = makeStage();

            const result = await (stage as any).executeStage(
                baseContext({ riskAssessment }),
            );

            // args: (..., approvalDecision, extraLine, prLevelCommentResults, …)
            const args =
                commentManagerService.updateOverallComment.mock.calls[0];
            expect(args[18]).toBe(line);
            // A notice, not a partial review.
            expect([args[10], args[12]]).toEqual([false, false]);
            expect(result.errors).toEqual([]);
        },
    );

    // KRC-16 (#1826): a Kody Rule skipped for unsatisfied context is reported to
    // the PR through context.reviewWarnings. Verifier round 2 severed all three
    // passes of that argument and the whole suite stayed green — the wiring
    // existed and nothing held it, and the parameter is optional so the compiler
    // could not see it either. This pins the seam.
    it('forwards context.reviewWarnings to updateOverallComment (KRC-16)', async () => {
        const { stage, commentManagerService } = makeStage();
        const reviewWarnings = [
            {
                kind: 'RULE_CONTEXT_UNAVAILABLE',
                reason: 'lookup_unavailable',
                contextWindowTokens: 0,
                modelName: 'test-model',
                detail: '1 rule not evaluated: No unused imports',
            },
        ];
        const context = baseContext({ reviewWarnings });

        await (stage as any).executeStage(context);

        expect(
            commentManagerService.updateOverallComment,
        ).toHaveBeenCalledTimes(1);
        const args = commentManagerService.updateOverallComment.mock.calls[0];
        expect(args[15]).toEqual(reviewWarnings);
    });

    // QA M11 on #2671: a rename-only PR has its findings at PR level and no
    // line comment. Both updateOverallComment call sites passed no PR-level
    // results, so the summary said "No issues were found" under them.
    it.each([
        ['the end-review template branch', {}],
        [
            'the default summary branch',
            {
                pullRequestMessagesConfig: {
                    startReviewMessage: {
                        status: PullRequestMessageStatus.ACTIVE,
                        content: 'Review started',
                    },
                    endReviewMessage: undefined,
                },
            },
        ],
    ])(
        'forwards context.prLevelCommentResults to updateOverallComment on %s',
        async (_, over) => {
            const { stage, commentManagerService } = makeStage();
            const prLevelCommentResults = [
                { comment: { type: 'pr_level' }, deliveryStatus: 'sent' },
            ];
            const context = baseContext({
                ...over,
                lineComments: [],
                prLevelCommentResults,
            });

            await (stage as any).executeStage(context);

            const args =
                commentManagerService.updateOverallComment.mock.calls[0];
            expect(args[19]).toEqual(prLevelCommentResults);
        },
    );

    // The stage forwards the warnings from THREE call sites, one per message
    // configuration. Severing all three left the suite green in Verifier round
    // 2, so each branch gets its own guard: covering one would leave the other
    // two free to drop the argument silently.
    it('forwards context.reviewWarnings when no end-review message is configured (KRC-16)', async () => {
        const { stage, commentManagerService } = makeStage();
        const reviewWarnings = [
            {
                kind: 'RULE_CONTEXT_UNAVAILABLE',
                reason: 'lookup_unavailable',
                contextWindowTokens: 0,
                modelName: 'test-model',
                detail: '1 rule not evaluated: No unused imports',
            },
        ];
        const context = baseContext({
            reviewWarnings,
            pullRequestMessagesConfig: {
                startReviewMessage: {
                    status: PullRequestMessageStatus.ACTIVE,
                    content: 'Review started',
                },
                endReviewMessage: undefined,
            },
        });

        await (stage as any).executeStage(context);

        const args = commentManagerService.updateOverallComment.mock.calls[0];
        expect(args[15]).toEqual(reviewWarnings);
    });

    it('forwards the failing primary agent so the end comment can name it', async () => {
        const { stage, commentManagerService } = makeStage();
        const lastReviewError = {
            category: 'QUOTA_EXCEEDED',
            friendlyMessage: 'out of credits',
            agentName: 'security',
            occurredAt: new Date(),
        };
        const partial = {
            stage: 'AgentReviewStage',
            error: new Error('out of credits'),
            severity: 'partial' as const,
        };

        await (stage as any).executeStage(
            baseContext({
                lastReviewError,
                errors: [partial],
                pullRequestMessagesConfig: {
                    startReviewMessage: {
                        status: PullRequestMessageStatus.ACTIVE,
                        content: 'Review started',
                    },
                    endReviewMessage: undefined,
                },
            }),
        );
        expect(
            commentManagerService.updateOverallComment.mock.calls[0][20],
        ).toBe('security');

        await (stage as any).executeStage(
            baseContext({
                lastReviewError,
                errors: [partial],
            }),
        );
        expect(
            commentManagerService.updateOverallComment.mock.calls[1][20],
        ).toBe('security');

        await (stage as any).executeStage(
            baseContext({
                lastReviewError,
                errors: [partial],
                pullRequestMessagesConfig: {
                    startReviewMessage: {
                        status: PullRequestMessageStatus.OFF,
                        content: 'Review started',
                    },
                    endReviewMessage: {
                        status: PullRequestMessageStatus.ACTIVE,
                        content: 'Done!',
                    },
                },
            }),
        );
        expect(commentManagerService.createComment.mock.calls[0][17]).toBe(
            'security',
        );
    });

    it('forwards context.reviewWarnings on the createComment branch (KRC-16)', async () => {
        const { stage, commentManagerService } = makeStage();
        const reviewWarnings = [
            {
                kind: 'RULE_CONTEXT_UNAVAILABLE',
                reason: 'lookup_unavailable',
                contextWindowTokens: 0,
                modelName: 'test-model',
                detail: '2 rules not evaluated',
            },
        ];
        // end ACTIVE + start OFF is the configuration that posts a fresh
        // comment instead of updating the sticky one.
        const context = baseContext({
            reviewWarnings,
            pullRequestMessagesConfig: {
                startReviewMessage: {
                    status: PullRequestMessageStatus.OFF,
                    content: 'Review started',
                },
                endReviewMessage: {
                    status: PullRequestMessageStatus.ACTIVE,
                    content: 'Done!',
                },
            },
        });

        await (stage as any).executeStage(context);

        expect(commentManagerService.createComment).toHaveBeenCalledTimes(1);
        const args = commentManagerService.createComment.mock.calls[0];
        expect(args[15]).toEqual(reviewWarnings);
    });
});

describe('UpdateCommentsAndGenerateSummaryStage - Trace pack forwarding', () => {
    it('passes the exact selected prompt decisions to the sticky comment', async () => {
        const postTrace = {
            execute: jest.fn().mockResolvedValue({ action: 'created' }),
        };
        const stage = new UpdateCommentsAndGenerateSummaryStage(
            {} as any,
            {} as any,
            postTrace as any,
            {} as any,
        );
        const selected = [
            {
                type: 'convention',
                decision: 'Use the repository-scoped adapter',
                scope: ['src/trace'],
                pinned: true,
            },
        ];
        const context = {
            organizationAndTeamData: {
                organizationId: 'org-1',
                teamId: 'team-1',
            },
            pullRequest: { number: 42 },
            repository: { id: 'repo-1', name: 'repo-1' },
            traceDecisions: selected,
        };

        await (stage as any).postTraceComment(context);

        expect(postTrace.execute).toHaveBeenCalledWith(
            expect.objectContaining({ decisions: selected }),
        );
        expect(postTrace.execute.mock.calls[0][0].decisions).toBe(selected);
    });
});

/**
 * Guards the frozen-context error-recording path (issue #1452 matrix-gaps
 * item 3, same family as create-file-comments #c886e369a / agent-review
 * #1522). By the time this stage runs, an earlier stage has passed the
 * pipeline context through Immer's produce(), so `context` is DEEP-FROZEN
 * (auto-freeze). When PR-summary generation fails, the catch block used to
 * record the error via `context.errors = []` / `context.errors.push(...)` —
 * a direct mutation of the frozen context that throws "Cannot add property,
 * object is not extensible" and, INSIDE the catch, replaced the real summary
 * failure with a confusing frozen-mutation error and aborted the stage. The
 * fix records the error through updateContext(); this test freezes the
 * context exactly like production and asserts the error is recorded without
 * throwing.
 */
describe('UpdateCommentsAndGenerateSummaryStage - frozen-context error recording (regression)', () => {
    const makeStage = () => {
        const commentManagerService = {
            // Summary generation blows up → the catch that records the error.
            generateSummaryPR: jest
                .fn()
                .mockRejectedValue(new Error('summary boom')),
            updateSummarizationInPR: jest.fn().mockResolvedValue(undefined),
            // Reached after the summary catch (no endReviewMessage config).
            updateOverallComment: jest.fn().mockResolvedValue(undefined),
            createComment: jest.fn().mockResolvedValue(undefined),
            processEndReviewMessageTemplate: jest
                .fn()
                .mockResolvedValue('rendered body'),
        } as any;
        const codeManagementService = {
            getPullRequestByNumber: jest
                .fn()
                .mockResolvedValue({ body: 'current description' }),
        };
        const stage = new UpdateCommentsAndGenerateSummaryStage(
            commentManagerService,
            {} as any,
            {
                execute: jest.fn().mockResolvedValue({
                    action: 'skipped',
                    reason: 'no-decisions',
                }),
            } as any, // postTracePrCommentUseCase
            codeManagementService as any,
        );
        return { stage, commentManagerService, codeManagementService };
    };

    const summaryFailContext = () =>
        frozenContext({
            lastExecution: undefined, // isCommitRun=false
            // generatePRSummary=true → shouldGenerateOrUpdateSummary=true,
            // entering the try/catch whose failure path records the error.
            codeReviewConfig: {
                languageResultPrompt: 'en-US',
                summary: { generatePRSummary: true },
            },
            repository: { id: 'r' },
            pullRequest: { number: 7 },
            organizationAndTeamData: { organizationId: 'o', teamId: 't' },
            platformType: undefined,
            initialCommentData: { commentId: 1, noteId: 2, threadId: 3 },
            changedFiles: [],
            lineComments: [],
            // A frozen, already-initialized errors array — the realistic
            // shape. The old code's `context.errors.push(...)` throws on it.
            errors: [],
        }) as any;

    it('records the summary failure without throwing when the context is Immer-frozen', async () => {
        const { stage } = makeStage();
        // summaryFailContext() is deep-frozen by default.
        const frozenCtx = summaryFailContext();

        // The whole point: the OLD implementation threw here
        // ("Cannot add property N, object is not extensible") because the
        // catch mutated the frozen context/array in place.
        const result = await (stage as any).executeStage(frozenCtx);

        expect(result.errors).toHaveLength(1);
        expect(result.errors[0].metadata.reason).toBe(
            'summary_generation_failed',
        );
        // A summary failure is never 'critical'; as of #1844 it alone no
        // longer holds back the approve gate (RequestChangesOrApproveStage
        // excludes SUMMARY_GENERATION_FAILED_REASON), but it stays 'partial'
        // so one co-occurring with something else still counts there.
        expect(result.errors[0].severity).toBe('partial');
    });

    it('appends to a frozen non-empty errors array without dropping the prior error', async () => {
        const { stage } = makeStage();
        const priorError = {
            stage: 'earlier-stage',
            error: new Error('earlier'),
            metadata: { reason: 'earlier_failure' },
        };
        const frozenCtx = frozenContext({
            ...summaryFailContext(),
            errors: [priorError],
        } as any);

        const result = await (stage as any).executeStage(frozenCtx);

        // Both the pre-existing error and the newly-recorded summary error
        // survive — the updateContext path must not clobber the array.
        expect(result.errors).toHaveLength(2);
        expect(result.errors[0].metadata.reason).toBe('earlier_failure');
        expect(result.errors[1].metadata.reason).toBe(
            'summary_generation_failed',
        );
    });

    it('records lastReviewError so the PR comment can name the provider failure', async () => {
        const { stage, commentManagerService } = makeStage();
        commentManagerService.generateSummaryPR.mockRejectedValue(
            modelFailure(
                Object.assign(new Error('Path not found: /chat/completions'), {
                    name: 'AI_APICallError',
                    statusCode: 404,
                }),
            ),
        );

        const result = await (stage as any).executeStage(summaryFailContext());

        expect(result.lastReviewError?.friendlyMessage).toBeTruthy();
    });

    // The model wrote the summary, but the git platform refused to put it on
    // the PR: a token without write access gets a 403 there. Reading that 403
    // as an LLM failure reported "The configured API key (google_vertex)
    // appears invalid or lacks permission" while the model worked fine and the
    // real cause sat one stage row above.
    it('does not report a failed write of the summary to the PR as an LLM failure', async () => {
        const { stage, commentManagerService } = makeStage();
        commentManagerService.generateSummaryPR.mockResolvedValue('summary');
        commentManagerService.updateSummarizationInPR.mockRejectedValue(
            Object.assign(
                new Error('Resource not accessible by personal access token'),
                { name: 'HttpError', status: 403 },
            ),
        );

        const result = await (stage as any).executeStage(summaryFailContext());

        expect(result.lastReviewError).toBeUndefined();
        expect(result.errors).toHaveLength(1);
        expect(result.errors[0].metadata).toEqual({
            message: 'Failed to publish summary to the pull request',
            reason: 'summary_generation_failed',
        });
        expect(describePipelineError(result.errors[0]).text).toBe(
            'Resource not accessible by personal access token',
        );
    });

    it('still reads a failed model call of the summary as an LLM failure', async () => {
        const { stage, commentManagerService } = makeStage();
        commentManagerService.generateSummaryPR.mockRejectedValue(
            modelFailure(
                Object.assign(new Error('Unauthorized'), {
                    name: 'AI_APICallError',
                    statusCode: 401,
                }),
            ),
        );

        const result = await (stage as any).executeStage(summaryFailContext());

        expect(result.lastReviewError?.category).toBe('AUTH_INVALID');
        expect(result.errors[0].metadata.message).toBe(
            'Failed to generate summary',
        );
        expect(
            commentManagerService.updateSummarizationInPR,
        ).not.toHaveBeenCalled();
    });

    // The summary keeps or replaces the PR description, so the stage reads the
    // current one first. That read is the code host's: a 403 there is not the
    // model's, and a blip on it should not cost the summary.
    describe('reading the current PR description', () => {
        afterEach(() => jest.useRealTimers());

        it('hands the description read now, not the webhook one, to the summary', async () => {
            const { stage, commentManagerService } = makeStage();
            commentManagerService.generateSummaryPR.mockResolvedValue(
                'summary',
            );

            await (stage as any).executeStage(
                frozenContext({
                    ...summaryFailContext(),
                    pullRequest: { number: 7, body: 'webhook description' },
                } as any),
            );

            expect(
                commentManagerService.generateSummaryPR.mock.calls[0][0],
            ).toEqual({ number: 7, body: 'current description' });
        });

        it('keeps the webhook description when the code host returns no PR', async () => {
            const { stage, commentManagerService, codeManagementService } =
                makeStage();
            commentManagerService.generateSummaryPR.mockResolvedValue(
                'summary',
            );
            codeManagementService.getPullRequestByNumber.mockResolvedValue(
                null,
            );

            await (stage as any).executeStage(
                frozenContext({
                    ...summaryFailContext(),
                    pullRequest: { number: 7, body: 'Closes #993' },
                } as any),
            );

            expect(
                commentManagerService.generateSummaryPR.mock.calls[0][0].body,
            ).toBe('Closes #993');
        });

        it('reports a refused read as the code host failure and never calls the model', async () => {
            const { stage, commentManagerService, codeManagementService } =
                makeStage();
            codeManagementService.getPullRequestByNumber.mockRejectedValue(
                Object.assign(
                    new Error('Resource not accessible by integration'),
                    { name: 'HttpError', status: 403 },
                ),
            );

            const result = await (stage as any).executeStage(
                summaryFailContext(),
            );

            expect(
                codeManagementService.getPullRequestByNumber,
            ).toHaveBeenCalledTimes(1);
            expect(
                commentManagerService.generateSummaryPR,
            ).not.toHaveBeenCalled();
            expect(result.lastReviewError).toBeUndefined();
            expect(result.errors[0].metadata.message).toBe(
                'Failed to read the pull request for the summary',
            );
            expect(describePipelineError(result.errors[0]).text).toBe(
                'Resource not accessible by integration',
            );
        });

        it('retries a transient 502 from the code host', async () => {
            jest.useFakeTimers();
            const { stage, commentManagerService, codeManagementService } =
                makeStage();
            commentManagerService.generateSummaryPR.mockResolvedValue(
                'summary',
            );
            codeManagementService.getPullRequestByNumber
                .mockRejectedValueOnce(
                    Object.assign(new Error('Bad Gateway'), { status: 502 }),
                )
                .mockResolvedValue({ body: 'current description' });

            const run = (stage as any).executeStage(summaryFailContext());
            await jest.runAllTimersAsync();
            const result = await run;

            expect(
                codeManagementService.getPullRequestByNumber,
            ).toHaveBeenCalledTimes(2);
            expect(commentManagerService.generateSummaryPR).toHaveBeenCalled();
            expect(result.errors).toHaveLength(0);
        });
    });

    // QA of #2791: only the summary failed, the review was clean, and the
    // final comment said "No issues were found… Keep up the excellent work!"
    // with nothing about the summary the PR description never got.
    describe('a summary that never reached the PR (#1844)', () => {
        const extraLineOf = (calls: unknown[][]) => calls[0][18];

        it('says so in the final comment, with the cause of a failed model call', async () => {
            const { stage, commentManagerService } = makeStage();
            commentManagerService.generateSummaryPR.mockRejectedValue(
                modelFailure(
                    Object.assign(new Error('Unauthorized'), {
                        name: 'AI_APICallError',
                        statusCode: 401,
                    }),
                ),
            );

            const result = await (stage as any).executeStage(
                summaryFailContext(),
            );

            expect(
                extraLineOf(
                    commentManagerService.updateOverallComment.mock.calls,
                ),
            ).toBe(
                `> PR summary: not generated, so the description was left as it was. ${result.lastReviewError.friendlyMessage}`,
            );
        });

        // #2802 review: an unknown category's message is "Unexpected error
        // while running the code review", which says the review failed when
        // only the summary did (a placeholder answer, an unparseable one).
        it('names no cause the classifier does not know', async () => {
            const { stage, commentManagerService } = makeStage();
            commentManagerService.generateSummaryPR.mockRejectedValue(
                modelFailure(new Error('No result returned')),
            );

            const result = await (stage as any).executeStage(
                summaryFailContext(),
            );

            expect(result.lastReviewError?.category).toBe('UNKNOWN');
            expect(
                extraLineOf(
                    commentManagerService.updateOverallComment.mock.calls,
                ),
            ).toBe(
                '> PR summary: not generated, so the description was left as it was.',
            );
        });

        it('says only that it was not generated when the failure names no cause', async () => {
            const { stage, commentManagerService } = makeStage();

            await (stage as any).executeStage(summaryFailContext());

            expect(
                extraLineOf(
                    commentManagerService.updateOverallComment.mock.calls,
                ),
            ).toBe(
                '> PR summary: not generated, so the description was left as it was.',
            );
        });

        it('says it was generated but not written when the code host refused the write', async () => {
            const { stage, commentManagerService } = makeStage();
            commentManagerService.generateSummaryPR.mockResolvedValue(
                'summary',
            );
            commentManagerService.updateSummarizationInPR.mockRejectedValue(
                Object.assign(new Error('Resource not accessible'), {
                    status: 403,
                }),
            );

            await (stage as any).executeStage(summaryFailContext());

            expect(
                extraLineOf(
                    commentManagerService.updateOverallComment.mock.calls,
                ),
            ).toBe(
                '> PR summary: generated, but it could not be written to the pull request description.',
            );
        });

        it('says the pull request could not be read when the summary never started', async () => {
            const { stage, commentManagerService, codeManagementService } =
                makeStage();
            codeManagementService.getPullRequestByNumber.mockRejectedValue(
                Object.assign(new Error('Forbidden'), { status: 403 }),
            );

            await (stage as any).executeStage(summaryFailContext());

            expect(
                extraLineOf(
                    commentManagerService.updateOverallComment.mock.calls,
                ),
            ).toBe(
                '> PR summary: not generated, since the pull request could not be read.',
            );
        });

        it('goes under the line of an Ultra review that needed its fallback', async () => {
            const { stage, commentManagerService } = makeStage();

            await (stage as any).executeStage(
                frozenContext({
                    ...summaryFailContext(),
                    ultra: {
                        outcome: 'success',
                        runs: [
                            {
                                position: 2,
                                modelName: 'openai:b',
                                replacedBy: 'f',
                            },
                            { position: 'fallback', modelName: 'openai:f' },
                        ],
                    },
                } as any),
            );

            expect(
                extraLineOf(
                    commentManagerService.updateOverallComment.mock.calls,
                ),
            ).toBe(
                '> Ultra review: `openai:b` failed, and the fallback `openai:f` took its place.\n\n> PR summary: not generated, so the description was left as it was.',
            );
        });

        describe('failed Heavy lenses (#2364)', () => {
            const warning = (modelName: string, failed: string[]) =>
                ({
                    kind: 'HEAVY_LENSES_FAILED',
                    reason: 'lens_failed',
                    contextWindowTokens: 0,
                    modelName,
                    lensesFailed: failed,
                    lensesRan: ['x', 'y', 'z', 'w', 'v', 'u', 't', 's', 'r']
                        .slice(0, 9 - failed.length)
                        .concat([]),
                }) as any;

            it('puts a Heavy line in the final comment', async () => {
                const { stage, commentManagerService } = makeStage();
                commentManagerService.generateSummaryPR.mockResolvedValue(
                    'summary',
                );

                await (stage as any).executeStage(
                    frozenContext({
                        ...summaryFailContext(),
                        reviewWarnings: [warning('m1', ['a', 'b', 'c'])],
                    } as any),
                );

                expect(
                    extraLineOf(
                        commentManagerService.updateOverallComment.mock.calls,
                    ),
                ).toBe(
                    '> Heavy review: 3 of 9 specialist lenses failed, so their findings are missing.',
                );
            });

            it('puts one Ultra line per model with a failed lens', async () => {
                const { stage, commentManagerService } = makeStage();
                commentManagerService.generateSummaryPR.mockResolvedValue(
                    'summary',
                );

                await (stage as any).executeStage(
                    frozenContext({
                        ...summaryFailContext(),
                        ultra: { outcome: 'success', runs: [] },
                        reviewWarnings: [warning('m1', ['a'])],
                    } as any),
                );

                expect(
                    extraLineOf(
                        commentManagerService.updateOverallComment.mock.calls,
                    ),
                ).toBe(
                    '> Ultra review: on m1, 1 of 9 specialist lenses failed, so their findings are missing.',
                );
            });
        });

        it('adds nothing when the summary was written', async () => {
            const { stage, commentManagerService } = makeStage();
            commentManagerService.generateSummaryPR.mockResolvedValue(
                'summary',
            );

            await (stage as any).executeStage(summaryFailContext());

            expect(
                extraLineOf(
                    commentManagerService.updateOverallComment.mock.calls,
                ),
            ).toBeUndefined();
        });

        it('says so under a custom end-review message too', async () => {
            const { stage, commentManagerService } = makeStage();
            const messages = (start: PullRequestMessageStatus) => ({
                pullRequestMessagesConfig: {
                    startReviewMessage: { status: start },
                    endReviewMessage: {
                        status: PullRequestMessageStatus.ACTIVE,
                        content: 'All good!',
                    },
                },
            });

            await (stage as any).executeStage(
                frozenContext({
                    ...summaryFailContext(),
                    ...messages(PullRequestMessageStatus.ACTIVE),
                } as any),
            );
            await (stage as any).executeStage(
                frozenContext({
                    ...summaryFailContext(),
                    ...messages(PullRequestMessageStatus.OFF),
                } as any),
            );

            const line =
                '> PR summary: not generated, so the description was left as it was.';
            expect(
                extraLineOf(
                    commentManagerService.updateOverallComment.mock.calls,
                ),
            ).toBe(line);
            expect(
                commentManagerService.createComment.mock.calls[0].at(-1),
            ).toBe(line);
        });
    });

    it('does NOT flag reviewHasPartialErrors for a summary-only failure (#1844)', async () => {
        const { stage, commentManagerService } = makeStage();

        await (stage as any).executeStage(summaryFailContext());

        // updateOverallComment(..., reviewFailed, reviewErrorMessage,
        // reviewHasPartialErrors, reviewErrorCustomMessage). Index shifted by
        // -1 after the dry-run parameter (formerly arg 10) was removed
        // together with the dry-run feature; reviewHasPartialErrors is now
        // the 13th arg (0-indexed 12) instead of the 14th.
        //
        // Was `true` before #1844: RequestChangesOrApproveStage no longer
        // blocks auto-approve on a summary-only failure (the real review
        // output already posted several stages earlier), so the
        // "...so auto-approval was skipped" notice would be false for this
        // case if it fired — an approved PR would ship a comment claiming
        // approval was skipped. See the next test for the case where a
        // summary failure co-occurs with a REAL partial error.
        const args = commentManagerService.updateOverallComment.mock.calls[0];
        expect(args[12]).toBe(false); // reviewHasPartialErrors
    });

    it('still flags reviewHasPartialErrors when a summary failure co-occurs with an unrelated partial error (#1568 regression guard)', async () => {
        const { stage, commentManagerService } = makeStage();
        const priorError = {
            stage: 'earlier-stage',
            error: new Error('earlier'),
            severity: 'partial' as const,
            metadata: { reason: 'earlier_failure' },
        };
        const ctx = frozenContext({
            ...summaryFailContext(),
            errors: [priorError],
        } as any);

        // Proves the closure still re-reads fresh errors at render time
        // (#1568) — the summary's OWN error is excluded from the flag, but
        // the pre-existing, unrelated partial error is not, so the notice
        // still fires. Reading `errors` once at stage entry (the #1568 bug)
        // would have missed this too, since summaryFailContext's own error is
        // added AFTER entry.
        await (stage as any).executeStage(ctx);

        const args = commentManagerService.updateOverallComment.mock.calls[0];
        expect(args[12]).toBe(true); // reviewHasPartialErrors
    });

    // Regression: the summary must route by the `prSummary` task, not reuse the
    // `codeReview`-resolved slot. Forwarding codeReviewConfig.byokConfig made the
    // summary silently run the review model and skip any prSummary override.
    it('never forwards the code-review byokConfig to the summary (routes prSummary itself)', async () => {
        const generateSummaryPR = jest.fn().mockResolvedValue('summary text');
        const commentManagerService = {
            generateSummaryPR,
            updateSummarizationInPR: jest.fn().mockResolvedValue(undefined),
            updateOverallComment: jest.fn().mockResolvedValue(undefined),
            createComment: jest.fn().mockResolvedValue(undefined),
            processEndReviewMessageTemplate: jest
                .fn()
                .mockResolvedValue('rendered body'),
        } as any;
        const stage = new UpdateCommentsAndGenerateSummaryStage(
            commentManagerService,
            {} as any,
            {} as any,
            {
                getPullRequestByNumber: jest.fn().mockResolvedValue({}),
            } as any,
        );

        const ctx = frozenContext({
            ...summaryFailContext(),
            codeReviewConfig: {
                languageResultPrompt: 'en-US',
                summary: { generatePRSummary: true },
                // A code-review-resolved slot the summary must IGNORE.
                byokConfig: {
                    main: {
                        provider: 'openai',
                        model: 'code-review-model',
                        apiKey: 'x',
                    },
                },
            },
        } as any);

        await (stage as any).executeStage(ctx);

        expect(generateSummaryPR).toHaveBeenCalledTimes(1);
        // The code-review-resolved slot must not reach the summary at all —
        // generateSummaryPR takes no byokConfig arg and routes prSummary itself.
        expect(generateSummaryPR.mock.calls[0]).not.toContainEqual(
            ctx.codeReviewConfig.byokConfig,
        );
    });

    it('writes no summary when only a custom agent reviewed the ignored files (#2172)', async () => {
        const { stage, commentManagerService } = makeStage();
        const ignoredFileChanges = [
            { filename: 'package.json', status: 'modified' },
        ];
        const config = (customAgents: unknown[]) => ({
            languageResultPrompt: 'en-US',
            summary: { generatePRSummary: true },
            customAgents,
        });

        await (stage as any).executeStage(
            frozenContext({
                ...summaryFailContext(),
                ignoredFileChanges,
                codeReviewConfig: config([
                    {
                        id: 'agent-1',
                        name: 'Manifest',
                        enabled: true,
                        scope: { include: ['package.json'] },
                    },
                ]),
            } as any),
        );
        expect(commentManagerService.generateSummaryPR).not.toHaveBeenCalled();

        await (stage as any).executeStage(
            frozenContext({
                ...summaryFailContext(),
                ignoredFileChanges,
                codeReviewConfig: config([]),
            } as any),
        );
        expect(commentManagerService.generateSummaryPR).toHaveBeenCalledTimes(
            1,
        );
    });
});

describe('UpdateCommentsAndGenerateSummaryStage - Ultra review notice', () => {
    const makeStage = () => {
        const commentManagerService = {
            processEndReviewMessageTemplate: jest
                .fn()
                .mockResolvedValue('rendered body'),
            updateOverallComment: jest.fn().mockResolvedValue(undefined),
            createComment: jest.fn().mockResolvedValue(undefined),
        } as any;
        const codeManagementService = {
            createIssueComment: jest.fn().mockResolvedValue({ id: 1 }),
        } as any;
        const stage = new UpdateCommentsAndGenerateSummaryStage(
            commentManagerService,
            {} as any,
            {
                execute: jest.fn().mockResolvedValue({
                    action: 'skipped',
                    reason: 'no-decisions',
                }),
            } as any,
            codeManagementService,
        );
        return { stage, commentManagerService, codeManagementService };
    };

    const model = (position: any, modelId: string) => ({
        position,
        modelId,
        modelName: `openai:${modelId}`,
        slot: {} as any,
    });
    const ultra = (
        outcome: 'success' | 'degraded' | 'failed',
        runs: any[],
    ) => ({
        models: [model(1, 'a'), model(2, 'b'), model(3, 'c')],
        fallback: model('fallback', 'f'),
        mergeModel: model(1, 'a'),
        runs,
        merge: { status: 'success', inputCount: 3, outputCount: 2 },
        outcome,
    });
    const run = (position: any, id: string, status: string, extra = {}) => ({
        position,
        modelId: id,
        modelName: `openai:${id}`,
        status,
        ...extra,
    });

    const context = (
        endStatus: PullRequestMessageStatus | undefined,
        ultraState: any,
        over: Record<string, unknown> = {},
    ) =>
        frozenContext({
            lastExecution: { uuid: 'previous' },
            errors: [],
            codeReviewConfig: { languageResultPrompt: 'en-US' },
            repository: { id: 'r', name: 'ledger' },
            pullRequest: { number: 7 },
            organizationAndTeamData: { organizationId: 'o', teamId: 't' },
            initialCommentData: { commentId: 1, noteId: 2, threadId: 3 },
            changedFiles: [],
            lineComments: [],
            ultra: ultraState,
            pullRequestMessagesConfig: endStatus
                ? {
                      startReviewMessage: {
                          status: PullRequestMessageStatus.ACTIVE,
                          content: 'Review started',
                      },
                      endReviewMessage: {
                          status: endStatus,
                          content: 'All good!',
                      },
                  }
                : undefined,
            ...over,
        }) as any;

    const degraded = ultra('degraded', [
        run(1, 'a', 'completed'),
        run(2, 'b', 'failed', {
            failureReason: 'The key (openai) appears invalid.',
            replacedBy: 'f',
        }),
        run(3, 'c', 'completed'),
        run('fallback', 'f', 'failed', { failureReason: 'Timed out.' }),
    ]);

    it.each([
        ['off', PullRequestMessageStatus.OFF],
        ['inactive', PullRequestMessageStatus.INACTIVE],
        [
            'only when opened, on a later push',
            PullRequestMessageStatus.ONLY_WHEN_OPENED,
        ],
        ['a custom template', PullRequestMessageStatus.ACTIVE],
        ['the default message', undefined],
    ])(
        'posts the degraded notice as its own comment with the final comment %s',
        async (_, status) => {
            const { stage, codeManagementService } = makeStage();
            await stage.execute(context(status as any, degraded));

            expect(
                codeManagementService.createIssueComment,
            ).toHaveBeenCalledTimes(1);
            const body: string =
                codeManagementService.createIssueComment.mock.calls[0][0].body;
            expect(body).toContain('## Ultra review did not run as configured');
            expect(body).toContain(
                'Model 2 (`openai:b`) failed: The key (openai) appears invalid. The fallback `openai:f` took its place and failed too: Timed out.',
            );
            expect(body).toContain('2 of 3 models completed');
            expect(body).toContain('Automatic approval is held');
            expect(body).toContain('/pull-requests?repo=ledger&q=7&by=number');
        },
    );

    it('posts no notice for a successful Ultra review, and adds the fallback line to the final comment', async () => {
        const { stage, codeManagementService, commentManagerService } =
            makeStage();
        await stage.execute(
            context(
                undefined,
                ultra('success', [
                    run(1, 'a', 'completed'),
                    run(2, 'b', 'failed', { replacedBy: 'f' }),
                    run(3, 'c', 'completed'),
                    run('fallback', 'f', 'completed'),
                ]),
            ),
        );

        expect(codeManagementService.createIssueComment).not.toHaveBeenCalled();
        const args = commentManagerService.updateOverallComment.mock.calls[0];
        expect(args[18]).toBe(
            '> Ultra review: `openai:b` failed, and the fallback `openai:f` took its place.',
        );
    });

    it('adds the fallback line when the final comment is a new one (start message off)', async () => {
        const { stage, commentManagerService } = makeStage();
        await stage.execute(
            context(
                undefined,
                ultra('success', [
                    run(1, 'a', 'completed'),
                    run(2, 'b', 'failed', { replacedBy: 'f' }),
                    run(3, 'c', 'completed'),
                    run('fallback', 'f', 'completed'),
                ]),
                {
                    pullRequestMessagesConfig: {
                        startReviewMessage: {
                            status: PullRequestMessageStatus.OFF,
                        },
                        endReviewMessage: {
                            status: PullRequestMessageStatus.ACTIVE,
                            content: 'All good!',
                        },
                    },
                },
            ),
        );

        const args = commentManagerService.createComment.mock.calls[0];
        expect(args.at(-1)).toBe(
            '> Ultra review: `openai:b` failed, and the fallback `openai:f` took its place.',
        );
    });

    it('says in the final comment that the Kody Rules were reused (#2412)', async () => {
        const { stage, commentManagerService } = makeStage();
        await stage.execute(
            context(undefined, undefined, { kodyRulesReusedFrom: 'exec-1' }),
        );
        expect(
            commentManagerService.updateOverallComment.mock.calls[0][18],
        ).toBe('> Kody Rules reused from the previous attempt on this commit.');
    });

    it('posts nothing for a review that is not Ultra', async () => {
        const { stage, codeManagementService, commentManagerService } =
            makeStage();
        await stage.execute(context(undefined, undefined));
        expect(codeManagementService.createIssueComment).not.toHaveBeenCalled();
        expect(
            commentManagerService.updateOverallComment.mock.calls[0][18],
        ).toBeUndefined();
    });

    it('says the partial comments were posted when no model completed', async () => {
        const { stage, codeManagementService } = makeStage();
        await stage.execute(
            context(
                undefined,
                ultra('failed', [
                    run(1, 'a', 'failed', {
                        failureReason: 'Down.',
                        findings: 2,
                    }),
                    run(2, 'b', 'failed', { failureReason: 'Down.' }),
                    run(3, 'c', 'failed', { failureReason: 'Down.' }),
                ]),
            ),
        );
        const body: string =
            codeManagementService.createIssueComment.mock.calls[0][0].body;
        expect(body).toContain(
            'No model completed. The comments the models found before they stopped were posted.',
        );
    });

    it('posts the notice again when the code host took nothing, as most adapters report a failure', async () => {
        const { stage, codeManagementService } = makeStage();
        codeManagementService.createIssueComment
            .mockResolvedValueOnce(null)
            .mockResolvedValueOnce({ id: 1 });
        await stage.execute(context(undefined, degraded));
        expect(codeManagementService.createIssueComment).toHaveBeenCalledTimes(
            2,
        );
        const retried: string =
            codeManagementService.createIssueComment.mock.calls[1][0].body;
        expect(retried).toContain('## Ultra review did not run as configured');
        expect(retried).toContain('Automatic approval is held');
    }, 15_000);

    it('a failed notice post does not fail the stage', async () => {
        const { stage, codeManagementService, commentManagerService } =
            makeStage();
        codeManagementService.createIssueComment.mockRejectedValue(
            new Error('502'),
        );
        await stage.execute(context(undefined, degraded));
        expect(commentManagerService.updateOverallComment).toHaveBeenCalled();
    });
});
