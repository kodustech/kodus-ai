import { UnauthorizedException } from '@nestjs/common';
import axios from 'axios';

import { AuthProvider } from '@libs/core/domain/enums/auth-provider.enum';
import { INTEGRATION_REQUEST_TIMEOUT_MS } from '@libs/core/infrastructure/http/integration-timeouts';
import { environment } from '@libs/ee/configs/environment';
import { AuthService } from '@libs/identity/infrastructure/adapters/services/auth/auth.service';

import { OAuthLoginUseCase } from './oauth-login.use-case';

jest.mock('axios');

/**
 * Provider login uses the OAuth app configured for the web. The real
 * AuthService runs here, so each case shows whether a session is issued.
 */
describe('OAuthLoginUseCase with the configured OAuth app', () => {
    const get = axios.get as unknown as jest.Mock;
    const post = axios.post as unknown as jest.Mock;
    const savedEnv = { ...process.env };
    const cloudMode = environment.API_CLOUD_MODE;

    const TOKEN = 'provider-token-value';
    const SECRET = 'github-secret-value';
    const GITHUB_CHECK = 'https://api.github.com/applications/github-app/token';

    const setup = () => {
        const authService = new AuthService(
            { get: jest.fn().mockReturnValue({}) } as any,
            {} as any,
            {} as any,
            {} as any,
            {} as any,
        );
        const login = jest
            .spyOn(authService, 'login')
            .mockResolvedValue({ accessToken: 'a', refreshToken: 'r' } as any);
        jest.spyOn(authService, 'validateUser').mockResolvedValue({
            uuid: 'u1',
            status: 'active',
            emailVerifiedAt: new Date(),
        } as any);
        const logger = (authService as any).logger;
        const warn = jest
            .spyOn(logger, 'warn')
            .mockImplementation(() => undefined);
        const error = jest
            .spyOn(logger, 'error')
            .mockImplementation(() => undefined);
        const logs = [warn, error];
        const signUp = { execute: jest.fn() };
        const useCase = new OAuthLoginUseCase(
            authService,
            signUp as any,
            { userLoggedIn: jest.fn() } as any,
            { update: jest.fn() } as any,
        );
        return {
            login,
            signUp,
            warn,
            error,
            logged: () => JSON.stringify(logs.flatMap((l) => l.mock.calls)),
            run: (provider: AuthProvider) =>
                useCase.execute('Dev', 'dev@example.com', TOKEN, provider),
        };
    };

    const expectRefused = async (
        ctx: ReturnType<typeof setup>,
        provider: AuthProvider,
    ) => {
        const error = await ctx.run(provider).catch((e) => e);
        expect(error).toBeInstanceOf(UnauthorizedException);
        expect(error.message).toBe('api.users.unauthorized');
        expect(ctx.login).not.toHaveBeenCalled();
        expect(ctx.signUp.execute).not.toHaveBeenCalled();
        expect(ctx.logged()).not.toContain(TOKEN);
        expect(ctx.logged()).not.toContain(SECRET);
    };

    /** An axios failure, which carries the request config. */
    const httpError = (status: number) =>
        Object.assign(new Error(`Request failed with status code ${status}`), {
            response: { status },
            config: {
                data: TOKEN,
                auth: { username: 'github-app', password: SECRET },
            },
        });

    const gitlab = (info: () => Promise<unknown>) =>
        get.mockImplementation((url: string) =>
            url.endsWith('/oauth/token/info')
                ? info()
                : Promise.resolve({
                      data: {
                          email: 'dev@example.com',
                          confirmed_at: '2026-01-01T00:00:00Z',
                      },
                  }),
        );

    beforeEach(() => {
        get.mockReset();
        post.mockReset();
        process.env = {
            ...savedEnv,
            WEB_OAUTH_GITHUB_CLIENT_ID: 'github-app',
            WEB_OAUTH_GITHUB_CLIENT_SECRET: SECRET,
            WEB_OAUTH_GITLAB_CLIENT_ID: 'gitlab-app',
        };
        delete process.env.WEB_GITLAB_OAUTH_URL;
        delete process.env.API_GITLAB_TOKEN_URL;
        (environment as any).API_CLOUD_MODE = false;
    });

    afterAll(() => {
        process.env = savedEnv;
        (environment as any).API_CLOUD_MODE = cloudMode;
    });

    describe('on cloud, where the app is always set', () => {
        beforeEach(() => {
            (environment as any).API_CLOUD_MODE = true;
        });

        it.each([
            [AuthProvider.GITHUB, 'WEB_OAUTH_GITHUB_CLIENT_ID'],
            [AuthProvider.GITHUB, 'WEB_OAUTH_GITHUB_CLIENT_SECRET'],
            [AuthProvider.GITLAB, 'WEB_OAUTH_GITLAB_CLIENT_ID'],
        ])('refuses %s and names %s when it is not set', async (provider, name) => {
            delete process.env[name];
            get.mockResolvedValue({
                data: {
                    login: 'dev',
                    email: 'dev@example.com',
                    confirmed_at: '2026-01-01T00:00:00Z',
                },
            });
            post.mockResolvedValue({
                data: { app: { client_id: 'github-app' } },
            });
            const ctx = setup();

            await expectRefused(ctx, provider);
            expect(ctx.error).toHaveBeenCalledWith({
                message: `Provider login refused: ${name} is not set on the API. Set it to the web's value.`,
                context: 'AuthService',
                metadata: { variable: name },
            });
            expect(get).not.toHaveBeenCalled();
            expect(post).not.toHaveBeenCalled();
        });

        it('signs in with a token of the configured app', async () => {
            post.mockResolvedValue({
                data: { app: { client_id: 'github-app' } },
            });
            get.mockImplementation((url: string) =>
                Promise.resolve({
                    data: url.endsWith('/user/emails')
                        ? [
                              {
                                  email: 'dev@example.com',
                                  primary: true,
                                  verified: true,
                              },
                          ]
                        : { login: 'dev' },
                }),
            );
            const ctx = setup();

            await expect(ctx.run(AuthProvider.GITHUB)).resolves.toEqual({
                accessToken: 'a',
                refreshToken: 'r',
            });
            expect(ctx.error).not.toHaveBeenCalled();
        });
    });

    describe('GitHub', () => {
        beforeEach(() => {
            get.mockImplementation((url: string) =>
                Promise.resolve({
                    data: url.endsWith('/user/emails')
                        ? [
                              {
                                  email: 'dev@example.com',
                                  primary: true,
                                  verified: true,
                              },
                          ]
                        : { login: 'dev' },
                }),
            );
        });

        it('signs in with a token of the configured app', async () => {
            post.mockResolvedValue({
                data: { app: { client_id: 'github-app' } },
            });
            const ctx = setup();

            await expect(ctx.run(AuthProvider.GITHUB)).resolves.toEqual({
                accessToken: 'a',
                refreshToken: 'r',
            });
            expect(post).toHaveBeenCalledWith(
                GITHUB_CHECK,
                { access_token: TOKEN },
                {
                    // Basic auth only: the token travels in the body.
                    headers: {
                        'Accept': 'application/vnd.github+json',
                        'X-GitHub-Api-Version': '2022-11-28',
                        'User-Agent': 'kodus-auth',
                    },
                    auth: { username: 'github-app', password: SECRET },
                    timeout: INTEGRATION_REQUEST_TIMEOUT_MS,
                },
            );
            expect(post).toHaveBeenCalledTimes(1);
        });

        it.each([
            ['a token the app did not issue', 404],
            ['app credentials GitHub does not accept', 401],
            ['a provider error', 500],
        ])('refuses %s', async (_label, status) => {
            post.mockRejectedValue(httpError(status));
            const ctx = setup();

            await expectRefused(ctx, AuthProvider.GITHUB);
            expect(get).not.toHaveBeenCalled();
            expect(ctx.warn).toHaveBeenCalledTimes(1);
            expect(ctx.warn).toHaveBeenCalledWith({
                message:
                    'Provider login not confirmed for the configured github OAuth app',
                context: 'AuthService',
                metadata: { provider: AuthProvider.GITHUB, status },
            });
            expect(ctx.error).not.toHaveBeenCalled();
        });

        it('refuses an answer that does not name the configured app', async () => {
            post.mockResolvedValue({ data: { app: { client_id: 'other' } } });
            await expectRefused(setup(), AuthProvider.GITHUB);
            expect(get).not.toHaveBeenCalled();
        });

        it.each([
            'WEB_OAUTH_GITHUB_CLIENT_ID',
            'WEB_OAUTH_GITHUB_CLIENT_SECRET',
        ])(
            'signs in as before and names %s when it is not set',
            async (name) => {
                process.env[name] = ' ';
                const ctx = setup();

                await expect(ctx.run(AuthProvider.GITHUB)).resolves.toEqual({
                    accessToken: 'a',
                    refreshToken: 'r',
                });
                expect(ctx.warn).toHaveBeenCalledWith({
                    message: `Provider login app check is off: ${name} is not set on the API. Set it to the web's value to turn the check on.`,
                    context: 'AuthService',
                    metadata: { variable: name },
                });
                expect(ctx.error).not.toHaveBeenCalled();
                expect(post).not.toHaveBeenCalled();
            },
        );
    });

    describe('GitLab', () => {
        it.each([
            ['gitlab.com', undefined, 'https://gitlab.com'],
            [
                'a self-hosted instance',
                'https://gitlab.acme.internal/oauth/authorize',
                'https://gitlab.acme.internal',
            ],
        ])(
            'signs in with a token of the configured app on %s',
            async (_label, url, origin) => {
                if (url) process.env.WEB_GITLAB_OAUTH_URL = url;
                gitlab(() =>
                    Promise.resolve({
                        data: { application: { uid: 'gitlab-app' } },
                    }),
                );
                const ctx = setup();

                await expect(ctx.run(AuthProvider.GITLAB)).resolves.toEqual({
                    accessToken: 'a',
                    refreshToken: 'r',
                });
                expect(get.mock.calls.map(([called]) => called)).toEqual([
                    `${origin}/oauth/token/info`,
                    `${origin}/api/v4/user`,
                ]);
                expect(get.mock.calls[0][1]).toEqual({
                    headers: { Authorization: `Bearer ${TOKEN}` },
                    timeout: INTEGRATION_REQUEST_TIMEOUT_MS,
                });
                expect(get.mock.calls[1][1]).toEqual({
                    headers: { Authorization: `Bearer ${TOKEN}` },
                    timeout: INTEGRATION_REQUEST_TIMEOUT_MS,
                });
            },
        );

        it.each([
            ['a different application id', { application: { uid: 'other' } }],
            ['a token without an application', { application: null }],
            ['an empty answer', undefined],
        ])('refuses %s', async (_label, data) => {
            gitlab(() => Promise.resolve({ data }));
            await expectRefused(setup(), AuthProvider.GITLAB);
            expect(get).toHaveBeenCalledTimes(1);
        });

        it.each([401, 500])(
            'refuses when GitLab answers %s',
            async (status) => {
                gitlab(() => Promise.reject(httpError(status)));
                await expectRefused(setup(), AuthProvider.GITLAB);
                expect(get).toHaveBeenCalledTimes(1);
            },
        );

        it('signs in as before and names the variable when the app is not set', async () => {
            delete process.env.WEB_OAUTH_GITLAB_CLIENT_ID;
            gitlab(() => Promise.reject(httpError(500)));
            const ctx = setup();

            await expect(ctx.run(AuthProvider.GITLAB)).resolves.toEqual({
                accessToken: 'a',
                refreshToken: 'r',
            });
            expect(ctx.warn).toHaveBeenCalledWith({
                message:
                    "Provider login app check is off: WEB_OAUTH_GITLAB_CLIENT_ID is not set on the API. Set it to the web's value to turn the check on.",
                context: 'AuthService',
                metadata: { variable: 'WEB_OAUTH_GITLAB_CLIENT_ID' },
            });
            expect(ctx.error).not.toHaveBeenCalled();
            expect(
                get.mock.calls.some(([url]) =>
                    String(url).endsWith('/oauth/token/info'),
                ),
            ).toBe(false);
        });
    });

    it('refuses Google', async () => {
        await expectRefused(setup(), AuthProvider.GOOGLE);
        expect(get).not.toHaveBeenCalled();
        expect(post).not.toHaveBeenCalled();
    });
});
