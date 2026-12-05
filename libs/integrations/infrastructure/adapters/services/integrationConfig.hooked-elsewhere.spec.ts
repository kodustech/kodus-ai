import { IntegrationConfigService } from './integrationConfig.service';

function make(listings: unknown[]) {
    const repository = {
        findActiveListingsOfRepositories: jest.fn().mockResolvedValue(listings),
    };
    const service = Object.create(IntegrationConfigService.prototype);
    Object.defineProperty(service, 'integrationConfigRepository', {
        value: repository,
    });
    return { service: service as IntegrationConfigService, repository };
}

describe('IntegrationConfigService.repositoryIdsHookedByOtherConnections', () => {
    it('keeps a repository another organization lists on the same server', async () => {
        const { service, repository } = make([
            {
                integrationId: 'other-org-conn',
                platform: 'GITLAB',
                host: null,
                repositoryId: '2',
            },
            {
                integrationId: 'self-hosted',
                platform: 'GITLAB',
                host: 'git.example.com',
                repositoryId: '1',
            },
        ]);

        const kept = await service.repositoryIdsHookedByOtherConnections({
            integrationId: 'deleting-conn',
            platform: 'GITLAB',
            host: null,
            repositoryIds: [1, 2, 3],
        });

        expect([...kept]).toEqual(['2']);
        expect(
            repository.findActiveListingsOfRepositories,
        ).toHaveBeenCalledWith({
            platform: 'GITLAB',
            repositoryIds: ['1', '2', '3'],
            excludeIntegrationId: 'deleting-conn',
        });
    });

    it('asks nothing for an empty selection', async () => {
        const { service, repository } = make([]);
        await expect(
            service.repositoryIdsHookedByOtherConnections({
                integrationId: 'c',
                platform: 'GITHUB',
                repositoryIds: [],
            }),
        ).resolves.toEqual(new Set());
        expect(
            repository.findActiveListingsOfRepositories,
        ).not.toHaveBeenCalled();
    });
});
