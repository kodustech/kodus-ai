import { BadRequestException } from '@nestjs/common';
import { REQUEST } from '@nestjs/core';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Test, TestingModule } from '@nestjs/testing';

import { IntegrationConfigKey } from '@libs/core/domain/enums/Integration-config-key.enum';
import { PERMISSIONS_SERVICE_TOKEN } from '@libs/identity/domain/permissions/contracts/permissions.service.contract';
import { USER_SERVICE_TOKEN } from '@libs/identity/domain/user/contracts/user.service.contract';
import { INTEGRATION_CONFIG_SERVICE_TOKEN } from '@libs/integrations/domain/integrationConfigs/contracts/integration-config.service.contracts';

import { AssignReposUseCase } from './assign-repos.use-case';

jest.mock('@libs/core/log/logger', () => ({
    createLogger: () => ({
        log: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
        debug: jest.fn(),
    }),
}));

describe('AssignReposUseCase — a workspace with several Git connections', () => {
    const build = async () => {
        const permissions = {
            findOne: jest.fn().mockResolvedValue({
                uuid: 'perm-1',
                permissions: { assignedRepositoryIds: [] },
            }),
            create: jest.fn(),
            update: jest.fn().mockResolvedValue(undefined),
        };
        const integrationConfigs = {
            findAllOfTeamByConfigKey: jest.fn().mockResolvedValue([
                {
                    integration: { uuid: 'conn-a' },
                    configValue: [{ id: 'repo-a', name: 'storefront' }],
                },
                {
                    integration: { uuid: 'conn-b' },
                    configValue: [{ id: 'repo-b', name: 'billing' }],
                },
            ]),
        };

        const module: TestingModule = await Test.createTestingModule({
            providers: [
                AssignReposUseCase,
                {
                    provide: USER_SERVICE_TOKEN,
                    useValue: {
                        findOne: jest.fn().mockResolvedValue({
                            uuid: 'user-1',
                            organization: { uuid: 'org-1' },
                        }),
                    },
                },
                { provide: PERMISSIONS_SERVICE_TOKEN, useValue: permissions },
                {
                    provide: INTEGRATION_CONFIG_SERVICE_TOKEN,
                    useValue: integrationConfigs,
                },
                { provide: EventEmitter2, useValue: { emit: jest.fn() } },
                {
                    provide: REQUEST,
                    useValue: {
                        user: {
                            uuid: 'owner-1',
                            email: 'owner@example.com',
                            organization: { uuid: 'org-1' },
                        },
                    },
                },
            ],
        }).compile();

        return {
            useCase: module.get(AssignReposUseCase),
            permissions,
            integrationConfigs,
        };
    };

    it('assigns repositories of every connection of the workspace', async () => {
        const { useCase, permissions, integrationConfigs } = await build();

        await expect(
            useCase.execute({
                userId: 'user-1',
                repoIds: ['repo-a', 'repo-b'],
                teamId: 'team-1',
            }),
        ).resolves.toEqual(['repo-a', 'repo-b']);

        expect(
            integrationConfigs.findAllOfTeamByConfigKey,
        ).toHaveBeenCalledWith(IntegrationConfigKey.REPOSITORIES, {
            organizationId: 'org-1',
            teamId: 'team-1',
        });
        expect(permissions.update).toHaveBeenCalledWith('perm-1', {
            permissions: { assignedRepositoryIds: ['repo-a', 'repo-b'] },
        });
    });

    it('assigns a repository of the second connection alone', async () => {
        const { useCase, permissions } = await build();

        await useCase.execute({
            userId: 'user-1',
            repoIds: ['repo-b'],
            teamId: 'team-1',
        });

        expect(permissions.update).toHaveBeenCalledWith('perm-1', {
            permissions: { assignedRepositoryIds: ['repo-b'] },
        });
    });

    it('refuses repositories no connection of the workspace lists as a bad request', async () => {
        const { useCase, permissions } = await build();

        await expect(
            useCase.execute({
                userId: 'user-1',
                repoIds: ['repo-elsewhere'],
                teamId: 'team-1',
            }),
        ).rejects.toBeInstanceOf(BadRequestException);
        expect(permissions.update).not.toHaveBeenCalled();
    });
});
