import {
    BadRequestException,
    InternalServerErrorException,
} from '@nestjs/common';

import { GatewayAddressRefusedError } from '@libs/llm/gateway-address-guard';

import { writtenError } from '../__tests__/written-log';
import { GithubService } from './github.service';
import {
    githubUserAuthorizationUrl,
    INSTALLATION_STATE_TTL_MS,
    InstallationAuthorizationError,
    openInstallationState,
    sealInstallationState,
} from './installation-authorization';

/**
 * A GitHub App installation id is a GitHub-wide integer and the App's own key
 * mints a token for any installation of the App. Linking one to a Kodus team
 * therefore needs GitHub's word that the person linking can see it: the code
 * from GitHub's user authorization of the App, under a state Kodus issued to
 * that user for that installation.
 */
describe('GitHub installation linking', () => {
    const ORG = 'org-1';
    const USER = 'user-1';
    const INSTALLATION = '4242';

    const state = (over: Partial<Record<string, string>> = {}) =>
        sealInstallationState({
            installationId: INSTALLATION,
            userId: USER,
            organizationId: ORG,
            ...over,
        });

    const setup = (opts: {
        userInstallations?: number[];
        linkedTo?: string | string[];
        codeAccepted?: boolean;
    }) => {
        const svc: any = Object.create(GithubService.prototype);
        const appAuth = jest.fn(async (args: any) => {
            if (args.type === 'oauth-user') {
                if (opts.codeAccepted === false) {
                    throw new Error('bad_verification_code');
                }
                return { token: 'ghu_user_token' };
            }
            return { token: 'ghs_installation_token', installationId: 4242 };
        });
        const appOctokit = {
            auth: appAuth,
            rest: {
                apps: {
                    getInstallation: jest.fn().mockResolvedValue({
                        data: {
                            account: { login: 'acme' },
                            target_type: 'Organization',
                        },
                    }),
                },
            },
        };
        const paginate = jest
            .fn()
            .mockResolvedValue(
                (opts.userInstallations ?? [4242]).map((id) => ({ id })),
            );
        svc.assertGithubOAuthEnv = jest.fn();
        // Every URL setting is the web app's; the App stays on github.com.
        svc.configService = {
            get: (key: string) =>
                key === 'API_GITHUB_APP_HOST'
                    ? undefined
                    : 'https://app.example.test/',
        };
        svc.createOctokitInstance = jest.fn().mockReturnValue(appOctokit);
        svc.createUserOctokit = jest.fn().mockReturnValue({ paginate });
        const linkedTo = [opts.linkedTo ?? []].flat();
        svc.authIntegrationService = {
            find: jest.fn(async (filter: any) =>
                typeof filter.authDetails.installationId === 'number'
                    ? linkedTo.map((uuid) => ({ organization: { uuid } }))
                    : [],
            ),
        };
        svc.checkRepositoryPermissions = jest
            .fn()
            .mockResolvedValue({ success: true });
        svc.integrationService = {
            findOne: jest.fn().mockResolvedValue(null),
            find: jest.fn().mockResolvedValue([]),
        };
        svc.handleIntegration = jest.fn().mockResolvedValue(undefined);
        svc.findOneByOrganizationId = jest
            .fn()
            .mockResolvedValue({ installationStatus: 'SUCCESS' });
        svc.logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };
        return { svc, appAuth, paginate, appOctokit };
    };

    const link = (svc: any, over: Record<string, unknown> = {}) =>
        svc.authenticateWithCodeOauth({
            code: INSTALLATION,
            authMode: 'OAUTH',
            userId: USER,
            githubCode: 'gh-code',
            githubState: state(),
            organizationAndTeamData: { organizationId: ORG, teamId: 't1' },
            ...over,
        });

    const mintedInstallationToken = (appAuth: jest.Mock) =>
        appAuth.mock.calls.some(([a]) => a.type === 'installation');

    it('links an installation the user can see on GitHub', async () => {
        const { svc, appAuth, paginate } = setup({});
        const res = await link(svc);
        expect(res.success).toBe(true);
        expect(appAuth).toHaveBeenCalledWith({
            type: 'oauth-user',
            code: 'gh-code',
            redirectUrl:
                'https://app.example.test/api/auth/callback/github/installation',
        });
        expect(svc.createUserOctokit).toHaveBeenCalledWith('ghu_user_token');
        expect(paginate).toHaveBeenCalledWith('GET /user/installations', {
            per_page: 100,
        });
        expect(svc.handleIntegration).toHaveBeenCalled();
    });

    const MISSING = 'The GitHub authorization is missing or invalid';
    const ANOTHER =
        'The GitHub authorization was issued for another connection';

    // Every failure ends as a BadRequestException, so each case names the
    // check that refused it: the type alone passes with any check removed.
    it.each([
        [
            'no GitHub authorization at all',
            { githubCode: undefined, githubState: undefined },
            MISSING,
        ],
        ['no code', { githubCode: undefined }, MISSING],
        ['a code that is not text', { githubCode: 123 }, MISSING],
        ['a code that is an object', { githubCode: { a: 1 } }, MISSING],
        ['a forged state', { githubState: 'eyJ4IjoxfQ.forged' }, MISSING],
        [
            'an expired state',
            {
                githubState: sealInstallationState(
                    {
                        installationId: INSTALLATION,
                        userId: USER,
                        organizationId: ORG,
                    },
                    Date.now() - INSTALLATION_STATE_TTL_MS - 1,
                ),
            },
            'The GitHub authorization expired',
        ],
        [
            'a state for another installation',
            { githubState: state({ installationId: '999' }) },
            ANOTHER,
        ],
        [
            'a state issued to another user',
            { githubState: state({ userId: 'user-2' }) },
            ANOTHER,
        ],
        [
            'a state for another organization',
            { githubState: state({ organizationId: 'org-2' }) },
            ANOTHER,
        ],
        [
            'a non-numeric installation id, even under a state sealed for it',
            {
                code: '42; drop',
                githubState: state({ installationId: '42; drop' }),
            },
            'Invalid GitHub installation id.',
        ],
    ])(
        'refuses %s, before any installation token',
        async (_, over, message) => {
            const { svc, appAuth } = setup({});
            const refusal = link(svc, over);
            await expect(refusal).rejects.toBeInstanceOf(BadRequestException);
            await expect(refusal).rejects.toThrow(message);
            expect(mintedInstallationToken(appAuth)).toBe(false);
            expect(svc.handleIntegration).not.toHaveBeenCalled();
        },
    );

    it('reports a missing API_CRYPTO_KEY instead of calling the state invalid', async () => {
        const { svc } = setup({});
        const params = {
            code: INSTALLATION,
            userId: USER,
            githubCode: 'gh-code',
            githubState: state(),
            organizationAndTeamData: { organizationId: ORG, teamId: 't1' },
        };
        const previous = process.env.API_CRYPTO_KEY;
        delete process.env.API_CRYPTO_KEY;
        try {
            await expect(svc.authenticateWithCodeOauth(params)).rejects.toThrow(
                'API_CRYPTO_KEY',
            );
        } finally {
            process.env.API_CRYPTO_KEY = previous;
        }
        expect(svc.handleIntegration).not.toHaveBeenCalled();
    });

    it('links an installation among the several the user can see', async () => {
        const { svc } = setup({ userInstallations: [1, 4242, 7] });
        await expect(link(svc)).resolves.toEqual(
            expect.objectContaining({ success: true }),
        );
    });

    it('looks for the active links of the installation, as a number and as text', async () => {
        const { svc } = setup({});
        await link(svc);
        expect(svc.authIntegrationService.find).toHaveBeenCalledWith({
            authDetails: { installationId: 4242 },
            status: true,
        });
        expect(svc.authIntegrationService.find).toHaveBeenCalledWith({
            authDetails: { installationId: INSTALLATION },
            status: true,
        });
    });

    it('ignores a link without an organization', async () => {
        const { svc } = setup({});
        svc.authIntegrationService.find = jest.fn(async () => [
            { organization: null },
            null,
        ]);
        await expect(link(svc)).resolves.toEqual(
            expect.objectContaining({ success: true }),
        );
    });

    it('refuses an installation the user cannot see on GitHub', async () => {
        const { svc, appAuth } = setup({ userInstallations: [1, 2] });
        await expect(link(svc)).rejects.toThrow(
            'cannot access this installation',
        );
        expect(mintedInstallationToken(appAuth)).toBe(false);
        expect(svc.handleIntegration).not.toHaveBeenCalled();
    });

    it('links when GitHub lists a null entry among the user installations', async () => {
        const { svc, paginate } = setup({});
        paginate.mockResolvedValue([null, { id: 4242 }]);
        await expect(link(svc)).resolves.toEqual(
            expect.objectContaining({ success: true }),
        );
    });

    it('refuses when GitHub rejects the code', async () => {
        const { svc } = setup({ codeAccepted: false });
        await expect(link(svc)).rejects.toThrow(
            'GitHub did not accept the authorization',
        );
        expect(svc.handleIntegration).not.toHaveBeenCalled();
    });

    it('refuses an installation already linked to another organization', async () => {
        const { svc } = setup({ linkedTo: 'org-2' });
        await expect(link(svc)).rejects.toThrow(
            'already connected to another Kodus organization',
        );
        expect(svc.handleIntegration).not.toHaveBeenCalled();
    });

    it('refuses an installation linked to the same and to another organization', async () => {
        const { svc } = setup({ linkedTo: [ORG, 'org-2'] });
        await expect(link(svc)).rejects.toThrow(
            'already connected to another Kodus organization',
        );
        expect(svc.handleIntegration).not.toHaveBeenCalled();
    });

    it('refuses the link when the existing links cannot be read', async () => {
        const { svc } = setup({});
        svc.authIntegrationService.find = jest
            .fn()
            .mockRejectedValue(new Error('connection terminated'));
        await expect(link(svc)).rejects.toThrow();
        expect(svc.handleIntegration).not.toHaveBeenCalled();
    });

    it('relinks an installation already linked to the same organization', async () => {
        const { svc } = setup({ linkedTo: ORG });
        await expect(link(svc)).resolves.toEqual(
            expect.objectContaining({ success: true }),
        );
    });

    describe('logs', () => {
        const logged = (fn: jest.Mock) =>
            JSON.stringify(fn.mock.calls.map(([entry]) => entry));

        it('logs where an unexpected error stopped the link, with the original error', async () => {
            const { svc, appOctokit } = setup({});
            const original = new TypeError(
                "Cannot read properties of null (reading 'id')",
            );
            appOctokit.rest.apps.getInstallation.mockRejectedValue(original);

            const thrown = await link(svc).catch((e) => e);

            // Not a 400 carrying the raw message: the exception filter
            // answers 500 with its own words and reports it.
            expect(thrown).toBe(original);
            expect(svc.logger.error).toHaveBeenCalledTimes(1);
            expect(svc.logger.error).toHaveBeenCalledWith(
                expect.objectContaining({
                    message: 'GitHub App installation link failed',
                    error: original,
                    metadata: expect.objectContaining({
                        step: 'get-installation',
                        installationId: INSTALLATION,
                        userId: USER,
                    }),
                }),
            );
        });

        it.each([
            [
                'a user who cannot see the installation',
                { userInstallations: [1] },
                'list-user-installations',
            ],
            [
                'a code GitHub rejects',
                { codeAccepted: false },
                'exchange-user-code',
            ],
        ])(
            'logs a refusal for %s as a warning with its step',
            async (_, opts, step) => {
                const { svc } = setup(opts);
                await expect(link(svc)).rejects.toBeInstanceOf(
                    BadRequestException,
                );
                expect(svc.logger.error).not.toHaveBeenCalled();
                expect(svc.logger.warn).toHaveBeenCalledWith(
                    expect.objectContaining({
                        message: 'GitHub App installation link refused',
                        metadata: expect.objectContaining({
                            step: expect.any(String),
                            reason: expect.any(String),
                        }),
                    }),
                );
                expect(svc.logger.warn.mock.calls[0][0].metadata.step).toBe(
                    step,
                );
            },
        );

        it('refuses in words when GitHub denies the App a token for the installation', async () => {
            const { svc, appAuth } = setup({});
            const denied = Object.assign(new Error('Not Found'), {
                status: 404,
                request: { url: '/app/installations/4242/access_tokens' },
            });
            appAuth.mockImplementation(async (args: any) => {
                if (args.type === 'oauth-user') return { token: 'ghu_user' };
                throw denied;
            });

            const thrown = await link(svc).catch((e) => e);

            expect(thrown).toBeInstanceOf(BadRequestException);
            expect(thrown.message).toBe(
                'GitHub could not find what the connection points at (404). Check the host, the organization and the installation.',
            );
            expect(thrown.cause).toBe(denied);
            expect(svc.logger.error).not.toHaveBeenCalled();
            expect(svc.logger.warn).toHaveBeenCalledWith(
                expect.objectContaining({
                    message: 'GitHub App installation link refused',
                    // What GitHub said, for whoever reads the warning.
                    error: denied,
                    metadata: expect.objectContaining({
                        step: 'mint-installation-token',
                        githubStatus: 404,
                    }),
                }),
            );
        });

        it('treats a 401 to the App as a fault in Kodus credentials, not a refusal', async () => {
            // The user gives no token here: GitHub refusing the App's JWT
            // means a wrong private key or a skewed clock on our side.
            const { svc, appAuth } = setup({});
            const rejected = Object.assign(new Error('Bad credentials'), {
                status: 401,
                request: { url: '/app/installations/4242/access_tokens' },
            });
            appAuth.mockImplementation(async (args: any) => {
                if (args.type === 'oauth-user') return { token: 'ghu_user' };
                throw rejected;
            });

            const thrown = await link(svc).catch((e) => e);

            expect(thrown).toBe(rejected);
            expect(svc.logger.warn).not.toHaveBeenCalled();
            expect(svc.logger.error).toHaveBeenCalledWith(
                expect.objectContaining({
                    message: 'GitHub App installation link failed',
                    error: rejected,
                    metadata: expect.objectContaining({
                        step: 'mint-installation-token',
                        githubStatus: 401,
                    }),
                }),
            );
        });

        it('never logs GitHub authorization code or state', async () => {
            const { svc, appOctokit } = setup({});
            appOctokit.rest.apps.getInstallation.mockRejectedValue(
                new Error('boom'),
            );
            const githubState = state();
            await link(svc, { githubState }).catch(() => undefined);
            await link(svc, { githubState: state({ userId: 'user-2' }) }).catch(
                () => undefined,
            );
            const all = logged(svc.logger.error) + logged(svc.logger.warn);
            expect(all).not.toContain('gh-code');
            expect(all).not.toContain(githubState);
        });

        it('logs a successful link with whether it created the integration', async () => {
            const { svc } = setup({});
            await link(svc);
            expect(svc.logger.log).toHaveBeenCalledWith(
                expect.objectContaining({
                    message: 'GitHub App installation linked',
                    metadata: expect.objectContaining({
                        step: 'update-installation-status',
                        targetType: 'Organization',
                        hasAccount: true,
                        created: true,
                    }),
                }),
            );
        });
    });

    describe('createAuthIntegration', () => {
        const PAT = 'ghp_secret_pat';
        const base = {
            organizationAndTeamData: { organizationId: ORG, teamId: 't1' },
        };
        const service = () => {
            const svc: any = Object.create(GithubService.prototype);
            svc.logger = { warn: jest.fn(), error: jest.fn() };
            return svc;
        };

        it('leaves an App link failure to the link, which already logged it', async () => {
            const svc = service();
            const fault = new TypeError(
                "Cannot read properties of null (reading 'id')",
            );
            svc.authenticateWithCodeOauth = jest.fn().mockRejectedValue(fault);

            const thrown = await svc
                .createAuthIntegration({
                    ...base,
                    authMode: 'oauth',
                    code: INSTALLATION,
                    githubCode: 'gh-oauth-code',
                    githubState: 'sealed.state',
                })
                .catch((e: unknown) => e);

            expect(thrown).toBe(fault);
            expect(svc.logger.error).not.toHaveBeenCalled();
            expect(svc.logger.warn).not.toHaveBeenCalled();
        });

        it('passes a host 401 from an App link through without mapping it again', async () => {
            const svc = service();
            const rejected = Object.assign(new Error('Bad credentials'), {
                status: 401,
                request: {},
            });
            svc.authenticateWithCodeOauth = jest
                .fn()
                .mockRejectedValue(rejected);

            await expect(
                svc.createAuthIntegration({ ...base, authMode: 'oauth' }),
            ).rejects.toBe(rejected);
        });

        it('keeps an App link refusal and its words', async () => {
            const svc = service();
            const refusal = new BadRequestException(
                'This GitHub installation is already connected to another Kodus organization.',
            );
            svc.authenticateWithCodeOauth = jest
                .fn()
                .mockRejectedValue(refusal);

            await expect(
                svc.createAuthIntegration({ ...base, authMode: 'oauth' }),
            ).rejects.toBe(refusal);
        });

        it('logs an unexpected PAT link failure once, without the PAT, and leaves the answer to the filter', async () => {
            const svc = service();
            const fault = new TypeError(
                "Cannot read properties of undefined (reading 'login')",
            );
            svc.authenticateWithToken = jest.fn().mockRejectedValue(fault);

            const thrown = await svc
                .createAuthIntegration({
                    ...base,
                    authMode: 'token',
                    token: PAT,
                })
                .catch((e: unknown) => e);

            expect(thrown).toBe(fault);
            expect(svc.logger.error).toHaveBeenCalledTimes(1);
            expect(svc.logger.error.mock.calls[0][0]).toEqual(
                expect.objectContaining({
                    message: 'Failed to create GitHub integration',
                    error: fault,
                    metadata: {
                        organizationAndTeamData: base.organizationAndTeamData,
                        authMode: 'token',
                        host: undefined,
                    },
                }),
            );
            expect(JSON.stringify(svc.logger.error.mock.calls)).not.toContain(
                PAT,
            );
        });

        it('logs what GitHub said for a temporary network failure, not the 503', async () => {
            const svc = service();
            // octokit's shape: RequestError(500) -> fetch's TypeError -> the socket error.
            const reset = Object.assign(new Error('fetch failed'), {
                status: 500,
                request: { url: '/user' },
                cause: Object.assign(new TypeError('fetch failed'), {
                    cause: Object.assign(new Error('read ECONNRESET'), {
                        code: 'ECONNRESET',
                    }),
                }),
            });
            svc.createUserOctokitClient = jest.fn().mockReturnValue({
                rest: {
                    users: {
                        getAuthenticated: jest.fn().mockRejectedValue(reset),
                    },
                },
            });

            const thrown = await svc
                .createAuthIntegration({
                    ...base,
                    authMode: 'token',
                    token: PAT,
                })
                .catch((e: unknown) => e);

            expect(thrown.getStatus()).toBe(503);
            expect(svc.logger.warn).not.toHaveBeenCalled();
            expect(svc.logger.error.mock.calls).toEqual([
                [
                    {
                        message: 'Failed to create GitHub integration',
                        context: 'GithubService',
                        error: reset,
                        metadata: {
                            organizationAndTeamData:
                                base.organizationAndTeamData,
                            authMode: 'token',
                            host: undefined,
                            networkCode: 'ECONNRESET',
                            hostRequest: '/user',
                        },
                    },
                ],
            ]);
        });

        it('refuses in words a host Kodus refuses to connect to', async () => {
            const svc = service();
            // octokit's shape: RequestError(500) -> fetch's TypeError -> the guard.
            const refused = new GatewayAddressRefusedError(
                'ghes.example.test',
                '10.0.0.7',
                'Git server',
            );
            const err = Object.assign(new Error('fetch failed'), {
                status: 500,
                request: { url: '/user' },
                cause: Object.assign(new TypeError('fetch failed'), {
                    cause: refused,
                }),
            });
            svc.createUserOctokitClient = jest.fn().mockReturnValue({
                rest: {
                    users: {
                        getAuthenticated: jest.fn().mockRejectedValue(err),
                    },
                },
            });

            const thrown = await svc
                .createAuthIntegration({
                    ...base,
                    authMode: 'token',
                    token: PAT,
                })
                .catch((e: unknown) => e);

            expect(thrown).toBeInstanceOf(BadRequestException);
            expect(thrown.message).toBe(refused.message);
            expect(svc.logger.error).not.toHaveBeenCalled();
            expect(svc.logger.warn.mock.calls).toEqual([
                [
                    {
                        message: 'GitHub integration refused',
                        context: 'GithubService',
                        metadata: {
                            organizationAndTeamData:
                                base.organizationAndTeamData,
                            authMode: 'token',
                            host: undefined,
                            reason: refused.message,
                        },
                    },
                ],
            ]);
        });

        it('refuses a PAT GitHub does not accept in words, logged as a warning', async () => {
            const svc = service();
            // The request as octokit keeps it, holding the token it was sent with.
            const bad = Object.assign(new Error('Bad credentials'), {
                status: 401,
                request: {
                    method: 'GET',
                    url: 'https://api.github.com/user',
                    headers: { authorization: `token ${PAT}` },
                },
            });
            svc.createUserOctokitClient = jest.fn().mockReturnValue({
                rest: {
                    users: {
                        getAuthenticated: jest.fn().mockRejectedValue(bad),
                    },
                },
            });

            const thrown = await svc
                .createAuthIntegration({
                    ...base,
                    authMode: 'token',
                    token: PAT,
                })
                .catch((e: unknown) => e);

            expect(thrown).toBeInstanceOf(BadRequestException);
            expect(thrown.message).toBe(
                'GitHub did not accept the credentials (401). Check the token and try again.',
            );
            expect(svc.logger.error).not.toHaveBeenCalled();
            expect(svc.logger.warn).toHaveBeenCalledTimes(1);
            const logged = svc.logger.warn.mock.calls[0][0];
            expect(logged).toEqual(
                expect.objectContaining({
                    message: 'GitHub integration refused',
                    error: bad,
                    metadata: expect.objectContaining({
                        reason: thrown.message,
                    }),
                }),
            );
            // What the logger writes for GitHub's error: its status, not the
            // token it was sent with.
            const line = writtenError(logged.error);
            expect(JSON.parse(line).error.status).toBe(401);
            expect(line).not.toContain(PAT);
            expect(JSON.stringify(logged.metadata)).not.toContain(PAT);
        });
    });

    describe('getInstallationAuthorizationUrl', () => {
        it("returns GitHub's authorization page with a state for the user", () => {
            const svc: any = Object.create(GithubService.prototype);
            svc.assertGithubOAuthEnv = jest.fn();
            svc.configService = {
                get: (key: string) =>
                    ({
                        GLOBAL_GITHUB_CLIENT_ID: 'Iv1.client',
                        API_FRONTEND_URL: 'https://app.example.test',
                    })[key],
            };
            const { url } = svc.getInstallationAuthorizationUrl({
                installationId: INSTALLATION,
                userId: USER,
                organizationId: ORG,
            });
            const parsed = new URL(url);
            expect(parsed.origin + parsed.pathname).toBe(
                'https://github.com/login/oauth/authorize',
            );
            expect(parsed.searchParams.get('client_id')).toBe('Iv1.client');
            // Never the App's first callback URL, which is the sign-in one.
            expect(parsed.searchParams.get('redirect_uri')).toBe(
                'https://app.example.test/api/auth/callback/github/installation',
            );
            expect(
                openInstallationState(parsed.searchParams.get('state')),
            ).toEqual({
                installationId: INSTALLATION,
                userId: USER,
                organizationId: ORG,
            });
        });

        it('falls back to NEXTAUTH_URL, which self-hosted installs set', () => {
            const svc: any = Object.create(GithubService.prototype);
            svc.assertGithubOAuthEnv = jest.fn();
            svc.configService = {
                get: (key: string) =>
                    ({
                        GLOBAL_GITHUB_CLIENT_ID: 'Iv1.client',
                        NEXTAUTH_URL: 'https://kodus-web.example.test',
                    })[key],
            };
            const { url } = svc.getInstallationAuthorizationUrl({
                installationId: INSTALLATION,
                userId: USER,
                organizationId: ORG,
            });
            expect(new URL(url).searchParams.get('redirect_uri')).toBe(
                'https://kodus-web.example.test/api/auth/callback/github/installation',
            );
        });

        it('reports a missing web URL as a server error, not a bad request', () => {
            const svc: any = Object.create(GithubService.prototype);
            svc.assertGithubOAuthEnv = jest.fn();
            svc.configService = { get: () => undefined };
            expect(() =>
                svc.getInstallationAuthorizationUrl({
                    installationId: INSTALLATION,
                    userId: USER,
                    organizationId: ORG,
                }),
            ).toThrow(InternalServerErrorException);
        });

        it('refuses an installation id that is not a number', () => {
            const svc: any = Object.create(GithubService.prototype);
            svc.assertGithubOAuthEnv = jest.fn();
            expect(() =>
                svc.getInstallationAuthorizationUrl({
                    installationId: '../x',
                    userId: USER,
                    organizationId: ORG,
                }),
            ).toThrow(BadRequestException);
        });
    });

    describe('installation state', () => {
        it('expires', () => {
            const sealed = sealInstallationState(
                {
                    installationId: INSTALLATION,
                    userId: USER,
                    organizationId: ORG,
                },
                0,
            );
            expect(() =>
                openInstallationState(sealed, INSTALLATION_STATE_TTL_MS + 1),
            ).toThrow('expired');
        });

        it('rejects a payload changed after sealing', () => {
            const [, signature] = state().split('.');
            const forged = Buffer.from(
                JSON.stringify({
                    installationId: '999',
                    userId: USER,
                    organizationId: ORG,
                    expiresAt: Date.now() + 60_000,
                }),
            ).toString('base64url');
            expect(() =>
                openInstallationState(`${forged}.${signature}`),
            ).toThrow('invalid');
        });

        // A user mid-authorization during the deploy holds a state sealed in
        // the earlier format (fields at the top level), still validly signed.
        it('refuses a state in the earlier format as invalid, not with a crash', () => {
            const { createHmac, hkdfSync } = jest.requireActual(
                'node:crypto',
            ) as typeof import('node:crypto');
            const key = Buffer.from(
                hkdfSync(
                    'sha256',
                    Buffer.from(process.env.API_CRYPTO_KEY ?? '', 'hex'),
                    Buffer.alloc(0),
                    'kodus/github-installation-authorization/v1',
                    32,
                ),
            );
            const data = Buffer.from(
                JSON.stringify({
                    installationId: INSTALLATION,
                    userId: USER,
                    organizationId: ORG,
                    expiresAt: Date.now() + 60_000,
                }),
            ).toString('base64url');
            const signature = createHmac('sha256', key)
                .update(data)
                .digest('base64url');

            expect(() => openInstallationState(`${data}.${signature}`)).toThrow(
                InstallationAuthorizationError,
            );
        });

        it('builds the authorization URL with an encoded state', () => {
            const url = new URL(
                githubUserAuthorizationUrl(
                    'Iv1.c',
                    'a.b+c',
                    'https://x.test/github-integration',
                ),
            );
            expect(url.searchParams.get('state')).toBe('a.b+c');
            expect(url.searchParams.get('redirect_uri')).toBe(
                'https://x.test/github-integration',
            );
        });
    });
});
