import {
    RELINK_IF_DANGLING_SQL,
    RepositoryRepository,
} from './repository.repository';

describe('RepositoryRepository.findOrCreate', () => {
    it('relinks the record another insert won the race for', async () => {
        const winner = {
            uuid: 'rec-1',
            integrationConfigId: 'team-1',
            externalId: '7',
            platform: 'GITLAB',
        };
        const repo = {
            findOne: jest
                .fn()
                .mockResolvedValueOnce(null)
                .mockResolvedValueOnce(winner),
            create: jest.fn((model) => model),
            save: jest.fn().mockRejectedValue({ code: '23505' }),
            query: jest.fn().mockResolvedValue([{ uuid: 'rec-1' }]),
        };
        const repositories = new RepositoryRepository(repo as any);

        const found = await repositories.findOrCreate({
            integrationConfigId: 'repos-config-1',
            externalId: '7',
            name: 'api',
            fullName: 'acme/api',
            platform: 'GITLAB',
        });

        expect(repo.query).toHaveBeenCalledWith(RELINK_IF_DANGLING_SQL, [
            'repos-config-1',
            'rec-1',
        ]);
        expect(found.integrationConfigId).toBe('repos-config-1');
    });
});
