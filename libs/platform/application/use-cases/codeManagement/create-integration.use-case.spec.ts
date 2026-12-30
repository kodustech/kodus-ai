import { sealInstallationState } from '@libs/platform/infrastructure/adapters/services/github/installation-authorization';
import {
    BadRequestException,
    ServiceUnavailableException,
} from '@nestjs/common';

import { ActionType } from '@libs/core/infrastructure/config/types/general/codeReviewSettingsLog.type';
import { AuditLogEvents } from '@libs/ee/codeReviewSettingsLog/events/audit-log.events';
import { CreateIntegrationUseCase } from './create-integration.use-case';

const mockLogger = {
    log: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
};
jest.mock('@libs/core/log/logger', () => ({
    createLogger: () => mockLogger,
}));

const ORG = 'org-1';
const TEAM = 'team-1';

const build = (
    opts: {
        existingConnection?: unknown;
        workspaceConnections?: Array<{ uuid: string; createdAt?: Date }>;
        /** Created by another request between this one's reads. */
        addedMeanwhile?: Array<{ uuid: string }>;
        bindPrimary?: boolean;
        centralized?: Record<string, unknown>;
        selectionMode?: 'manual' | 'all';
    } = {},
) => {
    const parametersService = {
        findByKey: jest
            .fn()
            .mockResolvedValue(
                opts.centralized
                    ? { configValue: opts.centralized }
                    : undefined,
            ),
        createOrUpdateConfig: jest.fn().mockResolvedValue(true),
    };
    let created = false;
    const codeManagementService = {
        createAuthIntegration: jest.fn(async () => {
            created = true;
            return {
                success: true,
                status: 'SUCCESS',
                integrationId: 'new-conn',
            };
        }),
    };
    const integrationService = {
        findOne: jest.fn().mockResolvedValue(opts.existingConnection),
        find: jest.fn().mockResolvedValue(opts.workspaceConnections ?? []),
        update: jest.fn().mockResolvedValue(undefined),
    };
    const connectionBilling = {
        workspaceConnections: jest.fn(async () => [
            ...[...(opts.workspaceConnections ?? [])].sort(
                (a, b) =>
                    (a.createdAt?.getTime() ?? Infinity) -
                    (b.createdAt?.getTime() ?? Infinity),
            ),
            ...(created
                ? [...(opts.addedMeanwhile ?? []), { uuid: 'new-conn' }]
                : []),
        ]),
        attributeLegacySeatsBeforeAdding: jest
            .fn()
            .mockResolvedValue(undefined),
        handOverReservedPlan: jest.fn().mockResolvedValue(undefined),
        ensurePrimary: jest
            .fn()
            .mockResolvedValue(
                opts.bindPrimary === false
                    ? { status: 'failed' }
                    : { status: 'bound', primaryConnectionId: 'gh-a' },
            ),
    };
    const ignoreBots = {
        execute: jest.fn().mockResolvedValue(undefined),
        claimConnectionLists: jest.fn().mockResolvedValue(undefined),
    };
    const connectionAccess = {
        grantWorkspaceMembers: jest.fn().mockResolvedValue(['u-1']),
    };
    const integrationConfigService = {
        findIntegrationConfigFormatted: jest
            .fn()
            .mockResolvedValue(
                opts.selectionMode ? { mode: opts.selectionMode } : null,
            ),
    };
    const eventEmitter = { emit: jest.fn() };
    const useCase = new CreateIntegrationUseCase(
        codeManagementService as any,
        eventEmitter as any,
        {
            user: {
                organization: { uuid: ORG },
                uuid: 'user-1',
                email: 'owner@example.test',
            },
        } as any,
        ignoreBots as any,
        { gitIntegrationChanged: jest.fn() } as any,
        integrationService as any,
        connectionBilling as any,
        connectionAccess as any,
        integrationConfigService as any,
        parametersService as any,
    );
    return {
        useCase,
        codeManagementService,
        integrationService,
        connectionBilling,
        connectionAccess,
        ignoreBots,
        parametersService,
        eventEmitter,
    };
};

describe('CreateIntegrationUseCase — connections', () => {
    it('asks the provider for a new connection and names it', async () => {
        const { useCase, codeManagementService, integrationService } = build();

        const result = await useCase.execute({
            integrationType: 'github',
            newConnection: true,
            name: '  Client repos  ',
            organizationAndTeamData: { teamId: TEAM },
        });

        expect(
            codeManagementService.createAuthIntegration,
        ).toHaveBeenCalledWith(
            expect.objectContaining({
                newConnection: true,
                organizationAndTeamData: {
                    organizationId: ORG,
                    teamId: TEAM,
                },
            }),
            'github',
        );
        expect(integrationService.update).toHaveBeenCalledWith(
            {
                uuid: 'new-conn',
                organization: { uuid: ORG },
                team: { uuid: TEAM },
            },
            { name: 'Client repos' },
        );
        expect(result.integrationId).toBe('new-conn');
    });

    it('reconnects the connection the caller names', async () => {
        const { useCase, codeManagementService } = build({
            existingConnection: { uuid: 'conn-2' },
        });

        await useCase.execute({
            integrationType: 'gitlab',
            connectionId: 'conn-2',
            organizationAndTeamData: { teamId: TEAM },
        });

        expect(
            codeManagementService.createAuthIntegration,
        ).toHaveBeenCalledWith(
            expect.objectContaining({
                newConnection: false,
                organizationAndTeamData: {
                    organizationId: ORG,
                    teamId: TEAM,
                    integrationId: 'conn-2',
                },
            }),
            'gitlab',
        );
    });

    describe('updating the credential of a connection', () => {
        const connection = (platform: string, authDetails: object) => ({
            uuid: 'conn-2',
            platform,
            authIntegration: { authDetails },
        });
        const sentToProvider = (
            codeManagementService: ReturnType<
                typeof build
            >['codeManagementService'],
        ) =>
            (
                codeManagementService.createAuthIntegration.mock
                    .calls as unknown[][]
            )[0][0] as Record<string, unknown>;
        // What the provider is asked to store for a credential update of
        // conn-2, beside the request's own fields.
        const updateOfConn2 = (fields: Record<string, unknown>) => ({
            ...fields,
            connectionId: 'conn-2',
            newConnection: false,
            organizationAndTeamData: {
                organizationId: ORG,
                teamId: TEAM,
                integrationId: 'conn-2',
            },
            userId: 'user-1',
        });

        beforeEach(() => mockLogger.log.mockClear());

        it('keeps the Azure organization the connection holds when the request leaves it blank', async () => {
            const { useCase, codeManagementService } = build({
                existingConnection: connection('AZURE_REPOS', {
                    orgName: 'acme',
                    orgUrl: 'https://dev.azure.com/acme',
                    token: 'stored-secret',
                    authMode: 'token',
                }),
            });

            await useCase.execute({
                integrationType: 'AZURE_REPOS',
                authMode: 'token',
                token: 'new-pat',
                orgName: '',
                connectionId: 'conn-2',
                organizationAndTeamData: { teamId: TEAM },
            });

            expect(sentToProvider(codeManagementService)).toEqual(
                updateOfConn2({
                    integrationType: 'AZURE_REPOS',
                    authMode: 'token',
                    token: 'new-pat',
                    orgName: 'acme',
                    orgUrl: 'https://dev.azure.com/acme',
                }),
            );
        });

        it('logs which bound fields it kept, never the new or the stored secret', async () => {
            const { useCase } = build({
                existingConnection: connection('AZURE_REPOS', {
                    orgName: 'acme',
                    orgUrl: 'https://dev.azure.com/acme',
                    token: 'stored-canary-secret',
                    authMode: 'token',
                }),
            });

            await useCase.execute({
                integrationType: 'AZURE_REPOS',
                authMode: 'token',
                token: 'new-canary-secret',
                connectionId: 'conn-2',
                organizationAndTeamData: { teamId: TEAM },
            });

            const updated = mockLogger.log.mock.calls.find(
                ([entry]) => entry?.message === 'connection_updated',
            )?.[0];
            expect(updated.metadata.keptStoredFields).toEqual([
                'orgName',
                'orgUrl',
            ]);
            const logged = JSON.stringify(mockLogger.log.mock.calls);
            expect(logged).not.toContain('new-canary-secret');
            expect(logged).not.toContain('stored-canary-secret');
        });

        it('keeps the Bitbucket Cloud username and email, and a given email wins', async () => {
            const stored = connection('BITBUCKET', {
                username: 'build-bot',
                email: 'old@example.test',
                appPassword: 'stored-secret',
                authMode: 'token',
            });
            const blank = build({ existingConnection: stored });
            await blank.useCase.execute({
                integrationType: 'BITBUCKET',
                authMode: 'token',
                token: 'new-api-token',
                username: '',
                email: '',
                connectionId: 'conn-2',
                organizationAndTeamData: { teamId: TEAM },
            });
            expect(sentToProvider(blank.codeManagementService)).toEqual(
                updateOfConn2({
                    integrationType: 'BITBUCKET',
                    authMode: 'token',
                    token: 'new-api-token',
                    username: 'build-bot',
                    email: 'old@example.test',
                }),
            );

            const given = build({ existingConnection: stored });
            await given.useCase.execute({
                integrationType: 'BITBUCKET',
                authMode: 'token',
                token: 'new-api-token',
                email: 'new@example.test',
                connectionId: 'conn-2',
                organizationAndTeamData: { teamId: TEAM },
            });
            expect(sentToProvider(given.codeManagementService)).toEqual(
                updateOfConn2({
                    integrationType: 'BITBUCKET',
                    authMode: 'token',
                    token: 'new-api-token',
                    username: 'build-bot',
                    email: 'new@example.test',
                }),
            );
        });

        it('keeps the Bitbucket Data Center host, so the update reaches Data Center', async () => {
            const { useCase, codeManagementService } = build({
                existingConnection: connection('BITBUCKET', {
                    host: 'https://bitbucket.example.test',
                    username: 'svc-kodus',
                    appPassword: 'stored-secret',
                    authMode: 'basic',
                }),
            });

            await useCase.execute({
                integrationType: 'BITBUCKET',
                authMode: 'basic',
                token: 'new-password',
                host: '',
                connectionId: 'conn-2',
                organizationAndTeamData: { teamId: TEAM },
            });

            expect(sentToProvider(codeManagementService)).toEqual(
                updateOfConn2({
                    integrationType: 'BITBUCKET',
                    authMode: 'basic',
                    token: 'new-password',
                    host: 'https://bitbucket.example.test',
                    username: 'svc-kodus',
                }),
            );
        });

        it('keeps the GitHub Enterprise host of a token connection', async () => {
            const { useCase, codeManagementService } = build({
                existingConnection: connection('GITHUB', {
                    host: 'https://github.example.test',
                    authToken: 'stored-secret',
                    authMode: 'token',
                }),
            });

            await useCase.execute({
                integrationType: 'GITHUB',
                authMode: 'token',
                token: 'new-pat',
                host: '',
                connectionId: 'conn-2',
                organizationAndTeamData: { teamId: TEAM },
            });

            expect(sentToProvider(codeManagementService)).toEqual(
                updateOfConn2({
                    integrationType: 'GITHUB',
                    authMode: 'token',
                    token: 'new-pat',
                    host: 'https://github.example.test',
                }),
            );
        });

        it('never copies a stored secret', async () => {
            const { useCase, codeManagementService } = build({
                existingConnection: connection('BITBUCKET', {
                    username: 'build-bot',
                    appPassword: 'stored-secret',
                    authMode: 'token',
                }),
            });

            await useCase.execute({
                integrationType: 'BITBUCKET',
                authMode: 'token',
                token: 'new-pat',
                connectionId: 'conn-2',
                organizationAndTeamData: { teamId: TEAM },
            });

            expect(sentToProvider(codeManagementService)).toEqual(
                updateOfConn2({
                    integrationType: 'BITBUCKET',
                    authMode: 'token',
                    token: 'new-pat',
                    username: 'build-bot',
                }),
            );
        });

        it.each([
            [
                'a GitHub App connection',
                connection('GITHUB', {
                    installationId: '123',
                    authMode: 'oauth',
                }),
                'GITHUB',
            ],
            [
                'a GitHub connection with no recorded mode (the App)',
                connection('GITHUB', { installationId: '123' }),
                'GITHUB',
            ],
            [
                'a GitLab OAuth connection',
                connection('GITLAB', { authMode: 'oauth' }),
                'GITLAB',
            ],
        ])(
            'refuses a token over %s, which would drop how it signs in',
            async (_, existingConnection, integrationType) => {
                const { useCase, codeManagementService } = build({
                    existingConnection,
                });
                mockLogger.warn.mockClear();

                await expect(
                    useCase.execute({
                        integrationType,
                        authMode: 'token',
                        token: 'new-pat',
                        connectionId: 'conn-2',
                        organizationAndTeamData: { teamId: TEAM },
                    }),
                ).rejects.toThrow(
                    new BadRequestException(
                        'This Git connection signs in with an app or OAuth: reconnect it instead of updating a token.',
                    ),
                );
                expect(
                    codeManagementService.createAuthIntegration,
                ).not.toHaveBeenCalled();
                expect(mockLogger.warn).toHaveBeenCalledWith(
                    expect.objectContaining({
                        message:
                            'Refused a credential update that does not match the stored connection',
                        metadata: expect.objectContaining({
                            connectionId: 'conn-2',
                            storedAuthMode: 'oauth',
                            requestedAuthMode: 'token',
                        }),
                    }),
                );
                expect(
                    JSON.stringify(mockLogger.warn.mock.calls),
                ).not.toContain('new-pat');
            },
        );

        it('refuses a credential of another platform over a connection', async () => {
            const { useCase, codeManagementService } = build({
                existingConnection: connection('GITHUB', {
                    authMode: 'token',
                }),
            });

            await expect(
                useCase.execute({
                    integrationType: 'GITLAB',
                    authMode: 'token',
                    token: 'new-pat',
                    connectionId: 'conn-2',
                    organizationAndTeamData: { teamId: TEAM },
                }),
            ).rejects.toThrow(
                new BadRequestException(
                    'This Git connection is on another Git provider.',
                ),
            );
            expect(
                codeManagementService.createAuthIntegration,
            ).not.toHaveBeenCalled();
        });

        it('updates the token of a GitHub token connection', async () => {
            const { useCase, codeManagementService } = build({
                existingConnection: connection('GITHUB', {
                    authMode: 'token',
                }),
            });

            await useCase.execute({
                integrationType: 'GITHUB',
                authMode: 'token',
                token: 'new-pat',
                connectionId: 'conn-2',
                organizationAndTeamData: { teamId: TEAM },
            });

            expect(sentToProvider(codeManagementService)).toEqual(
                updateOfConn2({
                    integrationType: 'GITHUB',
                    authMode: 'token',
                    token: 'new-pat',
                }),
            );
        });

        it('leaves an OAuth link and a new connection as they are', async () => {
            const oauth = build({
                existingConnection: connection('GITHUB', {
                    host: 'https://github.example.test',
                    authMode: 'oauth',
                }),
            });
            await oauth.useCase.execute({
                integrationType: 'GITHUB',
                authMode: 'oauth',
                connectionId: 'conn-2',
                organizationAndTeamData: { teamId: TEAM },
            });
            expect(
                sentToProvider(oauth.codeManagementService).host,
            ).toBeUndefined();

            const added = build();
            await added.useCase.execute({
                integrationType: 'AZURE_REPOS',
                authMode: 'token',
                token: 'new-pat',
                orgName: '',
                newConnection: true,
                organizationAndTeamData: { teamId: TEAM },
            });
            expect(sentToProvider(added.codeManagementService).orgName).toBe(
                '',
            );
        });
    });

    it('refuses a connection id that is not in the workspace', async () => {
        const { useCase, codeManagementService } = build({
            existingConnection: undefined,
        });

        await expect(
            useCase.execute({
                integrationType: 'gitlab',
                connectionId: 'someone-elses',
                organizationAndTeamData: { teamId: TEAM },
            }),
        ).rejects.toThrow(BadRequestException);
        expect(
            codeManagementService.createAuthIntegration,
        ).not.toHaveBeenCalled();
    });

    it('does not rename anything when no name is given', async () => {
        const { useCase, integrationService } = build();

        await useCase.execute({
            integrationType: 'github',
            newConnection: true,
            organizationAndTeamData: { teamId: TEAM },
        });

        expect(integrationService.update).not.toHaveBeenCalled();
    });

    describe('billing primary connection', () => {
        it('settles which connection keeps the plan before another is added', async () => {
            const { useCase, connectionBilling, codeManagementService } = build(
                {
                    workspaceConnections: [
                        { uuid: 'gl-b', createdAt: new Date('2026-03-01') },
                        { uuid: 'gh-a', createdAt: new Date('2025-01-01') },
                    ],
                },
            );

            await useCase.execute({
                integrationType: 'forgejo',
                newConnection: true,
                organizationAndTeamData: { teamId: TEAM },
            });

            expect(connectionBilling.ensurePrimary).toHaveBeenCalledWith(
                { organizationId: ORG, teamId: TEAM },
                { beforeAddingConnection: true },
            );
            expect(
                connectionBilling.ensurePrimary.mock.invocationCallOrder[0],
            ).toBeLessThan(
                codeManagementService.createAuthIntegration.mock
                    .invocationCallOrder[0],
            );
        });

        it('refuses to add a connection while billing cannot record which one keeps the plan', async () => {
            const { useCase, codeManagementService } = build({
                workspaceConnections: [{ uuid: 'gh-a' }],
                bindPrimary: false,
            });

            await expect(
                useCase.execute({
                    integrationType: 'gitlab',
                    newConnection: true,
                    organizationAndTeamData: { teamId: TEAM },
                }),
            ).rejects.toBeInstanceOf(ServiceUnavailableException);
            expect(
                codeManagementService.createAuthIntegration,
            ).not.toHaveBeenCalled();
        });

        it('binds nothing for the first connection of a workspace or a reconnect', async () => {
            const first = build();
            await first.useCase.execute({
                integrationType: 'github',
                newConnection: true,
                organizationAndTeamData: { teamId: TEAM },
            });

            const reconnect = build({
                existingConnection: { uuid: 'gh-a' },
                workspaceConnections: [{ uuid: 'gh-a' }],
            });
            await reconnect.useCase.execute({
                integrationType: 'github',
                connectionId: 'gh-a',
                organizationAndTeamData: { teamId: TEAM },
            });

            expect(
                first.connectionBilling.ensurePrimary,
            ).not.toHaveBeenCalled();
            expect(
                reconnect.connectionBilling.ensurePrimary,
            ).not.toHaveBeenCalled();
        });

        it.each([
            ['beside another connection', [{ uuid: 'gh-other' }]],
            ['as the only one', []],
        ])(
            'hands a held plan to the connection once it is added %s',
            async (_case, workspaceConnections) => {
                const { useCase, connectionBilling, codeManagementService } =
                    build({ workspaceConnections });

                await useCase.execute({
                    integrationType: 'github',
                    newConnection: true,
                    organizationAndTeamData: { teamId: TEAM },
                });

                expect(
                    connectionBilling.handOverReservedPlan.mock.calls,
                ).toEqual([[{ organizationId: ORG, teamId: TEAM }]]);
                expect(
                    connectionBilling.handOverReservedPlan.mock
                        .invocationCallOrder[0],
                ).toBeGreaterThan(
                    codeManagementService.createAuthIntegration.mock
                        .invocationCallOrder[0],
                );
            },
        );

        it('hands nothing over on a reconnect', async () => {
            const { useCase, connectionBilling } = build({
                existingConnection: { uuid: 'gh-a' },
                workspaceConnections: [{ uuid: 'gh-a' }],
            });

            await useCase.execute({
                integrationType: 'github',
                connectionId: 'gh-a',
                organizationAndTeamData: { teamId: TEAM },
            });

            expect(
                connectionBilling.handOverReservedPlan,
            ).not.toHaveBeenCalled();
        });
    });

    describe('self-hosted seats from before connections', () => {
        it('are attributed before any new connection is created, never on a reconnect', async () => {
            const added = build({ workspaceConnections: [{ uuid: 'gh-a' }] });
            await added.useCase.execute({
                integrationType: 'gitlab',
                newConnection: true,
                organizationAndTeamData: { teamId: TEAM },
            });
            expect(
                added.connectionBilling.attributeLegacySeatsBeforeAdding,
            ).toHaveBeenCalledWith({ organizationId: ORG, teamId: TEAM });
            expect(
                added.connectionBilling.attributeLegacySeatsBeforeAdding.mock
                    .invocationCallOrder[0],
            ).toBeLessThan(
                added.codeManagementService.createAuthIntegration.mock
                    .invocationCallOrder[0],
            );

            const reconnect = build({
                existingConnection: { uuid: 'gh-a' },
                workspaceConnections: [{ uuid: 'gh-a' }],
            });
            await reconnect.useCase.execute({
                integrationType: 'github',
                connectionId: 'gh-a',
                organizationAndTeamData: { teamId: TEAM },
            });
            expect(
                reconnect.connectionBilling.attributeLegacySeatsBeforeAdding,
            ).not.toHaveBeenCalled();
        });
    });

    it('allows adding another connection even while an existing one reviews all its repositories', async () => {
        const { useCase, codeManagementService } = build({
            workspaceConnections: [{ uuid: 'gh-a' }],
            selectionMode: 'all',
        });

        const result = await useCase.execute({
            integrationType: 'gitlab',
            newConnection: true,
            organizationAndTeamData: { teamId: TEAM },
        });
        expect(
            codeManagementService.createAuthIntegration,
        ).toHaveBeenCalledTimes(1);
        expect(
            codeManagementService.createAuthIntegration,
        ).toHaveBeenCalledWith(
            expect.objectContaining({
                newConnection: true,
                organizationAndTeamData: {
                    organizationId: ORG,
                    teamId: TEAM,
                },
            }),
            'gitlab',
        );
        expect(result).toEqual({
            success: true,
            status: 'SUCCESS',
            integrationId: 'new-conn',
        });
    });

    it('adds a new GitHub connection when the sealed authorization asked for one, whatever the request says', async () => {
        const previous = process.env.API_CRYPTO_KEY;
        process.env.API_CRYPTO_KEY = 'e'.repeat(64);
        try {
            const { useCase, codeManagementService, connectionBilling } = build(
                {
                    workspaceConnections: [{ uuid: 'gh-a' }],
                },
            );

            await useCase.execute({
                integrationType: 'github',
                code: '42',
                githubState: sealInstallationState({
                    installationId: '42',
                    userId: 'user-1',
                    organizationId: ORG,
                    newConnection: true,
                }),
                organizationAndTeamData: { teamId: TEAM },
            });

            expect(
                codeManagementService.createAuthIntegration,
            ).toHaveBeenCalledWith(
                expect.objectContaining({ newConnection: true }),
                'github',
            );
            expect(connectionBilling.ensurePrimary).toHaveBeenCalled();
        } finally {
            process.env.API_CRYPTO_KEY = previous;
        }
    });

    describe('who reads a new connection', () => {
        it("grants every workspace member the workspace's first connection, as before connections existed", async () => {
            const { useCase, connectionAccess } = build();

            await useCase.execute({
                integrationType: 'github',
                newConnection: true,
                organizationAndTeamData: { teamId: TEAM },
            });

            expect(connectionAccess.grantWorkspaceMembers).toHaveBeenCalledWith(
                TEAM,
                'new-conn',
            );
        });

        it('starts a connection added beside others with owners only, and its own empty author lists', async () => {
            const { useCase, connectionAccess, ignoreBots } = build({
                workspaceConnections: [{ uuid: 'gh-a' }],
            });

            await useCase.execute({
                integrationType: 'gitlab',
                newConnection: true,
                organizationAndTeamData: { teamId: TEAM },
            });

            expect(
                connectionAccess.grantWorkspaceMembers,
            ).not.toHaveBeenCalled();
            expect(ignoreBots.claimConnectionLists).toHaveBeenCalledWith({
                organizationId: ORG,
                integrationId: 'new-conn',
            });
            expect(
                ignoreBots.claimConnectionLists.mock.invocationCallOrder[0],
            ).toBeLessThan(ignoreBots.execute.mock.invocationCallOrder[0]);
        });

        it('grants the workspace members only the first of two first connections added at once', async () => {
            const { useCase, connectionAccess, ignoreBots } = build({
                addedMeanwhile: [{ uuid: 'gh-a' }],
            });

            await useCase.execute({
                integrationType: 'gitlab',
                newConnection: true,
                organizationAndTeamData: { teamId: TEAM },
            });

            expect(
                connectionAccess.grantWorkspaceMembers,
            ).not.toHaveBeenCalled();
            expect(ignoreBots.claimConnectionLists).toHaveBeenCalledWith({
                organizationId: ORG,
                integrationId: 'new-conn',
            });
            expect(ignoreBots.execute).toHaveBeenCalledWith({
                organizationId: ORG,
                teamId: TEAM,
                integrationId: 'new-conn',
                separateConnection: true,
            });
        });

        it('checks again when the first look at the workspace fails, then grants its members the first connection', async () => {
            const { useCase, connectionAccess, connectionBilling, ignoreBots } =
                build();
            const listed = connectionBilling.workspaceConnections;
            let failed = false;
            connectionBilling.workspaceConnections = jest.fn(async () => {
                if (listed.mock.calls.length >= 2 && !failed) {
                    failed = true;
                    throw new Error('pg blip');
                }
                return listed();
            });

            await useCase.execute({
                integrationType: 'gitlab',
                newConnection: true,
                organizationAndTeamData: { teamId: TEAM },
            });

            expect(connectionAccess.grantWorkspaceMembers.mock.calls).toEqual([
                [TEAM, 'new-conn'],
            ]);
            expect(ignoreBots.execute).toHaveBeenCalledWith({
                organizationId: ORG,
                teamId: TEAM,
                integrationId: 'new-conn',
                separateConnection: false,
            });
        });

        it('tries the grant again when writing it fails once', async () => {
            const { useCase, connectionAccess } = build();
            connectionAccess.grantWorkspaceMembers
                .mockRejectedValueOnce(new Error('pg blip'))
                .mockResolvedValue(['u-1']);

            await useCase.execute({
                integrationType: 'gitlab',
                newConnection: true,
                organizationAndTeamData: { teamId: TEAM },
            });

            expect(connectionAccess.grantWorkspaceMembers.mock.calls).toEqual([
                [TEAM, 'new-conn'],
                [TEAM, 'new-conn'],
            ]);
        });

        it('keeps the connection inactive and answers 503 while who reads it cannot be set, so connecting again sets it', async () => {
            const {
                useCase,
                connectionAccess,
                connectionBilling,
                ignoreBots,
                integrationService,
            } = build();
            const listed = connectionBilling.workspaceConnections;
            connectionBilling.workspaceConnections = jest.fn(async () => {
                if (listed.mock.calls.length >= 2) {
                    throw new Error('pg down');
                }
                return listed();
            });

            await expect(
                useCase.execute({
                    integrationType: 'gitlab',
                    newConnection: true,
                    organizationAndTeamData: { teamId: TEAM },
                }),
            ).rejects.toBeInstanceOf(ServiceUnavailableException);

            // Two reads before the connection exists, then three tries.
            expect(
                connectionBilling.workspaceConnections,
            ).toHaveBeenCalledTimes(5);
            expect(integrationService.update.mock.calls).toEqual([
                [
                    {
                        uuid: 'new-conn',
                        organization: { uuid: ORG },
                        team: { uuid: TEAM },
                    },
                    { status: false },
                ],
            ]);
            expect(
                connectionAccess.grantWorkspaceMembers,
            ).not.toHaveBeenCalled();
            expect(ignoreBots.claimConnectionLists).not.toHaveBeenCalled();
            expect(ignoreBots.execute).not.toHaveBeenCalled();
        });

        it("keeps a connection added beside others inactive while its own author lists cannot be claimed, so it never reads another connection's", async () => {
            const { useCase, ignoreBots, integrationService } = build({
                workspaceConnections: [{ uuid: 'gh-a' }],
            });
            ignoreBots.claimConnectionLists.mockRejectedValue(
                new Error('pg down'),
            );

            await expect(
                useCase.execute({
                    integrationType: 'gitlab',
                    newConnection: true,
                    organizationAndTeamData: { teamId: TEAM },
                }),
            ).rejects.toBeInstanceOf(ServiceUnavailableException);

            expect(ignoreBots.claimConnectionLists).toHaveBeenCalledTimes(3);
            expect(integrationService.update).toHaveBeenCalledWith(
                {
                    uuid: 'new-conn',
                    organization: { uuid: ORG },
                    team: { uuid: TEAM },
                },
                { status: false },
            );
            expect(ignoreBots.execute).not.toHaveBeenCalled();
        });

        it("leaves a reconnected connection's readers as they are", async () => {
            const { useCase, connectionAccess } = build({
                existingConnection: { uuid: 'gh-a' },
                workspaceConnections: [{ uuid: 'gh-a' }],
            });

            await useCase.execute({
                integrationType: 'github',
                connectionId: 'gh-a',
                organizationAndTeamData: { teamId: TEAM },
            });

            expect(
                connectionAccess.grantWorkspaceMembers,
            ).not.toHaveBeenCalled();
        });
    });

    describe('PR author filters', () => {
        it("seeds a connection added beside others into that connection's own lists", async () => {
            const { useCase, ignoreBots } = build({
                workspaceConnections: [{ uuid: 'gh-a' }],
            });

            await useCase.execute({
                integrationType: 'gitlab',
                newConnection: true,
                organizationAndTeamData: { teamId: TEAM },
            });

            expect(ignoreBots.execute).toHaveBeenCalledWith({
                organizationId: ORG,
                teamId: TEAM,
                integrationId: 'new-conn',
                separateConnection: true,
            });
        });

        it("seeds a workspace's first connection into the organization lists, as before", async () => {
            const { useCase, ignoreBots } = build();

            await useCase.execute({
                integrationType: 'github',
                newConnection: true,
                organizationAndTeamData: { teamId: TEAM },
            });

            expect(ignoreBots.execute).toHaveBeenCalledWith(
                expect.objectContaining({
                    integrationId: 'new-conn',
                    separateConnection: false,
                }),
            );
        });
    });

    describe('centralized config', () => {
        it("records the workspace's centralized config as the existing connection's before another is added", async () => {
            const centralized = {
                enabled: true,
                repository: { id: 'r-1', name: 'acme/config' },
            };
            const { useCase, parametersService } = build({
                workspaceConnections: [{ uuid: 'gh-a' }],
                centralized,
            });

            await useCase.execute({
                integrationType: 'gitlab',
                newConnection: true,
                organizationAndTeamData: { teamId: TEAM },
            });

            expect(parametersService.createOrUpdateConfig).toHaveBeenCalledWith(
                'centralized_config',
                centralized,
                { organizationId: ORG, teamId: TEAM, integrationId: 'gh-a' },
            );
        });

        it('records nothing for a centralized config that was never set up', async () => {
            const { useCase, parametersService } = build({
                workspaceConnections: [{ uuid: 'gh-a' }],
                centralized: { enabled: false, repository: null },
            });

            await useCase.execute({
                integrationType: 'gitlab',
                newConnection: true,
                organizationAndTeamData: { teamId: TEAM },
            });

            expect(
                parametersService.createOrUpdateConfig,
            ).not.toHaveBeenCalled();
        });

        it('leaves a centralized config already recorded on a connection alone', async () => {
            const { useCase, parametersService } = build({
                workspaceConnections: [{ uuid: 'gh-a' }],
                centralized: {
                    enabled: true,
                    repository: null,
                    integrationId: 'gh-a',
                },
            });

            await useCase.execute({
                integrationType: 'gitlab',
                newConnection: true,
                organizationAndTeamData: { teamId: TEAM },
            });

            expect(
                parametersService.createOrUpdateConfig,
            ).not.toHaveBeenCalled();
        });
    });
});

describe('CreateIntegrationUseCase — integration audit log', () => {
    const flush = () => new Promise((resolve) => setImmediate(resolve));
    const connection = {
        uuid: 'new-conn',
        platform: 'GITLAB',
        integrationCategory: 'CODE_MANAGEMENT',
        name: 'Client repos',
        reviewEnabled: true,
        authIntegration: { authDetails: { org: 'acme' } },
    };

    it('logs a new connection as a creation against that connection', async () => {
        const { useCase, eventEmitter } = build({
            existingConnection: connection,
        });

        await useCase.execute({
            integrationType: 'gitlab',
            newConnection: true,
            name: 'Client repos',
            organizationAndTeamData: { teamId: TEAM },
        });
        await flush();

        expect(eventEmitter.emit).toHaveBeenCalledWith(
            AuditLogEvents.INTEGRATION,
            expect.objectContaining({
                actionType: ActionType.CREATE,
                integration: expect.objectContaining({
                    platform: 'GITLAB',
                    name: 'Client repos',
                    authIntegration: connection.authIntegration,
                }),
            }),
        );
    });

    it('logs a token update on a named connection as an edit', async () => {
        const { useCase, eventEmitter } = build({
            existingConnection: connection,
        });

        await useCase.execute({
            integrationType: 'gitlab',
            authMode: 'TOKEN',
            connectionId: 'new-conn',
            organizationAndTeamData: { teamId: TEAM },
        });
        await flush();

        const payload = eventEmitter.emit.mock.calls.find(
            ([event]) => event === AuditLogEvents.INTEGRATION,
        )?.[1];
        expect(payload).toBeDefined();
        expect(payload.actionType).toBe(ActionType.EDIT);
        expect(payload.changes).toEqual({ credentials: true });
        expect(payload.integration.authIntegration).toBe(
            connection.authIntegration,
        );
        expect(payload.integration.name).toBe('Client repos');
    });

    it('logs a rewritten single connection as an edit, not a creation', async () => {
        const { useCase, eventEmitter } = build({
            existingConnection: connection,
            workspaceConnections: [{ uuid: 'new-conn' }],
        });

        await useCase.execute({
            integrationType: 'gitlab',
            organizationAndTeamData: { teamId: TEAM },
        });
        await flush();

        const payload = eventEmitter.emit.mock.calls.find(
            ([event]) => event === AuditLogEvents.INTEGRATION,
        )?.[1];
        expect(payload).toBeDefined();
        expect(payload.actionType).toBe(ActionType.EDIT);
    });
});
