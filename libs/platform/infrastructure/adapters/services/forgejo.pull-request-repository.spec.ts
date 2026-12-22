const repoGetPullRequest = jest.fn();

jest.mock('@llamaduck/forgejo-ts', () => ({
    ...jest.requireActual('@llamaduck/forgejo-ts'),
    repoGetPullRequest: (...args: unknown[]) => repoGetPullRequest(...args),
}));

import { answersForRepository } from '@libs/platformData/domain/pullRequests/provider-repository-match';

import { ForgejoService } from './forgejo.service';

// Forgejo asks for a PR by `owner/repo`: after a rename, the name can belong
// to a new repository, and only the id in the answer says so.
describe('ForgejoService.getPullRequest — repository that answered', () => {
    const service = Object.create(ForgejoService.prototype) as ForgejoService;

    beforeEach(() => {
        repoGetPullRequest.mockReset();
        Object.defineProperty(service, 'logger', {
            value: { warn: jest.fn(), error: jest.fn(), log: jest.fn() },
            configurable: true,
        });
        jest.spyOn(service as any, 'getAuthDetails').mockResolvedValue({
            host: 'https://git.test',
        });
        jest.spyOn(service, 'createForgejoClient').mockReturnValue({} as never);
    });

    const read = () =>
        service.getPullRequest({
            organizationAndTeamData: {
                organizationId: 'org-1',
                teamId: 'team-1',
            },
            repository: { id: '41', name: 'acme/api' },
            prNumber: 7,
        });

    it('reports the id of the repository in the answer', async () => {
        repoGetPullRequest.mockResolvedValue({
            data: {
                id: 700,
                number: 7,
                state: 'closed',
                merged: true,
                base: { ref: 'main', repo: { id: 99, name: 'api' } },
            },
        });

        const pr = await read();

        expect(pr?.base?.repo?.id).toBe('99');
        expect(answersForRepository(pr!, '41')).toBe(false);
    });

    it('keeps the asked id when the answer carries none', async () => {
        repoGetPullRequest.mockResolvedValue({
            data: { id: 700, number: 7, state: 'open' },
        });

        const pr = await read();

        expect(pr?.base?.repo?.id).toBe('41');
        expect(answersForRepository(pr!, '41')).toBe(true);
    });
});
