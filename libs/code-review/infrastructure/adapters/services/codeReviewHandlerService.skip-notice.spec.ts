import { AutomationStatus } from '@libs/automation/domain/automation/enum/automation-status';
import { SkipReason } from '@libs/code-review/pipeline/constants/skip-reason';
import { PlatformType } from '@libs/core/domain/enums/platform-type.enum';

import { CodeReviewHandlerService } from './codeReviewHandlerService.service';

const EYES_COMMENT =
    '[👀](https://docs.kodus.io/how_to_use/en/code_review/flow#what-each-emoji-means)';

const skipped = (over: Record<string, unknown> = {}) => ({
    statusInfo: {
        status: AutomationStatus.SKIPPED,
        message:
            'Only Merge Commits (All new commits identified as merge commits)',
        reasonKey: SkipReason.ONLY_MERGE_COMMITS,
    },
    ...over,
});

async function run(
    platformType: PlatformType,
    pipelineResult: Record<string, unknown>,
    notice: unknown = {
        status: 'posted',
        reason: SkipReason.ONLY_MERGE_COMMITS,
        postedAt: '2026-12-17T12:00:00.000Z',
    },
    origin = 'automation',
) {
    const codeManagement = {
        addReactionToPR: jest.fn(),
        addReactionToComment: jest.fn(),
        removeReactionsFromPR: jest.fn(),
        removeReactionsFromComment: jest.fn(),
        createIssueComment: jest.fn(),
        createResponseToComment: jest.fn(),
    };
    const skipNotice = { notify: jest.fn().mockResolvedValue(notice) };
    const execute = jest.fn(async (context) => ({
        ...context,
        errors: [],
        ...pipelineResult,
    }));
    const handler = new CodeReviewHandlerService(
        { getPipeline: () => ({ execute }) } as any,
        codeManagement as any,
        {
            findByKey: jest
                .fn()
                .mockResolvedValue({ configValue: 'already-captured' }),
        } as any,
        {} as any,
        {} as any,
        {} as any,
        { consumeTrialReviewCreditOnSuccess: jest.fn() } as any,
        skipNotice as any,
    );

    const result: any = await handler.handlePullRequest(
        { organizationId: 'org', teamId: 'team' },
        { id: 'repo', name: 'repo' },
        'main',
        { number: 1 },
        platformType,
        'automation',
        origin,
        'synchronize',
        'execution',
    );

    const eyesReactions = codeManagement.addReactionToPR.mock.calls.filter(
        ([params]) => params.reaction === 'eyes',
    );
    const eyesComments = codeManagement.createIssueComment.mock.calls.filter(
        ([params]) => params.body === EYES_COMMENT,
    );
    return { result, codeManagement, skipNotice, eyesReactions, eyesComments };
}

// What the handler hands the notice for the run above: the allowlisted
// fields, nothing else.
const noticeContext = (
    platformType: PlatformType,
    over: Record<string, unknown> = {},
) => ({
    organizationAndTeamData: { organizationId: 'org', teamId: 'team' },
    repository: { id: 'repo', name: 'repo' },
    platformType,
    origin: 'automation',
    teamAutomationId: 'automation',
    triggerCommentId: undefined,
    pullRequest: {
        number: 1,
        title: undefined,
        base: { ref: undefined, sha: undefined },
        head: { sha: undefined },
    },
    codeReviewConfig: undefined,
    lastExecution: undefined,
    pipelineMetadata: { forceFullRerun: undefined },
    ...over,
});

const REACTION_PROVIDERS = [
    PlatformType.GITHUB,
    PlatformType.GITLAB,
    PlatformType.FORGEJO,
];
const COMMENT_PROVIDERS = [PlatformType.AZURE_REPOS, PlatformType.BITBUCKET];

describe('CodeReviewHandlerService — the skip notice (#2089)', () => {
    describe.each(REACTION_PROVIDERS)('on %s', (platform) => {
        it('keeps the 👀 reaction and returns the posted notice', async () => {
            const { result, skipNotice, eyesReactions } = await run(
                platform,
                skipped(),
            );

            expect(skipNotice.notify).toHaveBeenCalledWith(
                noticeContext(platform),
                SkipReason.ONLY_MERGE_COMMITS,
            );
            expect(eyesReactions).toHaveLength(1);
            expect(result.skipNotice).toEqual({
                reason: SkipReason.ONLY_MERGE_COMMITS,
                postedAt: '2026-12-17T12:00:00.000Z',
            });
        });

        it('keeps the 👀 reaction when the reason was already explained', async () => {
            const { result, eyesReactions } = await run(platform, skipped(), {
                status: 'already_posted',
            });

            expect(eyesReactions).toHaveLength(1);
            expect(result.skipNotice).toBeUndefined();
        });

        it.each(['silenced', 'held'])(
            'removes the 👀 when the notice was %s by the settings',
            async (status) => {
                const { result, codeManagement, eyesReactions } = await run(
                    platform,
                    skipped(),
                    { status },
                );

                expect(codeManagement.removeReactionsFromPR).toHaveBeenCalled();
                expect(eyesReactions).toHaveLength(0);
                expect(result.skipNotice).toBeUndefined();
            },
        );

        it('keeps the 👀 reaction when the platform did not take the notice', async () => {
            const { result, eyesReactions } = await run(platform, skipped(), {
                status: 'failed',
            });

            expect(eyesReactions).toHaveLength(1);
            expect(result.skipNotice).toBeUndefined();
        });
    });

    describe.each(COMMENT_PROVIDERS)('on %s', (platform) => {
        it('posts the notice instead of the 👀 comment', async () => {
            const { result, eyesComments } = await run(platform, skipped());

            expect(eyesComments).toHaveLength(0);
            expect(result.skipNotice).toEqual({
                reason: SkipReason.ONLY_MERGE_COMMITS,
                postedAt: '2026-12-17T12:00:00.000Z',
            });
        });

        it('posts nothing on a later skip for a reason already explained', async () => {
            const { codeManagement, eyesComments } = await run(
                platform,
                skipped(),
                { status: 'already_posted' },
            );

            expect(eyesComments).toHaveLength(0);
            expect(codeManagement.createIssueComment).not.toHaveBeenCalled();
            expect(
                codeManagement.createResponseToComment,
            ).not.toHaveBeenCalled();
        });

        it('falls back to the 👀 comment when the platform did not take the notice', async () => {
            const { result, eyesComments } = await run(platform, skipped(), {
                status: 'failed',
            });

            expect(eyesComments).toHaveLength(1);
            expect(result.skipNotice).toBeUndefined();
        });

        it.each(['silenced', 'held'])(
            'posts nothing when the notice was %s by the settings',
            async (status) => {
                const { codeManagement } = await run(platform, skipped(), {
                    status,
                });

                expect(
                    codeManagement.createIssueComment,
                ).not.toHaveBeenCalled();
                expect(
                    codeManagement.createResponseToComment,
                ).not.toHaveBeenCalled();
            },
        );
    });

    describe.each([...REACTION_PROVIDERS, ...COMMENT_PROVIDERS])(
        'unchanged on %s',
        (platform) => {
            it('a skip without a notice keeps today’s 👀', async () => {
                const { skipNotice, eyesReactions, eyesComments } = await run(
                    platform,
                    skipped({
                        statusInfo: {
                            status: AutomationStatus.SKIPPED,
                            message:
                                'No New Commits (No changes detected since last review)',
                        },
                    }),
                );

                expect(skipNotice.notify).not.toHaveBeenCalled();
                expect(eyesReactions.length + eyesComments.length).toBe(1);
            });

            it('a skip whose stage already told the PR gets nothing more', async () => {
                const { skipNotice, eyesReactions, eyesComments } = await run(
                    platform,
                    skipped({
                        pipelineMetadata: { notificationHandled: true },
                    }),
                );

                expect(skipNotice.notify).not.toHaveBeenCalled();
                expect(eyesReactions.length + eyesComments.length).toBe(0);
            });

            it('a skip with status feedback off gets nothing', async () => {
                const { skipNotice, eyesReactions, eyesComments } = await run(
                    platform,
                    skipped({
                        pipelineMetadata: { showStatusFeedback: false },
                    }),
                );

                expect(skipNotice.notify).not.toHaveBeenCalled();
                expect(eyesReactions.length + eyesComments.length).toBe(0);
            });

            it('a review that ran is not told anything about skips', async () => {
                const { result, skipNotice } = await run(platform, {
                    lastAnalyzedCommit: { sha: 'head' },
                });

                expect(result.statusInfo.status).toBe(AutomationStatus.SUCCESS);
                expect(skipNotice.notify).not.toHaveBeenCalled();
                expect(result.skipNotice).toBeUndefined();
            });
        },
    );

    it('answers a command on Bitbucket with the notice, not the 👀 reply', async () => {
        const { codeManagement, skipNotice } = await run(
            PlatformType.BITBUCKET,
            skipped({ triggerCommentId: 99 }),
            undefined,
            'command',
        );

        expect(skipNotice.notify).toHaveBeenCalledWith(
            noticeContext(PlatformType.BITBUCKET, {
                origin: 'command',
                triggerCommentId: 99,
            }),
            SkipReason.ONLY_MERGE_COMMITS,
        );
        expect(codeManagement.createResponseToComment).not.toHaveBeenCalled();
    });

    it('never hands the notice the run’s free-form content', async () => {
        const CANARY = 'canary-9d2f60';
        const { skipNotice } = await run(
            PlatformType.GITHUB,
            skipped({
                reviewDirective: CANARY,
                pullRequest: { number: 1, title: 'Hive dates', body: CANARY },
                codeReviewConfig: {
                    ignoredTitleKeywords: ['wip'],
                    v2PromptOverrides: { generation: { main: CANARY } },
                },
                externalPromptContext: { notes: CANARY },
            }),
        );

        expect(skipNotice.notify).toHaveBeenCalledWith(
            noticeContext(PlatformType.GITHUB, {
                pullRequest: {
                    number: 1,
                    title: 'Hive dates',
                    base: { ref: undefined, sha: undefined },
                    head: { sha: undefined },
                },
                codeReviewConfig: { ignoredTitleKeywords: ['wip'] },
            }),
            SkipReason.ONLY_MERGE_COMMITS,
        );
        expect(
            JSON.stringify(skipNotice.notify.mock.calls[0][0]),
        ).not.toContain(CANARY);
    });
});
