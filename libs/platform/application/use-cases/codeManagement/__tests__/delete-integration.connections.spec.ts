import { PrimaryHandover } from '@libs/platform/application/services/billing/connection-billing.service';
jest.mock('@libs/core/log/logger', () => ({
    createLogger: () => ({
        log: jest.fn(),
        error: jest.fn(),
        warn: jest.fn(),
        debug: jest.fn(),
        info: jest.fn(),
    }),
}));

import { BadRequestException } from '@nestjs/common';

import { ParametersKey } from '@libs/core/domain/enums/parameters-key.enum';
import { OrganizationParametersKey } from '@libs/core/domain/enums/organization-parameters-key.enum';

import { DeleteIntegrationUseCase } from '../delete-integration.use-case';

const ORG = 'org-1';
const TEAM = 'team-1';

type Conn = {
    uuid: string;
    team?: string;
    repos?: string[];
    createdAt?: Date;
};

const build = (opts: {
    connections: Conn[];
    centralizedRepositoryId?: string;
}) => {
    const entity = (c: Conn) => ({
        uuid: c.uuid,
        createdAt: c.createdAt,
        platform: 'GITHUB',
        authIntegration: { uuid: `auth-${c.uuid}`, authDetails: {} },
    });
    const inTeam = opts.connections.filter((c) => (c.team ?? TEAM) === TEAM);

    const integrationService = {
        findOne: jest.fn(async (filter: any) => {
            const c = inTeam.find((x) => x.uuid === filter.uuid);
            return c && entity(c);
        }),
        find: jest.fn(async (filter: any) =>
            (filter?.team ? inTeam : opts.connections).map(entity),
        ),
        delete: jest.fn(),
    };
    const integrationConfigService = {
        find: jest.fn(async (filter: any) => {
            const c = opts.connections.find(
                (x) => x.uuid === filter?.integration?.uuid,
            );
            return [
                {
                    uuid: `cfg-${c?.uuid}`,
                    configKey: 'repositories',
                    configValue: (c?.repos ?? []).map((id) => ({ id })),
                },
            ];
        }),
        delete: jest.fn(),
    };
    const codeManagementService = { deleteWebhook: jest.fn() };
    const mcpManagerService = { deleteConnectionByIntegrationId: jest.fn() };
    const createOrUpdateParametersUseCase = { execute: jest.fn() };
    const organizationParametersService = {
        removeConfigValueConnection: jest.fn(async () => undefined),
    };
    const parametersService = {
        findByKey: jest.fn(async () =>
            opts.centralizedRepositoryId
                ? {
                      configValue: {
                          enabled: true,
                          repository: { id: opts.centralizedRepositoryId },
                      },
                  }
                : null,
        ),
    };

    const connectionBilling = {
        detachSeatsBeforeRemoving: jest.fn(async () => undefined),
        reservePlanBeforeRemoving: jest.fn(async () => undefined),
        ensurePrimary: jest.fn(async (): Promise<PrimaryHandover> => ({
            status: 'bound',
            primaryConnectionId: 'gl-b',
        })),
    };
    const authIntegrationService = { delete: jest.fn() };

    const useCase = new (DeleteIntegrationUseCase as any)(
        codeManagementService,
        integrationService,
        authIntegrationService,
        integrationConfigService,
        createOrUpdateParametersUseCase,
        { emit: jest.fn() },
        mcpManagerService,
        { user: { uuid: 'user-1', email: 'owner@example.test' } },
        connectionBilling,
        organizationParametersService,
        parametersService,
    ) as DeleteIntegrationUseCase;

    return {
        useCase,
        integrationService,
        authIntegrationService,
        codeManagementService,
        mcpManagerService,
        createOrUpdateParametersUseCase,
        connectionBilling,
        organizationParametersService,
        parametersService,
    };
};

describe('DeleteIntegrationUseCase — one connection of several', () => {
    it('resets only the connection the caller names', async () => {
        const { useCase, integrationService, codeManagementService } = build({
            connections: [{ uuid: 'gh-a' }, { uuid: 'gh-b' }],
        });

        await useCase.execute({
            organizationId: ORG,
            teamId: TEAM,
            connectionId: 'gh-b',
        });

        expect(integrationService.delete).toHaveBeenCalledTimes(1);
        expect(integrationService.delete).toHaveBeenCalledWith('gh-b');
        expect(codeManagementService.deleteWebhook).toHaveBeenCalledWith({
            organizationAndTeamData: {
                organizationId: ORG,
                teamId: TEAM,
                integrationId: 'gh-b',
            },
        });
    });

    it('asks which connection when the workspace has several and none is named', async () => {
        const { useCase, integrationService } = build({
            connections: [{ uuid: 'gh-a' }, { uuid: 'gh-b' }],
        });

        await expect(
            useCase.execute({ organizationId: ORG, teamId: TEAM }),
        ).rejects.toThrow(BadRequestException);
        expect(integrationService.delete).not.toHaveBeenCalled();
    });

    it('keeps the organization’s issues connection while another Git connection remains', async () => {
        const { useCase, mcpManagerService } = build({
            connections: [{ uuid: 'gh-a' }, { uuid: 'gl-x', team: 'team-2' }],
        });

        await useCase.execute({
            organizationId: ORG,
            teamId: TEAM,
            connectionId: 'gh-a',
        });

        expect(
            mcpManagerService.deleteConnectionByIntegrationId,
        ).not.toHaveBeenCalled();
    });

    it('removes the issues connection with the organization’s last Git connection', async () => {
        const { useCase, mcpManagerService } = build({
            connections: [{ uuid: 'gh-a' }],
        });

        await useCase.execute({ organizationId: ORG, teamId: TEAM });

        expect(
            mcpManagerService.deleteConnectionByIntegrationId,
        ).toHaveBeenCalled();
    });

    it('keeps centralized config that lives on another connection', async () => {
        const { useCase, createOrUpdateParametersUseCase } = build({
            connections: [
                { uuid: 'gh-a', repos: ['1'] },
                { uuid: 'gh-b', repos: ['config-repo'] },
            ],
            centralizedRepositoryId: 'config-repo',
        });

        await useCase.execute({
            organizationId: ORG,
            teamId: TEAM,
            connectionId: 'gh-a',
        });

        expect(
            createOrUpdateParametersUseCase.execute,
        ).not.toHaveBeenCalledWith(
            ParametersKey.CENTRALIZED_CONFIG,
            expect.anything(),
            expect.anything(),
        );
    });

    it('turns centralized config off when its repository goes with the connection', async () => {
        const { useCase, createOrUpdateParametersUseCase } = build({
            connections: [
                { uuid: 'gh-a', repos: ['config-repo'] },
                { uuid: 'gh-b', repos: ['2'] },
            ],
            centralizedRepositoryId: 'config-repo',
        });

        await useCase.execute({
            organizationId: ORG,
            teamId: TEAM,
            connectionId: 'gh-a',
        });

        expect(createOrUpdateParametersUseCase.execute).toHaveBeenCalledWith(
            ParametersKey.CENTRALIZED_CONFIG,
            expect.objectContaining({ enabled: false }),
            { organizationId: ORG, teamId: TEAM, integrationId: 'gh-a' },
        );
    });

    it("reads the removed connection's own centralized config", async () => {
        const { useCase, parametersService } = build({
            connections: [
                { uuid: 'gh-a', repos: ['config-repo'] },
                { uuid: 'gh-b', repos: ['2'] },
            ],
            centralizedRepositoryId: 'config-repo',
        });

        await useCase.execute({
            organizationId: ORG,
            teamId: TEAM,
            connectionId: 'gh-a',
        });

        expect(parametersService.findByKey).toHaveBeenCalledWith(
            ParametersKey.CENTRALIZED_CONFIG,
            { organizationId: ORG, teamId: TEAM, integrationId: 'gh-a' },
        );
    });
});

describe('DeleteIntegrationUseCase — billing', () => {
    it("stores where the plan goes and detaches the connection's seats before removing anything, then settles billing once it is gone", async () => {
        const {
            useCase,
            connectionBilling,
            integrationService,
            codeManagementService,
        } = build({
            connections: [
                { uuid: 'gh-a', createdAt: new Date('2025-01-01') },
                { uuid: 'gl-b', createdAt: new Date('2026-02-01') },
            ],
        });

        await useCase.execute({
            organizationId: ORG,
            teamId: TEAM,
            connectionId: 'gh-a',
        });

        const workspace = { organizationId: ORG, teamId: TEAM };
        // No choice sent: the plan is held for the next connection added.
        expect(connectionBilling.reservePlanBeforeRemoving.mock.calls).toEqual([
            [workspace, 'gh-a', undefined],
        ]);
        expect(connectionBilling.detachSeatsBeforeRemoving.mock.calls).toEqual([
            [workspace, 'gh-a'],
        ]);
        const firstRemoval =
            codeManagementService.deleteWebhook.mock.invocationCallOrder[0];
        expect(
            connectionBilling.reservePlanBeforeRemoving.mock
                .invocationCallOrder[0],
        ).toBeLessThan(firstRemoval);
        expect(
            connectionBilling.detachSeatsBeforeRemoving.mock
                .invocationCallOrder[0],
        ).toBeLessThan(firstRemoval);
        expect(connectionBilling.ensurePrimary.mock.calls).toEqual([
            [workspace],
        ]);
        expect(
            connectionBilling.ensurePrimary.mock.invocationCallOrder[0],
        ).toBeGreaterThan(
            integrationService.delete.mock.invocationCallOrder[0],
        );
    });

    it.each([['gl-b'], ['next']])(
        'passes on where the plan goes: %s',
        async (workspacePlanTo) => {
            const { useCase, connectionBilling } = build({
                connections: [{ uuid: 'gh-a' }, { uuid: 'gl-b' }],
            });

            await useCase.execute({
                organizationId: ORG,
                teamId: TEAM,
                connectionId: 'gh-a',
                workspacePlanTo,
            });

            expect(
                connectionBilling.reservePlanBeforeRemoving.mock.calls,
            ).toEqual([
                [
                    { organizationId: ORG, teamId: TEAM },
                    'gh-a',
                    workspacePlanTo,
                ],
            ]);
        },
    );

    it.each([
        ['the connection being reset', 'gh-a'],
        ["another workspace's connection", 'gh-elsewhere'],
    ])(
        'refuses %s as the plan destination, before removing anything',
        async (_case, workspacePlanTo) => {
            const {
                useCase,
                connectionBilling,
                integrationService,
                codeManagementService,
            } = build({
                connections: [
                    { uuid: 'gh-a' },
                    { uuid: 'gl-b' },
                    { uuid: 'gh-elsewhere', team: 'team-2' },
                ],
            });

            await expect(
                useCase.execute({
                    organizationId: ORG,
                    teamId: TEAM,
                    connectionId: 'gh-a',
                    workspacePlanTo,
                }),
            ).rejects.toBeInstanceOf(BadRequestException);
            expect(
                connectionBilling.reservePlanBeforeRemoving,
            ).not.toHaveBeenCalled();
            expect(
                connectionBilling.detachSeatsBeforeRemoving,
            ).not.toHaveBeenCalled();
            expect(codeManagementService.deleteWebhook).not.toHaveBeenCalled();
            expect(integrationService.delete).not.toHaveBeenCalled();
        },
    );

    it('stops before removing anything when where the plan goes cannot be stored', async () => {
        const {
            useCase,
            connectionBilling,
            integrationService,
            codeManagementService,
        } = build({ connections: [{ uuid: 'gh-a' }, { uuid: 'gl-b' }] });
        connectionBilling.reservePlanBeforeRemoving.mockRejectedValue(
            new Error('db'),
        );

        await expect(
            useCase.execute({
                organizationId: ORG,
                teamId: TEAM,
                connectionId: 'gh-a',
            }),
        ).rejects.toThrow('db');
        expect(codeManagementService.deleteWebhook).not.toHaveBeenCalled();
        expect(integrationService.delete).not.toHaveBeenCalled();
    });

    it('resets even while billing cannot be reached, which the daily sweep completes', async () => {
        const { useCase, connectionBilling, integrationService } = build({
            connections: [{ uuid: 'gh-a' }],
        });
        connectionBilling.ensurePrimary.mockResolvedValue({ status: 'failed' });

        await useCase.execute({
            organizationId: ORG,
            teamId: TEAM,
            connectionId: 'gh-a',
        });

        expect(integrationService.delete).toHaveBeenCalledWith('gh-a');
    });

    it('finishes the reset when only naming the next primary fails, which a later pass completes', async () => {
        const { useCase, connectionBilling, integrationService } = build({
            connections: [{ uuid: 'gh-a' }, { uuid: 'gl-b' }],
        });
        connectionBilling.ensurePrimary.mockResolvedValue({ status: 'failed' });

        await useCase.execute({
            organizationId: ORG,
            teamId: TEAM,
            connectionId: 'gh-a',
        });

        expect(integrationService.delete).toHaveBeenCalledWith('gh-a');
    });

    it('drops the auto-license entries of the reset connection and keeps the others', async () => {
        const { useCase, organizationParametersService, integrationService } =
            build({
                connections: [{ uuid: 'gh-a' }, { uuid: 'gh-b' }],
            });

        await useCase.execute({
            organizationId: ORG,
            teamId: TEAM,
            connectionId: 'gh-b',
        });

        expect(
            organizationParametersService.removeConfigValueConnection,
        ).toHaveBeenCalledTimes(1);
        expect(
            organizationParametersService.removeConfigValueConnection,
        ).toHaveBeenCalledWith(
            OrganizationParametersKey.AUTO_LICENSE_ASSIGNMENT,
            ORG,
            'gh-b',
        );
        expect(
            organizationParametersService.removeConfigValueConnection.mock
                .invocationCallOrder[0],
        ).toBeLessThan(integrationService.delete.mock.invocationCallOrder[0]);
    });

    it('does not delete the connection when its auto-license entries cannot be removed', async () => {
        const {
            useCase,
            organizationParametersService,
            integrationService,
            authIntegrationService,
        } = build({
            connections: [{ uuid: 'gh-a' }],
        });
        organizationParametersService.removeConfigValueConnection.mockRejectedValue(
            new Error('db unavailable'),
        );

        await expect(
            useCase.execute({
                organizationId: ORG,
                teamId: TEAM,
                connectionId: 'gh-a',
            }),
        ).rejects.toThrow('db unavailable');

        expect(integrationService.delete).not.toHaveBeenCalled();
        expect(authIntegrationService.delete).not.toHaveBeenCalled();
    });
});
