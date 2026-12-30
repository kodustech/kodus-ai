jest.mock('@llamaduck/forgejo-ts', () => ({
    ...jest.requireActual('@llamaduck/forgejo-ts'),
    repoCreatePullReview: jest.fn(),
}));

import { repoCreatePullReview } from '@llamaduck/forgejo-ts';

import { PullRequestState } from '@libs/core/domain/enums/pullRequestState.enum';
import { PullRequestReviewState } from '@libs/platform/domain/platformIntegrations/types/codeManagement/pullRequests.type';
import { ForgejoService } from './forgejo.service';

const make = (overrides: Record<string, unknown>) => {
    const service = Object.create(ForgejoService.prototype) as any;
    const logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };
    for (const [key, value] of Object.entries({ logger, ...overrides })) {
        Object.defineProperty(service, key, { value, writable: true });
    }
    return service;
};

const params = {
    organizationAndTeamData: { organizationId: 'org-1', teamId: 'team-1' },
    repository: { id: '1', name: 'acme/api' },
    prNumber: 7,
};

describe('ForgejoService checkIfPullRequestShouldBeApproved', () => {
    let service: any;

    beforeEach(() => {
        jest.mocked(repoCreatePullReview).mockReset();
        jest.mocked(repoCreatePullReview).mockResolvedValue({
            data: { id: 1 },
        } as any);
        service = make({
            getPullRequest: jest.fn().mockResolvedValue({
                state: PullRequestState.OPENED,
                isDraft: false,
            }),
            getReviewStatusByPullRequest: jest
                .fn()
                .mockResolvedValue(PullRequestReviewState.NONE),
            getAuthDetails: jest.fn().mockResolvedValue({}),
            extractRepoInfo: () => ({ owner: 'acme', repo: 'api' }),
            createForgejoClient: () => ({}),
        });
    });

    it('submits the approval when an open PR is not approved by Kody yet', async () => {
        const result = await service.checkIfPullRequestShouldBeApproved(params);

        expect(result).toEqual({ shouldApprove: true });
        expect(repoCreatePullReview).toHaveBeenCalledTimes(1);
        expect(repoCreatePullReview).toHaveBeenCalledWith(
            expect.objectContaining({
                throwOnError: true,
                path: { owner: 'acme', repo: 'api', index: 7 },
                body: expect.objectContaining({ event: 'APPROVED' }),
            }),
        );
    });

    it('does not submit a second approval when Kody already approved the PR', async () => {
        service.getReviewStatusByPullRequest.mockResolvedValue(
            PullRequestReviewState.APPROVED,
        );

        const result = await service.checkIfPullRequestShouldBeApproved(params);

        expect(result).toEqual({ shouldApprove: true });
        expect(repoCreatePullReview).not.toHaveBeenCalled();
    });

    it('does not approve a draft PR and says why', async () => {
        service.getPullRequest.mockResolvedValue({
            state: PullRequestState.OPENED,
            isDraft: true,
        });

        const result = await service.checkIfPullRequestShouldBeApproved(params);

        expect(result).toEqual({
            shouldApprove: false,
            reason: 'PR is a draft',
        });
        expect(repoCreatePullReview).not.toHaveBeenCalled();
    });

    it('does not approve a closed PR', async () => {
        service.getPullRequest.mockResolvedValue({
            state: PullRequestState.CLOSED,
            isDraft: false,
        });

        const result = await service.checkIfPullRequestShouldBeApproved(params);

        expect(result).toEqual({ shouldApprove: false, reason: undefined });
        expect(repoCreatePullReview).not.toHaveBeenCalled();
    });

    it('returns null instead of throwing when the approval is refused', async () => {
        jest.mocked(repoCreatePullReview).mockRejectedValue(new Error('403'));

        expect(
            await service.checkIfPullRequestShouldBeApproved(params),
        ).toBeNull();
    });
});
