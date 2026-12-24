import { UnauthorizedException } from '@nestjs/common';
import axios from 'axios';

import { AuthProvider } from '@libs/core/domain/enums';
import { INTEGRATION_REQUEST_TIMEOUT_MS } from '@libs/core/infrastructure/http/integration-timeouts';

import { AuthService } from './auth.service';

jest.mock('axios');

/**
 * Provider email verification — the verification step `/auth/oauth` was missing:
 * resolve the identity from the provider's own API using the supplied access
 * token, and never accept a token the provider rejects.
 */
describe('AuthService.verifyOAuthProviderEmail', () => {
    const mockedGet = axios.get as unknown as jest.Mock;
    const mockedPost = axios.post as unknown as jest.Mock;
    const savedEnv = { ...process.env };

    /** GitLab confirms the configured app and answers with this profile. */
    const gitlabProfile = (data: unknown) =>
        mockedGet.mockImplementation((url: string) =>
            Promise.resolve({
                data: url.endsWith('/oauth/token/info')
                    ? { application: { uid: 'gitlab-app' } }
                    : data,
            }),
        );

    const makeService = () => {
        const configService = { get: jest.fn().mockReturnValue({}) };
        return new AuthService(
            configService as any,
            {} as any,
            {} as any,
            {} as any,
            {} as any,
        );
    };

    beforeEach(() => {
        mockedGet.mockReset();
        mockedPost.mockReset();
        mockedPost.mockResolvedValue({
            data: { app: { client_id: 'github-app' } },
        });
        process.env.WEB_OAUTH_GITHUB_CLIENT_ID = 'github-app';
        process.env.WEB_OAUTH_GITHUB_CLIENT_SECRET = 'github-secret';
        process.env.WEB_OAUTH_GITLAB_CLIENT_ID = 'gitlab-app';
    });

    afterAll(() => {
        process.env = savedEnv;
    });

    it('rejects a missing token', async () => {
        const svc = makeService();
        await expect(
            svc.verifyOAuthProviderEmail(AuthProvider.GITHUB, ''),
        ).rejects.toBeInstanceOf(UnauthorizedException);
        expect(mockedGet).not.toHaveBeenCalled();
    });

    it('rejects an unsupported provider', async () => {
        const svc = makeService();
        await expect(
            svc.verifyOAuthProviderEmail(AuthProvider.CREDENTIALS, 'tok'),
        ).rejects.toBeInstanceOf(UnauthorizedException);
    });

    it('rejects when the provider API fails (invalid token)', async () => {
        const svc = makeService();
        mockedGet.mockRejectedValue(new Error('401'));
        await expect(
            svc.verifyOAuthProviderEmail(AuthProvider.GITHUB, 'fake'),
        ).rejects.toBeInstanceOf(UnauthorizedException);
    });

    it('returns the GitHub primary verified email as-is when the profile email is absent', async () => {
        const svc = makeService();
        mockedGet.mockImplementation((url: string) => {
            if (url.endsWith('/user')) {
                return Promise.resolve({
                    data: { login: 'octocat', name: 'Octo', email: null },
                });
            }
            if (url.endsWith('/user/emails')) {
                return Promise.resolve({
                    data: [
                        {
                            email: 'other@x.com',
                            primary: false,
                            verified: true,
                        },
                        { email: 'Real@X.com', primary: true, verified: true },
                    ],
                });
            }
            return Promise.reject(new Error('unexpected url'));
        });

        const out = await svc.verifyOAuthProviderEmail(
            AuthProvider.GITHUB,
            'valid',
        );
        // As-is, not lower-cased: `getLoginData` is case-sensitive, so
        // lower-casing would miss a mixed-case account and create a new one.
        expect(out).toEqual({
            email: 'Real@X.com',
            name: 'Octo',
            emailVerified: true,
        });
    });

    it('keeps the account identity: returns the profile email as-is when it is itself verified, not the primary', async () => {
        // The web historically keyed the account on GitHub's public profile
        // email. When that address is confirmed verified, return it unchanged
        // so the existing account is found — do not switch to the primary.
        const svc = makeService();
        mockedGet.mockImplementation((url: string) => {
            if (url.endsWith('/user')) {
                return Promise.resolve({
                    data: {
                        login: 'octocat',
                        name: 'Octo',
                        email: 'Dev@Corp.com',
                    },
                });
            }
            if (url.endsWith('/user/emails')) {
                return Promise.resolve({
                    data: [
                        {
                            email: 'primary@corp.com',
                            primary: true,
                            verified: true,
                        },
                        {
                            email: 'dev@corp.com',
                            primary: false,
                            verified: true,
                        },
                    ],
                });
            }
            return Promise.reject(new Error('unexpected url'));
        });

        const out = await svc.verifyOAuthProviderEmail(
            AuthProvider.GITHUB,
            'valid',
        );
        expect(out).toEqual({
            email: 'Dev@Corp.com',
            name: 'Octo',
            emailVerified: true,
        });
    });

    it('does NOT return the profile email when it is present but unverified — falls back to the primary verified', async () => {
        // The profile email is only ever trusted when it also appears in the
        // verified list. A spoofed-but-unverified profile email must never win.
        const svc = makeService();
        mockedGet.mockImplementation((url: string) => {
            if (url.endsWith('/user')) {
                return Promise.resolve({
                    data: {
                        login: 'dev-login',
                        name: 'A',
                        email: 'unverified@corp.example',
                    },
                });
            }
            if (url.endsWith('/user/emails')) {
                return Promise.resolve({
                    data: [
                        {
                            email: 'unverified@corp.example',
                            primary: false,
                            verified: false,
                        },
                        {
                            email: 'primary@real.example',
                            primary: true,
                            verified: true,
                        },
                    ],
                });
            }
            return Promise.reject(new Error('unexpected url'));
        });

        const out = await svc.verifyOAuthProviderEmail(
            AuthProvider.GITHUB,
            'valid',
        );
        expect(out).toEqual({
            email: 'primary@real.example',
            name: 'A',
            emailVerified: true,
        });
    });

    it('rejects and logs a sanitized reason that never leaks the token when /user/emails fails', async () => {
        const svc = makeService();
        const warn = jest
            .spyOn((svc as any).logger, 'warn')
            .mockImplementation(() => undefined);
        const TOKEN = 'ghp_super_secret_token_value';
        mockedGet.mockImplementation((url: string) => {
            if (url.endsWith('/user')) {
                return Promise.resolve({
                    data: { login: 'u', email: 'x@y.com' },
                });
            }
            // A realistic axios error: the bearer token lives in config.headers,
            // never in `.message`. The log must carry the reason, not the token.
            const axiosErr: any = new Error(
                'Request failed with status code 403',
            );
            axiosErr.config = {
                headers: { Authorization: `Bearer ${TOKEN}` },
            };
            return Promise.reject(axiosErr);
        });

        await expect(
            svc.verifyOAuthProviderEmail(AuthProvider.GITHUB, TOKEN),
        ).rejects.toBeInstanceOf(UnauthorizedException);

        expect(warn).toHaveBeenCalledTimes(1);
        expect(warn).toHaveBeenCalledWith({
            message:
                'GitHub /user/emails lookup failed; rejecting OAuth login (no verified email)',
            context: 'AuthService',
            metadata: { error: 'Request failed with status code 403' },
        });
    });

    it('rejects a GitHub token with no verified email', async () => {
        const svc = makeService();
        mockedGet.mockImplementation((url: string) => {
            if (url.endsWith('/user')) {
                return Promise.resolve({ data: { login: 'x', email: null } });
            }
            return Promise.resolve({ data: [] });
        });
        await expect(
            svc.verifyOAuthProviderEmail(AuthProvider.GITHUB, 'valid'),
        ).rejects.toBeInstanceOf(UnauthorizedException);
    });

    it('rejects a GitHub token whose only email is the unverified public profile email', async () => {
        // The scenario: a real token that cannot read verified emails
        // (no `user:email` scope, so /user/emails is denied) carrying a public
        // profile email set to another address. The identity must NOT fall
        // back to that unverified email.
        const svc = makeService();
        mockedGet.mockImplementation((url: string) => {
            if (url.endsWith('/user')) {
                return Promise.resolve({
                    data: { login: 'dev-login', email: 'unverified@corp.example' },
                });
            }
            return Promise.reject(new Error('403'));
        });
        await expect(
            svc.verifyOAuthProviderEmail(
                AuthProvider.GITHUB,
                'real_but_unscoped',
            ),
        ).rejects.toBeInstanceOf(UnauthorizedException);
    });

    it('returns the GitLab account email', async () => {
        const svc = makeService();
        gitlabProfile({
            email: 'dev@gitlab.example',
            name: 'Dev',
            username: 'dev',
        });
        const out = await svc.verifyOAuthProviderEmail(
            AuthProvider.GITLAB,
            'valid',
        );
        expect(out).toEqual({
            email: 'dev@gitlab.example',
            name: 'Dev',
            emailVerified: false,
        });
    });

    it('rejects a GitLab token whose profile has no email', async () => {
        const svc = makeService();
        gitlabProfile({ name: 'Dev', username: 'dev' });
        await expect(
            svc.verifyOAuthProviderEmail(AuthProvider.GITLAB, 'valid'),
        ).rejects.toBeInstanceOf(UnauthorizedException);
    });

    it('counts a GitLab email as proven only when GitLab confirmed it', async () => {
        // A self-managed GitLab may run with email confirmation off, so an
        // address on the profile alone proves nothing.
        const svc = makeService();
        gitlabProfile({
            email: 'dev@gitlab.example',
            name: 'Dev',
            confirmed_at: '2026-01-01T00:00:00Z',
        });
        await expect(
            svc.verifyOAuthProviderEmail(AuthProvider.GITLAB, 'valid'),
        ).resolves.toEqual({
            email: 'dev@gitlab.example',
            name: 'Dev',
            emailVerified: true,
        });
    });

    it.each([
        ['not a date', 'yes'],
        ['a non-string value', { at: '2026-01-01' }],
        ['true', true],
    ])(
        'leaves a GitLab email unproven when confirmed_at is %s',
        async (_label, confirmedAt) => {
            const svc = makeService();
            gitlabProfile({
                email: 'dev@gitlab.example',
                name: 'Dev',
                confirmed_at: confirmedAt,
            });
            await expect(
                svc.verifyOAuthProviderEmail(AuthProvider.GITLAB, 'valid'),
            ).resolves.toEqual({
                email: 'dev@gitlab.example',
                name: 'Dev',
                emailVerified: false,
            });
        },
    );

    it('validates a self-hosted GitLab token against WEB_GITLAB_OAUTH_URL', async () => {
        // A self-hosted install sets only WEB_GITLAB_OAUTH_URL (the documented
        // variable the web uses); API_GITLAB_TOKEN_URL ships empty. The token
        // must be checked against that instance, not gitlab.com.
        const svc = makeService();
        const prev = process.env.WEB_GITLAB_OAUTH_URL;
        process.env.WEB_GITLAB_OAUTH_URL =
            'https://gitlab.acme.internal/oauth/authorize';
        gitlabProfile({
            email: 'dev@acme.internal',
            name: 'Dev',
            username: 'dev',
        });
        try {
            const out = await svc.verifyOAuthProviderEmail(
                AuthProvider.GITLAB,
                'valid',
            );
            expect(out).toEqual({
                email: 'dev@acme.internal',
                name: 'Dev',
                emailVerified: false,
            });
            expect(mockedGet).toHaveBeenCalledWith(
                'https://gitlab.acme.internal/api/v4/user',
                {
                    headers: { Authorization: 'Bearer valid' },
                    timeout: INTEGRATION_REQUEST_TIMEOUT_MS,
                },
            );
        } finally {
            if (prev === undefined) delete process.env.WEB_GITLAB_OAUTH_URL;
            else process.env.WEB_GITLAB_OAUTH_URL = prev;
        }
    });

    it('falls back to the public gitlab.com API when WEB_GITLAB_OAUTH_URL is not set', async () => {
        // The inactive direction of the guard: with no self-hosted URL the
        // token must be validated against gitlab.com, not against
        // `undefined/api/v4/user`.
        const svc = makeService();
        const prev = process.env.WEB_GITLAB_OAUTH_URL;
        delete process.env.WEB_GITLAB_OAUTH_URL;
        gitlabProfile({
            email: 'dev@gitlab.example',
            name: 'Dev',
            username: 'dev',
        });
        try {
            await svc.verifyOAuthProviderEmail(AuthProvider.GITLAB, 'valid');
            expect(mockedGet).toHaveBeenCalledWith(
                'https://gitlab.com/api/v4/user',
                {
                    headers: { Authorization: 'Bearer valid' },
                    timeout: INTEGRATION_REQUEST_TIMEOUT_MS,
                },
            );
        } finally {
            if (prev !== undefined) process.env.WEB_GITLAB_OAUTH_URL = prev;
        }
    });

    // Sign-in is by GitHub or GitLab only.
    it.each([AuthProvider.GOOGLE, AuthProvider.CREDENTIALS, AuthProvider.SSO])(
        'refuses the provider %s without calling anything',
        async (provider) => {
            const svc = makeService();
            await expect(
                svc.verifyOAuthProviderEmail(provider, 'valid'),
            ).rejects.toBeInstanceOf(UnauthorizedException);
            expect(mockedGet).not.toHaveBeenCalled();
            expect(mockedPost).not.toHaveBeenCalled();
        },
    );
});
