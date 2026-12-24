import { NotFoundException } from '@nestjs/common';
import { IntegrationCategory } from '@libs/core/domain/enums/integration-category.enum';

import { GetIntegrationConfigsByIntegrationCategoryUseCase } from '../getIntegrationConfigsByIntegrationCategory.use-case';

jest.mock('@libs/core/log/logger', () => ({
    createLogger: () => ({ log: jest.fn(), warn: jest.fn(), error: jest.fn() }),
}));

const build = (reposByConnection: Record<string, Array<{ id: string }>>) => {
    const connections = Object.keys(reposByConnection).map((uuid) => ({
        uuid,
    }));
    const integrationService = {
        find: jest.fn().mockResolvedValue(connections),
        findOne: jest.fn(async (filter: any) =>
            connections.find((c) => c.uuid === filter.uuid),
        ),
    };
    const integrationConfigService = {
        find: jest.fn(async (filter: any) => [
            {
                configKey: 'repositories',
                configValue: reposByConnection[filter.integration.uuid],
            },
        ]),
    };
    const useCase = new GetIntegrationConfigsByIntegrationCategoryUseCase(
        integrationService as any,
        integrationConfigService as any,
        { user: { organization: { uuid: 'org-1' } } } as any,
    );
    return { useCase };
};

describe('GetIntegrationConfigsByIntegrationCategoryUseCase — Git connections', () => {
    it('projects only display fields after restricting readable connections', async () => {
        const repo = {
            id: '1',
            name: 'api',
            organizationName: 'org',
            http_url: 'unused',
        };
        const { useCase } = build({ a: [repo], b: [repo] });
        const result = await useCase.execute({
            teamId: 'team-1',
            integrationCategory: IntegrationCategory.CODE_MANAGEMENT,
            readableConnectionIds: ['b'],
            repositoryList: true,
        });
        expect(result).toEqual([
            {
                configKey: 'repositories',
                configValue: [
                    {
                        id: '1',
                        name: 'api',
                        organizationName: 'org',
                        connectionId: 'b',
                    },
                ],
            },
        ]);
    });
    it('lists every connection’s repositories, each tagged with its connection', async () => {
        const { useCase } = build({
            'gh-a': [{ id: '1' }],
            'gl-b': [{ id: '2' }],
        });

        const result = await useCase.execute({
            teamId: 'team-1',
            integrationCategory: IntegrationCategory.CODE_MANAGEMENT,
        });

        expect(result).toEqual([
            {
                configKey: 'repositories',
                configValue: [
                    { id: '1', connectionId: 'gh-a' },
                    { id: '2', connectionId: 'gl-b' },
                ],
            },
        ]);
    });

    it('leaves a stored personal access token out of the answer', async () => {
        const integrationConfigService = {
            find: jest.fn(async () => [
                { configKey: 'code_management_pat', configValue: 'glpat-x' },
                { configKey: 'repositories', configValue: [{ id: '1' }] },
            ]),
        };
        const useCase = new GetIntegrationConfigsByIntegrationCategoryUseCase(
            { find: jest.fn().mockResolvedValue([{ uuid: 'gl-a' }]) } as any,
            integrationConfigService as any,
            { user: { organization: { uuid: 'org-1' } } } as any,
        );

        const result = await useCase.execute({
            teamId: 'team-1',
            integrationCategory: IntegrationCategory.CODE_MANAGEMENT,
        });

        expect(JSON.stringify(result)).not.toContain('glpat-x');
        expect(result).toEqual([
            {
                configKey: 'repositories',
                configValue: [{ id: '1', connectionId: 'gl-a' }],
            },
        ]);
    });

    it('reads the connections together and answers a shared key from the oldest one', async () => {
        const integrationService = {
            find: jest
                .fn()
                .mockResolvedValue([{ uuid: 'gh-old' }, { uuid: 'gl-new' }]),
        };
        let inFlight = 0;
        let peak = 0;
        const integrationConfigService = {
            find: jest.fn(async (filter: any) => {
                inFlight += 1;
                peak = Math.max(peak, inFlight);
                // The oldest connection answers last.
                await new Promise((resolve) =>
                    setTimeout(
                        resolve,
                        filter.integration.uuid === 'gh-old' ? 20 : 0,
                    ),
                );
                inFlight -= 1;
                return [
                    {
                        configKey: 'installationId',
                        configValue: filter.integration.uuid,
                    },
                ];
            }),
        };
        const useCase = new GetIntegrationConfigsByIntegrationCategoryUseCase(
            integrationService as any,
            integrationConfigService as any,
            { user: { organization: { uuid: 'org-1' } } } as any,
        );

        const result = await useCase.execute({
            teamId: 'team-1',
            integrationCategory: IntegrationCategory.CODE_MANAGEMENT,
        });

        expect(peak).toBe(2);
        expect(result).toEqual([
            { configKey: 'installationId', configValue: 'gh-old' },
        ]);
    });

    it('reads at most four connections at a time, and fails when one read fails', async () => {
        const connections = Array.from({ length: 9 }, (_, i) => ({
            uuid: `conn-${i}`,
        }));
        let inFlight = 0;
        let peak = 0;
        const read = (fail?: string) =>
            jest.fn(async (filter: any) => {
                inFlight += 1;
                peak = Math.max(peak, inFlight);
                await new Promise((resolve) => setTimeout(resolve, 5));
                inFlight -= 1;
                if (filter.integration.uuid === fail) {
                    throw new Error('db down');
                }
                return [];
            });
        const run = (find: jest.Mock) =>
            new GetIntegrationConfigsByIntegrationCategoryUseCase(
                { find: jest.fn().mockResolvedValue(connections) } as any,
                { find } as any,
                { user: { organization: { uuid: 'org-1' } } } as any,
            ).execute({
                teamId: 'team-1',
                integrationCategory: IntegrationCategory.CODE_MANAGEMENT,
            });

        const find = read();
        await expect(run(find)).resolves.toEqual([]);
        expect(find.mock.calls.map(([filter]) => filter)).toEqual(
            connections.map(({ uuid }) => ({
                integration: { uuid },
                team: { uuid: 'team-1' },
            })),
        );
        expect(peak).toBe(4);

        await expect(run(read('conn-7'))).rejects.toThrow('db down');
    });

    it('lists only the named connection’s configs', async () => {
        const { useCase } = build({
            'gh-a': [{ id: '1' }],
            'gl-b': [{ id: '2' }],
        });

        const result = await useCase.execute({
            teamId: 'team-1',
            integrationCategory: IntegrationCategory.CODE_MANAGEMENT,
            connectionId: 'gl-b',
        });

        expect(result).toEqual([
            {
                configKey: 'repositories',
                configValue: [{ id: '2', connectionId: 'gl-b' }],
            },
        ]);
    });

    it('refuses a named connection that is not in the workspace instead of answering it has nothing', async () => {
        const { useCase } = build({ 'gh-a': [{ id: '1' }] });

        await expect(
            useCase.execute({
                teamId: 'team-1',
                integrationCategory: IntegrationCategory.CODE_MANAGEMENT,
                connectionId: 'removed',
            }),
        ).rejects.toBeInstanceOf(NotFoundException);
    });
});
