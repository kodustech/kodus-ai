import { generateKeyPairSync } from 'crypto';

import { AuthMode } from '@libs/platform/domain/platformIntegrations/enums/codeManagement/authMode.enum';

import { GithubService, InstallationUnavailableError } from './github.service';
import { sealInstallationState } from './installation-authorization';

/**
 * GitHub App on GitHub Enterprise Server: with `API_GITHUB_APP_HOST` set, the
 * App client, installation tokens and the API clients of App installs must go
 * to that host instead of api.github.com.
 */
describe('GithubService — GitHub App on GitHub Enterprise Server', () => {
    const organizationAndTeamData = { organizationId: 'o1', teamId: 't1' };

    function createService(env: Record<string, string | undefined>): any {
        const svc: any = Object.create(GithubService.prototype);
        svc.configService = { get: (key: string) => env[key] };
        svc.logger = { error: jest.fn(), warn: jest.fn(), log: jest.fn() };
        return svc;
    }

    const appEnv = {
        API_GITHUB_APP_ID: '1',
        API_GITHUB_PRIVATE_KEY: 'test-private-key',
        GLOBAL_GITHUB_CLIENT_ID: 'client-id',
        API_GITHUB_CLIENT_SECRET: 'client-secret',
    };

    /** A JSON answer; `url` is the request's, as a real `fetch` sets it. */
    const json = (body: unknown, status = 200, url = '') => {
        const response = new Response(JSON.stringify(body), {
            status,
            headers: { 'content-type': 'application/json' },
        });
        Object.defineProperty(response, 'url', { value: url });
        return response;
    };

    describe('App client', () => {
        it('targets the GHES REST API when API_GITHUB_APP_HOST is set', () => {
            const svc = createService({
                ...appEnv,
                API_GITHUB_APP_HOST: 'ghe.example.com/',
            });

            const octokit = svc.createOctokitInstance();

            expect(octokit.request.endpoint.DEFAULTS.baseUrl).toBe(
                'https://ghe.example.com/api/v3',
            );
        });

        it('stays on api.github.com without API_GITHUB_APP_HOST', () => {
            const svc = createService(appEnv);

            const octokit = svc.createOctokitInstance();

            expect(octokit.request.endpoint.DEFAULTS.baseUrl).toBe(
                'https://api.github.com',
            );
        });
    });

    it.each(['https://github.com', 'github.com/', 'https://www.GitHub.com'])(
        'treats API_GITHUB_APP_HOST=%s as unset',
        (host) => {
            const svc = createService({ ...appEnv, API_GITHUB_APP_HOST: host });

            expect(
                svc.createOctokitInstance().request.endpoint.DEFAULTS.baseUrl,
            ).toBe('https://api.github.com');
            expect(svc.sourceApiOf({ authMode: AuthMode.OAUTH })).toEqual({
                apiBase: 'https://api.github.com',
                apiHost: 'api.github.com',
                ghes: false,
            });
        },
    );

    describe('user authorization of an installation link', () => {
        const ghesEnv = {
            ...appEnv,
            API_GITHUB_APP_HOST: 'https://ghe.example.com',
            API_FRONTEND_URL: 'https://app.example.test',
        };

        it('sends the user to the authorization page of the App host', () => {
            const svc = createService(ghesEnv);

            const { url } = svc.getInstallationAuthorizationUrl({
                installationId: '42',
                userId: 'u1',
                organizationId: 'o1',
            });

            expect(new URL(url).origin + new URL(url).pathname).toBe(
                'https://ghe.example.com/login/oauth/authorize',
            );
        });

        it('keeps github.com without API_GITHUB_APP_HOST', () => {
            const svc = createService({
                ...appEnv,
                API_FRONTEND_URL: 'https://app.example.test',
            });

            const { url } = svc.getInstallationAuthorizationUrl({
                installationId: '42',
                userId: 'u1',
                organizationId: 'o1',
            });

            expect(new URL(url).origin).toBe('https://github.com');
        });
    });

    /**
     * The whole link over HTTP, with the real App and user clients: only
     * `fetch` and the stores are fakes. Every request GitHub would get must
     * reach the GHES host, and the connection read back afterwards must carry
     * that host.
     */
    describe('linking an installation on GHES', () => {
        const { privateKey } = generateKeyPairSync('rsa', {
            modulusLength: 2048,
            privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
            publicKeyEncoding: { type: 'spki', format: 'pem' },
        });
        const INSTALLATION = '4242';
        let fetchSpy: jest.SpyInstance;

        beforeEach(() => {
            fetchSpy = jest
                .spyOn(globalThis, 'fetch')
                .mockImplementation(async (input, init) => {
                    const url = String(input);
                    const method = init?.method ?? 'GET';
                    const { pathname } = new URL(url);
                    if (pathname === '/login/oauth/access_token') {
                        return json({
                            access_token: 'ghu_user_token',
                            token_type: 'bearer',
                            scope: '',
                        });
                    }
                    if (pathname === '/api/v3/user/installations') {
                        return json(
                            {
                                total_count: 1,
                                installations: [{ id: Number(INSTALLATION) }],
                            },
                            200,
                            url,
                        );
                    }
                    if (
                        method === 'POST' &&
                        pathname ===
                            `/api/v3/app/installations/${INSTALLATION}/access_tokens`
                    ) {
                        return json(
                            {
                                token: 'ghs_installation_token',
                                expires_at: new Date(
                                    Date.now() + 3600_000,
                                ).toISOString(),
                                permissions: {},
                                repository_selection: 'all',
                            },
                            201,
                        );
                    }
                    if (
                        pathname === `/api/v3/app/installations/${INSTALLATION}`
                    ) {
                        return json({
                            id: Number(INSTALLATION),
                            account: { login: 'acme' },
                            target_type: 'Organization',
                        });
                    }
                    return json({ message: 'Not Found' }, 404);
                });
        });

        afterEach(() => {
            fetchSpy.mockRestore();
        });

        function linkableService(existingLinks: any[] = []) {
            const svc = createService({
                ...appEnv,
                API_GITHUB_PRIVATE_KEY: privateKey,
                API_GITHUB_APP_HOST: 'https://ghe.example.com',
                API_FRONTEND_URL: 'https://app.example.test',
            });
            const authIntegrations: any[] = [];
            const integrations: any[] = [];
            svc.authIntegrationService = {
                find: jest.fn(async (filter: any) =>
                    typeof filter.authDetails.installationId === 'number'
                        ? existingLinks
                        : [],
                ),
                create: jest.fn(async (record: any) => {
                    authIntegrations.push(record);
                    return record;
                }),
            };
            svc.integrationService = {
                find: jest.fn().mockResolvedValue([]),
                create: jest.fn(async (record: any) => {
                    integrations.push(record);
                    return record;
                }),
                getPlatformAuthDetails: jest.fn(async () => {
                    const integration = integrations[0];
                    return authIntegrations.find(
                        (auth) =>
                            auth.uuid === integration?.authIntegration?.uuid,
                    )?.authDetails;
                }),
            };
            // Lists the installation's repositories: its host is covered by
            // the API client tests.
            svc.checkRepositoryPermissions = jest
                .fn()
                .mockResolvedValue({ success: true });
            svc.findOneByOrganizationId = jest
                .fn()
                .mockResolvedValue({ installationStatus: 'SUCCESS' });
            return { svc, authIntegrations };
        }

        const link = (svc: any, over: Record<string, unknown> = {}) =>
            svc.authenticateWithCodeOauth({
                code: INSTALLATION,
                authMode: AuthMode.OAUTH,
                userId: 'u1',
                githubCode: 'gh-code',
                githubState: sealInstallationState({
                    installationId: INSTALLATION,
                    userId: 'u1',
                    organizationId: organizationAndTeamData.organizationId,
                }),
                organizationAndTeamData,
                ...over,
            });

        const requests = () =>
            fetchSpy.mock.calls.map(
                ([input, init]) => `${init?.method ?? 'GET'} ${String(input)}`,
            );

        it('sends every request of the link to the App host', async () => {
            const { svc } = linkableService();

            const result = await link(svc);

            expect(result.success).toBe(true);
            expect(requests()).toEqual(
                expect.arrayContaining([
                    'POST https://ghe.example.com/login/oauth/access_token',
                    'GET https://ghe.example.com/api/v3/user/installations?per_page=100',
                    `POST https://ghe.example.com/api/v3/app/installations/${INSTALLATION}/access_tokens`,
                    `GET https://ghe.example.com/api/v3/app/installations/${INSTALLATION}`,
                ]),
            );
            const origins = fetchSpy.mock.calls.map(
                ([input]) => new URL(String(input)).origin,
            );
            expect(new Set(origins)).toEqual(
                new Set(['https://ghe.example.com']),
            );
        });

        it('is not blocked by another organization linking the same id on another server', async () => {
            const { svc } = linkableService([
                {
                    organization: { uuid: 'other-org' },
                    authDetails: {
                        authMode: AuthMode.OAUTH,
                        installationId: Number(INSTALLATION),
                    },
                },
            ]);

            const result = await link(svc);

            expect(result.success).toBe(true);
        });

        it('refuses an installation another organization linked on the App host', async () => {
            const { svc } = linkableService([
                {
                    organization: { uuid: 'other-org' },
                    authDetails: {
                        authMode: AuthMode.OAUTH,
                        installationId: Number(INSTALLATION),
                        host: 'https://ghe.example.com',
                    },
                },
            ]);

            await expect(link(svc)).rejects.toThrow(
                'This GitHub installation is already connected to another Kodus organization.',
            );
        });

        /** A connection of the workspace holding the same installation id. */
        const holding = (host?: string) => ({
            uuid: 'existing',
            authIntegration: {
                uuid: 'existing-auth',
                authDetails: {
                    authMode: AuthMode.OAUTH,
                    installationId: Number(INSTALLATION),
                    ...(host && { host }),
                },
            },
        });

        it('adds a connection beside one with the same id on another server', async () => {
            const { svc, authIntegrations } = linkableService();
            svc.integrationService.find.mockResolvedValue([holding()]);
            svc.updateAuthIntegration = jest.fn();

            const result = await link(svc, { newConnection: true });

            expect(svc.updateAuthIntegration).not.toHaveBeenCalled();
            expect(authIntegrations).toHaveLength(1);
            expect(result.integrationId).not.toBe('existing');
        });

        it('reconnects the connection holding the installation on the App host', async () => {
            const { svc, authIntegrations } = linkableService();
            svc.integrationService.find.mockResolvedValue([
                holding('https://ghe.example.com'),
            ]);
            svc.updateAuthIntegration = jest.fn();

            const result = await link(svc, { newConnection: true });

            expect(authIntegrations).toEqual([]);
            expect(result.integrationId).toBe('existing');
        });

        it('keeps the App host on the connection it saves', async () => {
            const { svc, authIntegrations } = linkableService();

            await link(svc);

            expect(authIntegrations).toHaveLength(1);
            const details = await svc.getGithubAuthDetails(
                organizationAndTeamData,
            );
            expect(details).toEqual(
                expect.objectContaining({
                    installationId: Number(INSTALLATION),
                    host: 'https://ghe.example.com',
                }),
            );
        });
    });

    describe('auth details of an App install', () => {
        const withStored = (
            env: Record<string, string | undefined>,
            stored: Record<string, unknown>,
        ) => {
            const svc = createService(env);
            svc.integrationService = {
                getPlatformAuthDetails: jest.fn().mockResolvedValue(stored),
            };
            return svc;
        };

        it('serves an install linked on the App host from it', async () => {
            const svc = withStored(
                { API_GITHUB_APP_HOST: 'https://ghe.example.com' },
                {
                    authMode: AuthMode.OAUTH,
                    installationId: '42',
                    host: 'ghe.example.com/',
                },
            );

            const details = await svc.getGithubAuthDetails(
                organizationAndTeamData,
            );

            expect(details.host).toBe('https://ghe.example.com');
            expect(details.installationId).toBe('42');
        });

        it('refuses an install linked on another server, and says so', async () => {
            const svc = withStored(
                { API_GITHUB_APP_HOST: 'https://ghe.example.com' },
                {
                    authMode: AuthMode.OAUTH,
                    installationId: '42',
                    host: 'https://other.example.com',
                },
            );

            await expect(
                svc.getGithubAuthDetails(organizationAndTeamData),
            ).rejects.toThrow(InstallationUnavailableError);
            expect(svc.logger.warn).toHaveBeenCalledWith(
                expect.objectContaining({
                    metadata: expect.objectContaining({
                        linkedOn: 'https://other.example.com',
                        appHost: 'https://ghe.example.com',
                    }),
                }),
            );
        });

        it('refuses an install saved without a host once the App is on GHES: it was linked on github.com', async () => {
            const svc = withStored(
                { API_GITHUB_APP_HOST: 'https://ghe.example.com' },
                { authMode: AuthMode.OAUTH, installationId: '42' },
            );

            const error = await svc
                .getGithubAuthDetails(organizationAndTeamData)
                .catch((e: unknown) => e);

            expect(error).toBeInstanceOf(InstallationUnavailableError);
            expect(error.message).toBe(
                "This GitHub connection was made on https://github.com, but this Kodus deployment's GitHub App is on https://ghe.example.com. Reconnect GitHub.",
            );
        });

        it('refuses an install linked on GHES when the App is on github.com', async () => {
            const svc = withStored(
                {},
                {
                    authMode: AuthMode.OAUTH,
                    installationId: '42',
                    host: 'https://ghe.example.com',
                },
            );

            await expect(
                svc.getGithubAuthDetails(organizationAndTeamData),
            ).rejects.toThrow(InstallationUnavailableError);
        });

        it.each([undefined, 'https://github.com/'])(
            'keeps a github.com install (stored host %s) on api.github.com',
            async (host) => {
                const svc = withStored(
                    {},
                    {
                        authMode: AuthMode.OAUTH,
                        installationId: '42',
                        ...(host && { host }),
                    },
                );

                const details = await svc.getGithubAuthDetails(
                    organizationAndTeamData,
                );

                expect(details.host).toBeUndefined();
                expect(details.installationId).toBe('42');
            },
        );

        it('leaves the host of a PAT integration alone', async () => {
            const svc = withStored(
                { API_GITHUB_APP_HOST: 'https://ghe.example.com' },
                {
                    authMode: AuthMode.TOKEN,
                    host: 'https://other.example.com',
                },
            );

            const details = await svc.getGithubAuthDetails(
                organizationAndTeamData,
            );

            expect(details.host).toBe('https://other.example.com');
        });
    });

    describe('disconnecting an App install', () => {
        function disconnectable(storedHost?: string, otherLinks: any[] = []) {
            const svc = createService({
                API_GITHUB_APP_HOST: 'https://ghe.example.com',
            });
            const deleteInstallation = jest.fn().mockResolvedValue({});
            svc.createOctokitInstance = jest
                .fn()
                .mockReturnValue({ apps: { deleteInstallation } });
            svc.authIntegrationService = {
                find: jest.fn(async (filter: any) =>
                    typeof filter.authDetails.installationId === 'number'
                        ? otherLinks
                        : [],
                ),
            };
            svc.integrationService = {
                findOne: jest.fn().mockResolvedValue({
                    uuid: 'i1',
                    authIntegration: {
                        uuid: 'a1',
                        authDetails: {
                            authMode: AuthMode.OAUTH,
                            installationId: '42',
                            ...(storedHost && { host: storedHost }),
                        },
                    },
                }),
            };
            return { svc, deleteInstallation };
        }

        it('uninstalls an install linked on the App host', async () => {
            const { svc, deleteInstallation } = disconnectable(
                'https://ghe.example.com',
            );

            await svc.deleteWebhook({ organizationAndTeamData });

            expect(deleteInstallation).toHaveBeenCalledWith({
                installation_id: '42',
            });
        });

        it('uninstalls when the only other link with that id was made on another server', async () => {
            const { svc, deleteInstallation } = disconnectable(
                'https://ghe.example.com',
                [
                    {
                        uuid: 'stale',
                        authDetails: {
                            authMode: AuthMode.OAUTH,
                            installationId: 42,
                        },
                    },
                ],
            );

            await svc.deleteWebhook({ organizationAndTeamData });

            expect(deleteInstallation).toHaveBeenCalledWith({
                installation_id: '42',
            });
        });

        it('keeps it installed for another link with that id on the App host', async () => {
            const { svc, deleteInstallation } = disconnectable(
                'https://ghe.example.com',
                [
                    {
                        uuid: 'a2',
                        authDetails: {
                            authMode: AuthMode.OAUTH,
                            installationId: 42,
                            host: 'https://ghe.example.com',
                        },
                    },
                ],
            );

            await svc.deleteWebhook({ organizationAndTeamData });

            expect(deleteInstallation).not.toHaveBeenCalled();
        });

        it('does not uninstall what its id names on the App host when it was linked elsewhere', async () => {
            const { svc, deleteInstallation } = disconnectable();

            await svc.deleteWebhook({ organizationAndTeamData });

            expect(deleteInstallation).not.toHaveBeenCalled();
            expect(svc.logger.warn).toHaveBeenCalledWith(
                expect.objectContaining({
                    metadata: expect.objectContaining({
                        linkedOn: 'https://github.com',
                        appHost: 'https://ghe.example.com',
                    }),
                }),
            );
        });
    });

    describe('API clients of an App install', () => {
        let fetchSpy: jest.SpyInstance;

        beforeEach(() => {
            fetchSpy = jest
                .spyOn(globalThis, 'fetch')
                .mockResolvedValue(json({ data: { viewer: {} } }));
        });

        afterEach(() => {
            fetchSpy.mockRestore();
        });

        it('sends GraphQL calls to <host>/api/graphql', async () => {
            const svc = createService({});
            svc.getGithubAuthDetails = jest.fn().mockResolvedValue({
                authMode: AuthMode.OAUTH,
                installationId: '42',
                host: 'https://ghe.example.com',
            });
            svc.getInstallationAuthentication = jest
                .fn()
                .mockResolvedValue({ token: 'ghs_token' });

            const graphqlClient = await svc.instanceGraphQL(
                organizationAndTeamData,
            );
            await graphqlClient('query { viewer { login } }');

            expect(String(fetchSpy.mock.calls[0][0])).toBe(
                'https://ghe.example.com/api/graphql',
            );
        });
    });

    describe('revoking an installation token', () => {
        let fetchSpy: jest.SpyInstance;

        beforeEach(() => {
            fetchSpy = jest
                .spyOn(globalThis, 'fetch')
                .mockResolvedValue(new Response(null, { status: 204 }));
        });

        afterEach(() => {
            fetchSpy.mockRestore();
        });

        it('deletes it on the App host', async () => {
            const svc = createService({
                API_GITHUB_APP_HOST: 'https://ghe.example.com',
            });

            await svc.revokeInstallationToken('ghs_token');

            const [request] = fetchSpy.mock.calls[0];
            expect(String(request.url ?? request)).toBe(
                'https://ghe.example.com/api/v3/installation/token',
            );
        });

        it('deletes it on api.github.com without API_GITHUB_APP_HOST', async () => {
            await createService({}).revokeInstallationToken('ghs_token');

            const [request] = fetchSpy.mock.calls[0];
            expect(String(request.url ?? request)).toBe(
                'https://api.github.com/installation/token',
            );
        });
    });
});
