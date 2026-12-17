import { KodusConfigFileReadError } from '@libs/code-review/domain/contracts/CodeBaseConfigService.contract';
import { SkipReason } from '@libs/code-review/pipeline/constants/skip-reason';
import { PlatformType } from '@libs/core/domain/enums';

import { SkipNoticeService } from './skip-notice.service';
import { skipNoticeBody } from './skip-notices';

const mockLogger = {
    log: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
};
jest.mock('@libs/core/log/logger', () => ({
    createLogger: () => mockLogger,
}));

const ORG = { organizationId: 'org-1', teamId: 'team-1' };
const REPO = { id: 'repo-1', name: 'hive-inventory' };

const context = (over: Record<string, unknown> = {}) =>
    ({
        organizationAndTeamData: ORG,
        repository: REPO,
        pullRequest: { number: 7, base: { ref: 'main' } },
        platformType: PlatformType.GITHUB,
        teamAutomationId: 'automation-1',
        origin: 'automation',
        codeReviewConfig: undefined,
        ...over,
    }) as any;

function build() {
    const codeManagement = {
        createIssueComment: jest.fn().mockResolvedValue({ id: 'c-1' }),
        createResponseToComment: jest.fn().mockResolvedValue({ id: 'c-2' }),
    };
    const executions = {
        hasPullRequestExecutionWithDataValue: jest
            .fn()
            .mockResolvedValue(false),
    };
    const codeBaseConfig = {
        getSkipFeedbackSettings: jest.fn().mockResolvedValue({
            showStatusFeedback: true,
            automatedReviewActive: true,
        }),
    };
    const pullRequests = {
        getChangedFilesMetadata: jest
            .fn()
            .mockResolvedValue([{ filename: 'src/hives.ts' }]),
    };
    const service = new SkipNoticeService(
        codeManagement as any,
        executions as any,
        codeBaseConfig as any,
        pullRequests as any,
    );
    return {
        service,
        codeManagement,
        executions,
        codeBaseConfig,
        pullRequests,
    };
}

const loggedMessages = (level: keyof typeof mockLogger) =>
    mockLogger[level].mock.calls.map(([entry]) => entry);

const logMetadata = (
    reason: SkipReason,
    over: Record<string, unknown> = {},
) => ({
    organizationId: 'org-1',
    teamId: 'team-1',
    repositoryId: 'repo-1',
    prNumber: 7,
    platformType: PlatformType.GITHUB,
    reason,
    origin: 'automation',
    ...over,
});

describe('SkipNoticeService', () => {
    beforeEach(() => jest.clearAllMocks());

    it('posts the notice and reports the reason and when', async () => {
        const { service, codeManagement } = build();

        const outcome = await service.notify(
            context(),
            SkipReason.ONLY_MERGE_COMMITS,
        );

        expect(codeManagement.createIssueComment).toHaveBeenCalledWith({
            organizationAndTeamData: ORG,
            repository: REPO,
            prNumber: 7,
            body: skipNoticeBody(SkipReason.ONLY_MERGE_COMMITS, context()),
        });
        expect(outcome).toEqual({
            status: 'posted',
            reason: SkipReason.ONLY_MERGE_COMMITS,
            postedAt: expect.any(String),
        });
        expect(loggedMessages('log')).toContainEqual({
            message: 'Skip notice posted on the PR',
            context: 'SkipNoticeService',
            metadata: logMetadata(SkipReason.ONLY_MERGE_COMMITS),
        });
    });

    it('stays quiet when an earlier run of the PR already explained the same reason', async () => {
        const { service, codeManagement, executions, codeBaseConfig } = build();
        executions.hasPullRequestExecutionWithDataValue.mockResolvedValue(true);

        const outcome = await service.notify(
            context(),
            SkipReason.ONLY_MERGE_COMMITS,
        );

        expect(
            executions.hasPullRequestExecutionWithDataValue,
        ).toHaveBeenCalledWith({
            teamAutomationId: 'automation-1',
            repositoryId: 'repo-1',
            pullRequestNumber: 7,
            key: 'skipNoticeReason',
            value: SkipReason.ONLY_MERGE_COMMITS,
        });
        expect(outcome).toEqual({ status: 'already_posted' });
        expect(codeManagement.createIssueComment).not.toHaveBeenCalled();
        // The handler's 👀 depends on the settings, so they are read first.
        expect(codeBaseConfig.getSkipFeedbackSettings).toHaveBeenCalledTimes(1);
    });

    it('is silenced by the settings even for a reason explained earlier', async () => {
        const { service, codeManagement, executions, codeBaseConfig } = build();
        executions.hasPullRequestExecutionWithDataValue.mockResolvedValue(true);
        codeBaseConfig.getSkipFeedbackSettings.mockResolvedValue({
            showStatusFeedback: false,
            automatedReviewActive: true,
        });

        const outcome = await service.notify(
            context(),
            SkipReason.ONLY_MERGE_COMMITS,
        );

        expect(outcome).toEqual({ status: 'silenced' });
        expect(
            executions.hasPullRequestExecutionWithDataValue,
        ).not.toHaveBeenCalled();
        expect(codeManagement.createIssueComment).not.toHaveBeenCalled();
    });

    it('posts when the earlier-notice lookup fails: a duplicate is better than none', async () => {
        const { service, codeManagement, executions } = build();
        const error = new Error('db down');
        executions.hasPullRequestExecutionWithDataValue.mockRejectedValue(
            error,
        );

        const outcome = await service.notify(context(), SkipReason.DRAFT);

        expect(outcome.status).toBe('posted');
        expect(codeManagement.createIssueComment).toHaveBeenCalledWith({
            organizationAndTeamData: ORG,
            repository: REPO,
            prNumber: 7,
            body: skipNoticeBody(SkipReason.DRAFT, context()),
        });
        expect(loggedMessages('warn')).toContainEqual({
            message:
                'Could not check for an earlier skip notice on the PR, posting it',
            context: 'SkipNoticeService',
            error,
            metadata: logMetadata(SkipReason.DRAFT),
        });
    });

    it('answers a review command every time, without looking for an earlier notice', async () => {
        const { service, codeManagement, executions } = build();
        executions.hasPullRequestExecutionWithDataValue.mockResolvedValue(true);

        const ctx = context({ origin: 'command', triggerCommentId: 99 });

        const outcome = await service.notify(ctx, SkipReason.TOO_MANY_FILES);

        expect(outcome.status).toBe('posted');
        expect(
            executions.hasPullRequestExecutionWithDataValue,
        ).not.toHaveBeenCalled();
        expect(codeManagement.createIssueComment).toHaveBeenCalledWith({
            organizationAndTeamData: ORG,
            repository: REPO,
            prNumber: 7,
            body: skipNoticeBody(SkipReason.TOO_MANY_FILES, ctx),
        });
    });

    it('threads the answer to a command under it on Bitbucket', async () => {
        const { service, codeManagement } = build();
        const ctx = context({
            origin: 'command',
            triggerCommentId: '99',
            platformType: PlatformType.BITBUCKET,
        });

        await service.notify(ctx, SkipReason.TOO_MANY_FILES);

        expect(codeManagement.createResponseToComment).toHaveBeenCalledWith({
            organizationAndTeamData: ORG,
            repository: REPO,
            prNumber: 7,
            inReplyToId: 99,
            body: skipNoticeBody(SkipReason.TOO_MANY_FILES, ctx),
        });
        expect(codeManagement.createIssueComment).not.toHaveBeenCalled();
    });

    it('posts a top-level comment for an automatic skip on Bitbucket', async () => {
        const { service, codeManagement } = build();

        const ctx = context({ platformType: PlatformType.BITBUCKET });

        await service.notify(ctx, SkipReason.ONLY_MERGE_COMMITS);

        expect(codeManagement.createIssueComment).toHaveBeenCalledWith({
            organizationAndTeamData: ORG,
            repository: REPO,
            prNumber: 7,
            body: skipNoticeBody(SkipReason.ONLY_MERGE_COMMITS, ctx),
        });
        expect(codeManagement.createResponseToComment).not.toHaveBeenCalled();
    });

    describe('a skip decided before the review loaded its config', () => {
        it('reads the settings the review would use, for the PR files', async () => {
            const { service, codeBaseConfig, pullRequests } = build();
            const ctx = context();

            await service.notify(ctx, SkipReason.ONLY_MERGE_COMMITS);

            expect(pullRequests.getChangedFilesMetadata).toHaveBeenCalledWith(
                ORG,
                REPO,
                ctx.pullRequest,
            );
            expect(codeBaseConfig.getSkipFeedbackSettings).toHaveBeenCalledWith(
                ORG,
                { id: 'repo-1', name: 'hive-inventory' },
                [{ filename: 'src/hives.ts' }],
            );
        });

        it.each([
            [
                'status feedback off',
                { showStatusFeedback: false, automatedReviewActive: true },
            ],
            [
                'automated review off',
                { showStatusFeedback: true, automatedReviewActive: false },
            ],
        ])('is silenced by %s', async (_label, settings) => {
            const { service, codeManagement, codeBaseConfig } = build();
            codeBaseConfig.getSkipFeedbackSettings.mockResolvedValue(settings);

            const outcome = await service.notify(
                context(),
                SkipReason.ONLY_MERGE_COMMITS,
            );

            expect(outcome).toEqual({ status: 'silenced' });
            expect(codeManagement.createIssueComment).not.toHaveBeenCalled();
            expect(loggedMessages('log')).toContainEqual({
                message:
                    'Skip notice not posted: the repository silences skip feedback',
                context: 'SkipNoticeService',
                metadata: logMetadata(SkipReason.ONLY_MERGE_COMMITS, settings),
            });
        });

        it('holds the feedback when kodus-config.yml cannot be read', async () => {
            const { service, codeManagement, codeBaseConfig } = build();
            const error = new KodusConfigFileReadError(new Error('HTTP 502'));
            codeBaseConfig.getSkipFeedbackSettings.mockRejectedValue(error);

            const outcome = await service.notify(
                context(),
                SkipReason.REBASE_NO_CHANGES,
            );

            expect(outcome).toEqual({ status: 'held' });
            expect(codeManagement.createIssueComment).not.toHaveBeenCalled();
            expect(loggedMessages('warn')).toContainEqual({
                message:
                    'Skip feedback held until the next run: the repository settings could not be read',
                context: 'SkipNoticeService',
                error,
                metadata: logMetadata(SkipReason.REBASE_NO_CHANGES),
            });
        });

        it('holds the notice when the PR files cannot be read', async () => {
            const { service, codeManagement, pullRequests } = build();
            pullRequests.getChangedFilesMetadata.mockRejectedValue(
                Object.assign(new Error('rate limited'), { status: 429 }),
            );

            const outcome = await service.notify(
                context(),
                SkipReason.PROVIDER_RATE_LIMITED,
            );

            expect(outcome).toEqual({ status: 'held' });
            expect(codeManagement.createIssueComment).not.toHaveBeenCalled();
        });
    });

    it('uses the loaded config for a later skip, without reading the settings again', async () => {
        const { service, codeBaseConfig, pullRequests } = build();

        const outcome = await service.notify(
            context({ codeReviewConfig: { showStatusFeedback: true } }),
            SkipReason.DRAFT,
        );

        expect(outcome.status).toBe('posted');
        expect(codeBaseConfig.getSkipFeedbackSettings).not.toHaveBeenCalled();
        expect(pullRequests.getChangedFilesMetadata).not.toHaveBeenCalled();
    });

    it('reports a post the platform did not take, so no flag is set', async () => {
        const { service, codeManagement } = build();
        codeManagement.createIssueComment.mockResolvedValue(null);

        const outcome = await service.notify(context(), SkipReason.DRAFT);

        expect(outcome).toEqual({ status: 'failed' });
        expect(loggedMessages('warn')).toContainEqual({
            message: 'The platform did not take the skip notice',
            context: 'SkipNoticeService',
            metadata: logMetadata(SkipReason.DRAFT),
        });
    });

    it('reports a post that threw, so no flag is set', async () => {
        const { service, codeManagement } = build();
        const error = new Error('HTTP 500');
        codeManagement.createIssueComment.mockRejectedValue(error);

        const outcome = await service.notify(context(), SkipReason.DRAFT);

        expect(outcome).toEqual({ status: 'failed' });
        expect(loggedMessages('error')).toContainEqual({
            message: 'Error posting the skip notice on the PR',
            context: 'SkipNoticeService',
            error,
            metadata: logMetadata(SkipReason.DRAFT),
        });
    });
});
