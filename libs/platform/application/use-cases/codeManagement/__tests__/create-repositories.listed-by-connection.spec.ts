import { BadRequestException } from '@nestjs/common';

import { IntegrationConfigKey } from '@libs/core/domain/enums/Integration-config-key.enum';
import { STATUS } from '@libs/core/infrastructure/config/types/database/status.type';

import {
    CreateRepositoriesUseCase,
    REPOSITORIES_NOT_LISTED_ERROR_KEY,
} from '../create-repositories';

/**
 * The repository id in a selection is what later decides which workspace a
 * webhook delivery belongs to, so a selection may only hold repositories the
 * connection itself lists at the provider.
 */
describe('CreateRepositoriesUseCase — the connection lists what it selects', () => {
    const OWN = {
        id: '100',
        name: 'app',
        full_name: 'acme/app',
        http_url: 'https://github.com/acme/app',
        organizationName: 'acme',
        visibility: 'private',
        default_branch: 'main',
    };

    const build = (
        options: {
            listed?: Array<Record<string, unknown>>;
            stored?: Array<Record<string, unknown>>;
            cache?: boolean;
        } = {},
    ) => {
        const codeManagementService = {
            createOrUpdateIntegrationConfig: jest
                .fn()
                .mockResolvedValue(undefined),
            getTypeIntegration: jest.fn().mockResolvedValue('github'),
            getRepositories: jest
                .fn()
                .mockResolvedValue(options.listed ?? [OWN]),
        };
        const cached = new Map<string, unknown>();
        const cacheService = {
            getFromCache: jest.fn(async (key: string) => cached.get(key)),
            addToCache: jest.fn(async (key: string, value: unknown) => {
                cached.set(key, value);
            }),
        };

        const useCase = new CreateRepositoriesUseCase(
            {
                findById: jest.fn().mockResolvedValue({
                    uuid: 'team-1',
                    status: STATUS.ACTIVE,
                }),
                find: jest.fn().mockResolvedValue([]),
                update: jest.fn(),
            } as any,
            {} as any,
            { execute: jest.fn().mockResolvedValue([]) } as any,
            { execute: jest.fn().mockResolvedValue(undefined) } as any,
            codeManagementService as any,
            { execute: jest.fn().mockResolvedValue(undefined) } as any,
            {
                findIntegrationConfigFormatted: jest.fn(async (key: string) =>
                    key === IntegrationConfigKey.REPOSITORIES
                        ? (options.stored ?? [])
                        : null,
                ),
                findByOrganizationAndConfigKey: jest.fn().mockResolvedValue([]),
            } as any,
            {
                startHistoricalBackfill: jest.fn(),
                registerRepositoryRecords: jest.fn().mockResolvedValue([]),
                enqueueAstBuild: jest.fn(),
            } as any,
            {
                user: { organization: { uuid: 'org-1' }, uuid: 'user-1' },
            } as any,
            {
                repositoryConnected: jest.fn(),
                repositoriesSelected: jest.fn(),
            } as any,
            {
                resolveCodeManagementConnection: jest.fn().mockResolvedValue({
                    integration: { uuid: 'conn-1', platform: 'GITHUB' },
                    platform: 'GITHUB',
                    ambiguous: false,
                }),
                find: jest.fn().mockResolvedValue([]),
            } as any,
            options.cache === false ? undefined : (cacheService as any),
        );

        const save = (
            repositories: Array<Record<string, unknown>>,
            extra: Record<string, unknown> = {},
        ) =>
            useCase.execute({
                teamId: 'team-1',
                type: 'replace',
                repositories,
                ...extra,
            });
        const saved = () =>
            codeManagementService.createOrUpdateIntegrationConfig.mock
                .calls[0]?.[0]?.configValue;

        return { save, saved, codeManagementService, cacheService };
    };

    it('saves a repository the connection lists', async () => {
        const { save, saved, codeManagementService } = build();

        await save([{ ...OWN, selected: true }]);

        expect(saved()).toEqual([{ ...OWN, selected: true }]);
        expect(codeManagementService.getRepositories).toHaveBeenCalledWith({
            organizationAndTeamData: {
                organizationId: 'org-1',
                teamId: 'team-1',
                integrationId: 'conn-1',
            },
            options: { interactive: true },
        });
    });

    it.each([
        ['an id the connection does not list', { id: '999', name: 'other' }],
        [
            'an id the connection does not list, named after one it does',
            { ...OWN, id: '999' },
        ],
        ['an id given as a number', { id: 999, name: 'other' }],
        ['an entry with no id', { name: 'app' }],
    ])('refuses %s, and saves nothing', async (_name, repository) => {
        const { save, codeManagementService } = build();

        const attempt = save([{ ...OWN, selected: true }, repository]);

        await expect(attempt).rejects.toThrow(BadRequestException);
        await expect(attempt).rejects.toMatchObject({
            response: { error_key: REPOSITORIES_NOT_LISTED_ERROR_KEY },
        });
        expect(
            codeManagementService.createOrUpdateIntegrationConfig,
        ).not.toHaveBeenCalled();
    });

    it('refuses every addition when the provider lists nothing', async () => {
        const { save, codeManagementService } = build({ listed: [] });

        await expect(save([{ ...OWN, selected: true }])).rejects.toThrow(
            BadRequestException,
        );
        expect(
            codeManagementService.createOrUpdateIntegrationConfig,
        ).not.toHaveBeenCalled();
    });

    it('stores what the provider says about a repository, not what the request says', async () => {
        const { save, saved } = build();

        await save([
            {
                id: '100',
                name: 'renamed-by-request',
                full_name: 'someone-else/app',
                http_url: 'https://git.other.example/someone-else/app',
                organizationName: 'someone-else',
                visibility: 'public',
                default_branch: 'other',
                selected: true,
                directories: [{ id: 'd1' }],
            },
        ]);

        expect(saved()).toEqual([
            { ...OWN, selected: true, directories: [{ id: 'd1' }] },
        ]);
    });

    it('does not store another spelling of the name that the request sends', async () => {
        const { save, saved } = build();

        await save([{ ...OWN, fullName: 'someone-else/app', selected: true }]);

        expect(saved()).toEqual([{ ...OWN, selected: true }]);
    });

    it('does not store it on a repository that is already stored either', async () => {
        const { save, saved, codeManagementService } = build({
            stored: [{ ...OWN, selected: true }],
        });

        await save([{ ...OWN, fullName: 'someone-else/app', selected: true }]);

        expect(codeManagementService.getRepositories).not.toHaveBeenCalled();
        expect(saved()).toEqual([{ ...OWN, selected: true }]);
    });

    describe('a connection whose listing leaves a field out', () => {
        // The shape of a listing with no `full_name` and no `default_branch`.
        const LISTED = {
            id: 'r1',
            name: 'mine',
            http_url: 'https://dev.example.test/acme/p/_git/mine',
            organizationName: 'p',
            visibility: 'private',
            project: { id: 'p1', name: 'p' },
        };

        it('does not take that field from the request', async () => {
            const { save, saved } = build({ listed: [LISTED] });

            await save([
                {
                    ...LISTED,
                    full_name: 'another/repository',
                    default_branch: 'other',
                    workspaceId: 'ws-other',
                    selected: true,
                },
            ]);

            expect(saved()).toEqual([{ ...LISTED, selected: true }]);
        });

        it('does not take it from the request on a repository that is already stored either', async () => {
            const { save, saved } = build({
                listed: [LISTED],
                stored: [{ ...LISTED, selected: true }],
            });

            await save([
                {
                    ...LISTED,
                    full_name: 'another/repository',
                    selected: true,
                },
            ]);

            expect(saved()).toEqual([{ ...LISTED, selected: true }]);
        });
    });

    it('stores no field of the request that a listing does not carry', async () => {
        const { save, saved } = build();

        await save([
            {
                ...OWN,
                selected: true,
                language: 'TypeScript',
                owner: { login: 'someone-else' },
                connectionId: 'another-connection',
                anything: 'else',
            },
        ]);

        expect(saved()).toEqual([
            { ...OWN, selected: true, language: 'TypeScript' },
        ]);
    });

    it('keeps what is already stored beside the identity of a repository', async () => {
        const { save, saved, codeManagementService } = build({
            stored: [{ ...OWN, selected: true, language: 'Go', note: 'kept' }],
        });

        await save([{ id: '100', name: 'app', selected: true, extra: 'x' }]);

        expect(codeManagementService.getRepositories).not.toHaveBeenCalled();
        expect(saved()).toEqual([
            { ...OWN, selected: true, language: 'Go', note: 'kept' },
        ]);
    });

    it('does not ask the provider when the selection only repeats what is stored', async () => {
        const { save, saved, codeManagementService } = build({
            stored: [{ ...OWN, selected: true }],
        });

        await save([{ id: 100, name: 'app', selected: true }]);

        expect(codeManagementService.getRepositories).not.toHaveBeenCalled();
        expect(saved()).toEqual([{ ...OWN, selected: true }]);
    });

    it('asks the provider when a stored repository comes back with another address', async () => {
        const { save, saved, codeManagementService } = build({
            stored: [{ ...OWN, selected: true }],
        });

        await save([
            {
                ...OWN,
                http_url: 'https://git.other.example/acme/app',
                selected: true,
            },
        ]);

        expect(codeManagementService.getRepositories).toHaveBeenCalledTimes(1);
        expect(saved()).toEqual([{ ...OWN, selected: true }]);
    });

    it('refuses a stored repository that comes back with another address once the connection no longer lists it', async () => {
        const { save, codeManagementService } = build({
            stored: [{ ...OWN, selected: true }],
            listed: [{ id: '200', name: 'unrelated' }],
        });

        await expect(
            save([{ ...OWN, http_url: 'https://git.other.example/acme/app' }]),
        ).rejects.toThrow(BadRequestException);
        expect(
            codeManagementService.createOrUpdateIntegrationConfig,
        ).not.toHaveBeenCalled();
    });

    it('keeps a stored repository the connection no longer lists, as stored, when another one is added', async () => {
        const gone = {
            id: '50',
            name: 'archived',
            http_url: 'https://github.com/acme/archived',
        };
        const { save, saved } = build({ stored: [gone] });

        await save([gone, { id: '100', selected: true }]);

        expect(saved()).toEqual([gone, { ...OWN, selected: true }]);
    });

    it('lists once for the chunks of one save', async () => {
        const second = { ...OWN, id: '101', name: 'api' };
        const { save, codeManagementService } = build({
            listed: [OWN, second],
        });

        await save([OWN], { deferWebhooks: true, type: 'append' });
        await save([second], { type: 'append' });

        expect(codeManagementService.getRepositories).toHaveBeenCalledTimes(1);
    });

    it('works without a cache', async () => {
        const { save, saved } = build({ cache: false });

        await save([{ id: '100', selected: true }]);

        expect(saved()).toEqual([{ ...OWN, selected: true }]);
    });

    it('takes a selection an internal caller built from the listing as it is', async () => {
        const { save, saved, codeManagementService } = build({ listed: [] });

        await save([{ ...OWN, selected: true }], { listedByProvider: true });

        expect(codeManagementService.getRepositories).not.toHaveBeenCalled();
        expect(saved()).toEqual([{ ...OWN, selected: true }]);
    });
});
