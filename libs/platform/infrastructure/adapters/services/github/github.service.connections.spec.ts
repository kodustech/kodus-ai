import { AuthMode } from '@libs/platform/domain/platformIntegrations/enums/codeManagement/authMode.enum';
import { BadRequestException } from '@nestjs/common';
import { encrypt } from '@libs/common/utils/crypto';

import { GithubService } from './github.service';
import { sealInstallationState } from './installation-authorization';

/**
 * A workspace can hold several GitHub connections. Adding one creates a new
 * connection instead of rewriting the one already there, and the steps after
 * the link act on the connection just created.
 */
describe('GitHub connections in one workspace', () => {
    const ORG = 'org-1';
    const USER = 'user-1';
    const INSTALLATION = '4242';

    const setupOauth = (
        opts: {
            linkedInOrg?: boolean;
            existing?: Array<{
                uuid: string;
                authIntegration: {
                    uuid: string;
                    authDetails: { installationId: number };
                };
            }>;
        } = {},
    ) => {
        const svc: any = Object.create(GithubService.prototype);
        const appOctokit = {
            auth: jest.fn(async (args: any) =>
                args.type === 'oauth-user'
                    ? { token: 'ghu_user_token' }
                    : { token: 'ghs_installation', installationId: 4242 },
            ),
            rest: {
                apps: {
                    getInstallation: jest.fn().mockResolvedValue({
                        data: {
                            account: { login: 'second-org' },
                            target_type: 'Organization',
                        },
                    }),
                },
            },
        };
        svc.assertGithubOAuthEnv = jest.fn();
        svc.configService = { get: () => 'https://app.example.test/' };
        svc.createOctokitInstance = jest.fn().mockReturnValue(appOctokit);
        svc.createUserOctokit = jest.fn().mockReturnValue({
            paginate: jest.fn().mockResolvedValue([{ id: 4242 }]),
        });
        // The installation's links: those of the existing connections that
        // hold it (this workspace), plus another workspace's when asked.
        const existingLinks = (opts.existing ?? [])
            .filter(
                (connection) =>
                    connection.authIntegration.authDetails.installationId ===
                    4242,
            )
            .map(() => ({
                organization: { uuid: ORG },
                team: { uuid: 't1' },
            }));
        svc.authIntegrationService = {
            find: jest.fn(async (filter: any) =>
                typeof filter.authDetails.installationId === 'number'
                    ? [
                          ...existingLinks,
                          ...(opts.linkedInOrg
                              ? [
                                    {
                                        organization: { uuid: ORG },
                                        team: { uuid: 'other-workspace' },
                                    },
                                ]
                              : []),
                      ]
                    : [],
            ),
        };
        svc.checkRepositoryPermissions = jest
            .fn()
            .mockResolvedValue({ success: true });
        const existing = opts.existing ?? [
            {
                uuid: 'existing-gh',
                authIntegration: {
                    uuid: 'auth-existing',
                    authDetails: { installationId: 1111 },
                },
            },
        ];
        svc.integrationService = {
            findOne: jest.fn().mockResolvedValue(existing[0]),
            find: jest.fn().mockResolvedValue(existing),
        };
        svc.addAccessToken = jest.fn().mockResolvedValue({ uuid: 'new-gh' });
        svc.updateAuthIntegration = jest.fn().mockResolvedValue(undefined);
        svc.findOneByOrganizationId = jest
            .fn()
            .mockResolvedValue({ installationStatus: 'PENDING' });
        svc.updateInstallationItems = jest.fn().mockResolvedValue(undefined);
        svc.logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };
        return svc;
    };

    const link = (svc: any, over: Record<string, unknown> = {}) =>
        svc.authenticateWithCodeOauth({
            code: INSTALLATION,
            authMode: 'OAUTH',
            userId: USER,
            githubCode: 'gh-code',
            githubState: sealInstallationState({
                installationId: INSTALLATION,
                userId: USER,
                organizationId: ORG,
            }),
            organizationAndTeamData: { organizationId: ORG, teamId: 't1' },
            ...over,
        });

    it('creates a new connection beside the existing one when asked to', async () => {
        const svc = setupOauth();

        const result = await link(svc, { newConnection: true });

        expect(svc.updateAuthIntegration).not.toHaveBeenCalled();
        expect(svc.addAccessToken).toHaveBeenCalled();
        expect(result).toEqual(
            expect.objectContaining({ success: true, integrationId: 'new-gh' }),
        );
    });

    it('records the installation status on the connection it just created', async () => {
        const svc = setupOauth();

        await link(svc, { newConnection: true });

        const connectionTeamData = {
            organizationId: ORG,
            teamId: 't1',
            integrationId: 'new-gh',
        };
        expect(svc.findOneByOrganizationId).toHaveBeenCalledWith(
            connectionTeamData,
        );
        expect(svc.updateInstallationItems).toHaveBeenCalledWith(
            expect.anything(),
            connectionTeamData,
        );
    });

    it('updates the existing connection when no new one is asked for', async () => {
        const svc = setupOauth();

        const result = await link(svc);

        expect(svc.addAccessToken).not.toHaveBeenCalled();
        expect(svc.updateAuthIntegration).toHaveBeenCalledWith(
            expect.objectContaining({ integrationId: 'existing-gh' }),
        );
        expect(result.integrationId).toBe('existing-gh');
    });

    it('reconnects the connection holding the installation, even when asked for a new one', async () => {
        const svc = setupOauth({
            existing: [
                {
                    uuid: 'gh-a',
                    authIntegration: {
                        uuid: 'auth-a',
                        authDetails: { installationId: 1111 },
                    },
                },
                {
                    uuid: 'gh-b',
                    authIntegration: {
                        uuid: 'auth-b',
                        authDetails: { installationId: 4242 },
                    },
                },
            ],
        });

        const result = await link(svc, { newConnection: true });

        expect(svc.addAccessToken).not.toHaveBeenCalled();
        expect(svc.updateAuthIntegration).toHaveBeenCalledWith(
            expect.objectContaining({ integrationId: 'gh-b' }),
        );
        expect(result.integrationId).toBe('gh-b');
    });

    it('refuses to rewrite one of several GitHub connections that the installation does not belong to', async () => {
        const svc = setupOauth({
            existing: [
                {
                    uuid: 'gh-a',
                    authIntegration: {
                        uuid: 'auth-a',
                        authDetails: { installationId: 1111 },
                    },
                },
                {
                    uuid: 'gh-c',
                    authIntegration: {
                        uuid: 'auth-c',
                        authDetails: { installationId: 3333 },
                    },
                },
            ],
        });

        await expect(link(svc)).rejects.toThrow(BadRequestException);
        expect(svc.updateAuthIntegration).not.toHaveBeenCalled();
        expect(svc.addAccessToken).not.toHaveBeenCalled();
    });

    it('refuses to add an installation already connected in the organization', async () => {
        const svc = setupOauth({ linkedInOrg: true });

        await expect(link(svc, { newConnection: true })).rejects.toThrow(
            BadRequestException,
        );
        expect(svc.addAccessToken).not.toHaveBeenCalled();
    });

    const tokenService = (
        logins: string[],
        reachableRepositories: Array<{
            private: boolean;
            owner: { login: string; type: string };
        }> = [],
    ) => {
        const svc: any = Object.create(GithubService.prototype);
        const paginate: any = jest
            .fn()
            .mockResolvedValue(logins.map((login) => ({ login })));
        paginate.iterator = jest.fn().mockReturnValue(
            (async function* () {
                yield { data: reachableRepositories };
            })(),
        );
        svc.createUserOctokitClient = jest.fn().mockReturnValue({
            paginate,
            rest: {
                users: {
                    getAuthenticated: jest
                        .fn()
                        .mockResolvedValue({ data: { login: 'someone' } }),
                },
                orgs: { listForAuthenticatedUser: jest.fn() },
                repos: { listForAuthenticatedUser: jest.fn() },
            },
        });
        svc.checkRepositoryPermissions = jest
            .fn()
            .mockResolvedValue({ success: true });
        svc.integrationService = {
            findOne: jest.fn().mockResolvedValue({ uuid: 'existing-gh' }),
            find: jest.fn().mockResolvedValue([{ uuid: 'existing-gh' }]),
        };
        svc.addAccessToken = jest.fn().mockResolvedValue({ uuid: 'new-pat' });
        svc.updateAuthIntegration = jest.fn();

        return svc;
    };

    const team = { organizationId: ORG, teamId: 't1' };
    const second = { login: 'Second', type: 'Organization' };
    const privateOf = (owner: { login: string; type: string }) => ({
        private: true,
        owner,
    });

    it.each([
        // what the token lists, what it reaches, what was asked → what is stored
        [[], [], undefined, 'someone', 'user'],
        [['first', 'Second'], [], undefined, 'first', 'organization'],
        [['first', 'Second'], [], ' second ', 'Second', 'organization'],
        // a fine-grained token lists no organizations
        [[], [privateOf(second)], 'second', 'Second', 'organization'],
    ] as const)(
        'stores a separate token connection under the resolved account',
        async (orgs, reachable, organizationLogin, org, accountType) => {
            const svc = tokenService([...orgs], [...reachable]);
            const result = await svc.authenticateWithToken({
                token: 'ghp_x',
                organizationLogin,
                newConnection: true,
                organizationAndTeamData: team,
            });

            expect(svc.integrationService.findOne).not.toHaveBeenCalled();
            expect(result.integrationId).toBe('new-pat');
            expect(svc.addAccessToken).toHaveBeenCalledTimes(1);
            expect(svc.addAccessToken).toHaveBeenCalledWith(team, {
                authToken: expect.any(String),
                org,
                authMode: AuthMode.TOKEN,
                host: undefined,
                accountType,
            });
        },
    );

    it.each([
        ['unknown', ['first'], []],
        // a user account of that name is not the organization
        ['second', [], [privateOf({ login: 'second', type: 'User' })]],
        // a public repository is readable by any token
        ['second', [], [{ private: false, owner: second }]],
        [42, ['first'], []],
    ] as const)(
        'rejects organization %p the token does not reach before writing a connection',
        async (organizationLogin, orgs, reachable) => {
            const svc = tokenService([...orgs], [...reachable]);
            await expect(
                svc.authenticateWithToken({
                    token: 'test',
                    organizationLogin,
                    organizationAndTeamData: team,
                }),
            ).rejects.toThrow(BadRequestException);
            expect(svc.addAccessToken).not.toHaveBeenCalled();
        },
    );
    it.each([null, '', '  '])(
        'treats organizationLogin %p as not given',
        async (organizationLogin) => {
            const svc = tokenService(['first']);
            await svc.authenticateWithToken({
                token: 'ghp_x',
                organizationLogin,
                newConnection: true,
                organizationAndTeamData: team,
            });

            expect(svc.addAccessToken).toHaveBeenCalledWith(team, {
                authToken: expect.any(String),
                org: 'first',
                authMode: AuthMode.TOKEN,
                host: undefined,
                accountType: 'organization',
            });
        },
    );

    const reconnecting = (
        logins: string[],
        held: { org: string; accountType: string },
        reachable: Parameters<typeof tokenService>[1] = [],
    ) => {
        const svc = tokenService(logins, reachable);
        svc.integrationService.findOne = jest.fn().mockResolvedValue({
            uuid: 'existing-gh',
            authIntegration: { uuid: 'auth-1', authDetails: held },
        });
        return svc;
    };
    const reconnect = (svc: any) =>
        svc.authenticateWithToken({
            token: 'ghp_x',
            organizationAndTeamData: { ...team, integrationId: 'existing-gh' },
        });

    it.each([
        // what the token lists, what it reaches, what the connection holds → what is stored
        [
            ['first', 'Second'],
            [],
            { org: 'Second', accountType: 'organization' },
            'Second',
            'organization',
        ],
        [
            [],
            [privateOf(second)],
            { org: 'second', accountType: 'organization' },
            'Second',
            'organization',
        ],
        [
            ['first'],
            [],
            { org: 'someone', accountType: 'user' },
            'someone',
            'user',
        ],
    ] as const)(
        'keeps the account a reconnected connection holds',
        async (logins, reachable, held, org, accountType) => {
            const svc = reconnecting([...logins], held, [...reachable]);
            await reconnect(svc);

            expect(svc.addAccessToken).not.toHaveBeenCalled();
            expect(svc.updateAuthIntegration).toHaveBeenCalledWith({
                organizationAndTeamData: {
                    ...team,
                    integrationId: 'existing-gh',
                },
                authIntegrationId: 'auth-1',
                integrationId: 'existing-gh',
                authDetails: {
                    authToken: expect.any(String),
                    org,
                    authMode: AuthMode.TOKEN,
                    host: undefined,
                    accountType,
                },
            });
        },
    );

    it("refuses a reconnect of a user connection with another user's token", async () => {
        const svc = reconnecting([], { org: 'another', accountType: 'user' });
        await expect(reconnect(svc)).rejects.toThrow(BadRequestException);
        expect(svc.updateAuthIntegration).not.toHaveBeenCalled();
    });

    it('refuses a reconnect whose token no longer reaches the held organization', async () => {
        const svc = reconnecting(['first'], {
            org: 'Second',
            accountType: 'organization',
        });
        await expect(reconnect(svc)).rejects.toThrow(BadRequestException);
        expect(svc.updateAuthIntegration).not.toHaveBeenCalled();
    });

    it('refuses a token another connection of the workspace already holds, while its own connection can reconnect with it', async () => {
        const svc = tokenService([]);
        const heldToken = 'ghp_held';
        svc.integrationService.find = jest.fn().mockResolvedValue([
            {
                uuid: 'existing-gh',
                authIntegration: {
                    uuid: 'auth-1',
                    authDetails: {
                        authToken: encrypt(heldToken),
                        authMode: AuthMode.TOKEN,
                        org: 'first',
                        accountType: 'organization',
                        host: undefined,
                    },
                },
            },
        ]);

        await expect(
            svc.authenticateWithToken({
                token: heldToken,
                newConnection: true,
                organizationAndTeamData: team,
            }),
        ).rejects.toThrow(BadRequestException);
        expect(svc.addAccessToken).not.toHaveBeenCalled();

        const reconnected = await svc.authenticateWithToken({
            token: heldToken,
            organizationAndTeamData: { ...team, integrationId: 'existing-gh' },
        });

        expect(svc.updateAuthIntegration).toHaveBeenCalled();
        expect(reconnected.integrationId).toBe('existing-gh');
    });

    it('refuses a new token when a stored token of the workspace cannot be read', async () => {
        const svc = tokenService([]);
        svc.integrationService.find = jest.fn().mockResolvedValue([
            {
                uuid: 'corrupted-gh',
                authIntegration: {
                    uuid: 'auth-1',
                    authDetails: {
                        authToken: 'not-a-valid-cipher',
                        authMode: AuthMode.TOKEN,
                        org: 'first',
                        accountType: 'organization',
                        host: undefined,
                    },
                },
            },
        ]);

        await expect(
            svc.authenticateWithToken({
                token: 'ghp_new',
                newConnection: true,
                organizationAndTeamData: team,
            }),
        ).rejects.toThrow(BadRequestException);
        expect(svc.addAccessToken).not.toHaveBeenCalled();
    });
});

describe('GitHub Reset of one connection', () => {
    const resetSetup = (sharedWith: string[]) => {
        const svc: any = Object.create(GithubService.prototype);
        const deleteInstallation = jest.fn().mockResolvedValue(undefined);
        svc.createOctokitInstance = jest
            .fn()
            .mockReturnValue({ apps: { deleteInstallation } });
        svc.integrationService = {
            findOne: jest.fn().mockResolvedValue({
                uuid: 'gh-a',
                authIntegration: {
                    uuid: 'auth-a',
                    authDetails: { authMode: 'oauth', installationId: 4242 },
                },
            }),
        };
        svc.authIntegrationService = {
            find: jest.fn(async (filter: any) =>
                typeof filter.authDetails.installationId === 'number'
                    ? [
                          { uuid: 'auth-a' },
                          ...sharedWith.map((uuid) => ({ uuid })),
                      ]
                    : [],
            ),
        };
        svc.logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };
        return { svc, deleteInstallation };
    };

    const reset = (svc: any) =>
        svc.deleteWebhook({
            organizationAndTeamData: {
                organizationId: 'org-1',
                teamId: 't1',
                integrationId: 'gh-a',
            },
        });

    it('uninstalls the GitHub App when no other connection uses the installation', async () => {
        const { svc, deleteInstallation } = resetSetup([]);

        await reset(svc);

        expect(deleteInstallation).toHaveBeenCalledWith({
            installation_id: 4242,
        });
    });

    it('keeps the GitHub App installed while another connection uses it', async () => {
        const { svc, deleteInstallation } = resetSetup(['auth-b']);

        await reset(svc);

        expect(deleteInstallation).not.toHaveBeenCalled();
        expect(svc.logger.log).toHaveBeenCalledWith(
            expect.objectContaining({
                metadata: expect.objectContaining({
                    sharedWithAuthIntegrationIds: ['auth-b'],
                }),
            }),
        );
    });
});
