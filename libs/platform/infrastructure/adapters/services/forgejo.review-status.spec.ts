jest.mock('@llamaduck/forgejo-ts', () => ({
    ...jest.requireActual('@llamaduck/forgejo-ts'),
    repoListPullReviews: jest.fn(),
    userGetCurrent: jest.fn(),
}));

import { repoListPullReviews, userGetCurrent } from '@llamaduck/forgejo-ts';

import { PullRequestReviewState } from '@libs/platform/domain/platformIntegrations/types/codeManagement/pullRequests.type';
import { ForgejoService } from './forgejo.service';

const service = (() => {
    const s = Object.create(ForgejoService.prototype) as any;
    const logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };
    const own = {
        logger,
        getAuthDetails: jest.fn().mockResolvedValue({}),
        extractRepoInfo: () => ({ owner: 'acme', repo: 'api' }),
        createForgejoClient: () => ({}),
        paginate: async (fetchPage: (p: number, l: number) => unknown) =>
            fetchPage(1, 50),
    };
    for (const [k, v] of Object.entries(own))
        Object.defineProperty(s, k, { value: v, writable: true });
    return s;
})();

const params = {
    organizationAndTeamData: { organizationId: 'org-1', teamId: 'team-1' },
    repository: { name: 'acme/api' },
    prNumber: 7,
};

describe('ForgejoService getReviewStatusByPullRequest', () => {
    beforeEach(() => {
        jest.mocked(repoListPullReviews).mockReset();
        jest.mocked(userGetCurrent).mockResolvedValue({
            data: { id: 1 },
        } as any);
    });

    it('asks the client to throw, so a 429/5xx is not read as an empty list', async () => {
        jest.mocked(repoListPullReviews).mockResolvedValue({
            data: [],
        } as any);
        await service.getReviewStatusByPullRequest(params);
        expect(repoListPullReviews).toHaveBeenCalledWith(
            expect.objectContaining({ throwOnError: true }),
        );
    });

    it('returns null, not NONE, when the reviews cannot be read', async () => {
        jest.mocked(repoListPullReviews).mockRejectedValue(new Error('429'));
        expect(await service.getReviewStatusByPullRequest(params)).toBeNull();
    });

    it('still returns NONE for a PR the token user has not reviewed', async () => {
        jest.mocked(repoListPullReviews).mockResolvedValue({
            data: [],
        } as any);
        expect(await service.getReviewStatusByPullRequest(params)).toBe(
            PullRequestReviewState.NONE,
        );
    });
});
