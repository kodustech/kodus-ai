jest.mock('@llamaduck/forgejo-ts', () => ({
    ...jest.requireActual('@llamaduck/forgejo-ts'),
    repoCreatePullReview: jest.fn(),
}));

import { repoCreatePullReview } from '@llamaduck/forgejo-ts';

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
    repository: { name: 'acme/api' },
    prNumber: 7,
};

describe('ForgejoService approvePullRequest', () => {
    const service = make({
        getAuthDetails: jest.fn().mockResolvedValue({}),
        extractRepoInfo: () => ({ owner: 'acme', repo: 'api' }),
        createForgejoClient: () => ({}),
    });

    beforeEach(() => jest.mocked(repoCreatePullReview).mockReset());

    it('asks the client to throw on a 4xx/5xx, so a refusal is not read as an approval', async () => {
        jest.mocked(repoCreatePullReview).mockResolvedValue({
            data: { id: 1 },
        } as any);
        await service.approvePullRequest(params);
        expect(repoCreatePullReview).toHaveBeenCalledWith(
            expect.objectContaining({ throwOnError: true }),
        );
    });

    it('rethrows what the client throws', async () => {
        jest.mocked(repoCreatePullReview).mockRejectedValue(new Error('429'));
        await expect(service.approvePullRequest(params)).rejects.toThrow('429');
    });
});
