jest.mock(
    '@libs/issues/application/use-cases/generate-issues-from-pr-closed.use-case',
    () => ({
        GenerateIssuesFromPrClosedUseCase: class GenerateIssuesFromPrClosedUseCase {},
    }),
);
jest.mock(
    '@libs/platform/application/use-cases/codeManagement/chatWithKodyFromGit.use-case',
    () => ({
        ChatWithKodyFromGitUseCase: class ChatWithKodyFromGitUseCase {},
    }),
);

import { PlatformType } from '@libs/core/domain/enums/platform-type.enum';
import { BitbucketPullRequestHandler } from './bitbucketPullRequest.handler';

describe('BitbucketPullRequestHandler approval re-check', () => {
    const organizationAndTeamData = {
        organizationId: 'org-1',
        teamId: 'team-1',
    };
    let webhookContextService: { getContext: jest.Mock };
    let savePullRequest: { execute: jest.Mock };
    let enqueueCodeReview: { execute: jest.Mock };
    let approvalRecheck: { recheck: jest.Mock };

    const make = (withRecheck = true) =>
        new BitbucketPullRequestHandler(
            webhookContextService as any,
            {} as any, // pullRequestsService
            savePullRequest as any,
            {} as any, // chatWithKodyFromGitUseCase
            {} as any, // codeManagement
            {} as any, // generateIssuesFromPrClosedUseCase
            {} as any, // eventEmitter
            enqueueCodeReview as any,
            {} as any, // enqueueImplementationCheckUseCase
            {} as any, // outboxRepository
            undefined, // enqueueAstGraphUpdateOnMergedUseCase
            undefined, // runtimeGate
            withRecheck ? (approvalRecheck as any) : undefined,
        );

    const resolved = (state = 'OPEN') => ({
        platformType: PlatformType.BITBUCKET,
        event: 'pullrequest:comment_resolved',
        correlationId: 'corr-1',
        payload: {
            isDataCenterEvent: false,
            comment: { id: 555 },
            pullrequest: { id: 42, state },
            repository: {
                uuid: '{repo-uuid}',
                name: 'repo',
                full_name: 'ws/repo',
            },
            actor: { uuid: '{user}' },
        },
    });

    beforeEach(() => {
        webhookContextService = {
            getContext: jest.fn().mockResolvedValue({
                organizationAndTeamData,
                teamAutomationId: 'ta-1',
            }),
        };
        savePullRequest = { execute: jest.fn() };
        enqueueCodeReview = { execute: jest.fn() };
        approvalRecheck = {
            recheck: jest.fn().mockResolvedValue({ outcome: 'approved' }),
        };
    });

    it('re-checks the PR when one of its comments is resolved', async () => {
        const handler = make();
        const params = resolved();

        expect(handler.canHandle(params as any)).toBe(true);
        await handler.execute(params as any);

        expect(approvalRecheck.recheck).toHaveBeenCalledWith({
            platformType: PlatformType.BITBUCKET,
            organizationAndTeamData,
            teamAutomationId: 'ta-1',
            repository: { id: 'repo-uuid', name: 'repo' },
            prNumber: 42,
            trigger: { kind: 'thread_resolved', commentId: '555' },
            correlationId: 'corr-1',
        });
        expect(savePullRequest.execute).not.toHaveBeenCalled();
        expect(enqueueCodeReview.execute).not.toHaveBeenCalled();
    });

    it('hands the signature the delivery carried to the context lookup', async () => {
        const signature = { kind: 'hmac', digest: 'ab', rawBody: 'e30=' };

        await make().execute({ ...resolved(), signature } as any);

        expect(webhookContextService.getContext.mock.calls).toEqual([
            [
                PlatformType.BITBUCKET,
                'repo-uuid',
                expect.objectContaining({ signature }),
            ],
        ]);
    });

    it.each(['MERGED', 'DECLINED'])(
        'does not re-check a %s PR',
        async (state) => {
            await make().execute(resolved(state) as any);

            expect(approvalRecheck.recheck).not.toHaveBeenCalled();
        },
    );

    it('does not re-check a repository Kody does not review', async () => {
        webhookContextService.getContext.mockResolvedValue(null);

        await make().execute(resolved() as any);

        expect(approvalRecheck.recheck).not.toHaveBeenCalled();
    });

    it('leaves resolved comments to the cron where the re-check is not provided', () => {
        expect(make(false).canHandle(resolved() as any)).toBe(false);
    });
});
