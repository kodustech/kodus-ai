// See github.service.cache.spec.ts: environment.ts only exists after the Docker build.
jest.mock(
    '../../../../../ee/configs/environment/environment',
    () => ({ environment: {} }),
    { virtual: true },
);

// A GHES host is dialed through the integration guard; the spec sees what goes through it.
const mockGuardedFetch = jest.fn();
const mockGuardLabels: string[] = [];
jest.mock('@libs/llm/gateway-address-guard', () => ({
    ...jest.requireActual('@libs/llm/gateway-address-guard'),
    integrationGuardedFetch: (_inner: unknown, label: string) => {
        mockGuardLabels.push(label);
        return mockGuardedFetch;
    },
}));

import { ConfigService } from '@nestjs/config';

import { encrypt } from '@libs/common/utils/crypto';
import { AuthMode } from '@libs/platform/domain/platformIntegrations/enums/codeManagement/authMode.enum';

import { GithubService } from './github.service';
import { devPatDownloadAllowed } from './repository-download-token';
import {
    downloadTokenProblem,
    RepositoryDownloadTokenError,
} from './repository-download-token';

const org = { organizationId: 'org-1', teamId: 'team-1' };
const TOKEN = 'ghs_fake_download_token';
const EXPIRES = '2026-10-30T13:00:00Z';

const narrow = (overrides: Record<string, unknown> = {}) => ({
    token: TOKEN,
    expires_at: EXPIRES,
    permissions: { contents: 'read', metadata: 'read' },
    repository_selection: 'selected',
    repositories: [{ id: 123456, full_name: 'acme/widgets' }],
    ...overrides,
});

function makeService(opts: {
    authDetail?: Record<string, unknown>;
    response?: Record<string, unknown>;
    env?: Record<string, string>;
}) {
    const cacheService = {
        getFromCache: jest.fn(),
        addToCache: jest.fn(),
        removeFromCache: jest.fn(),
        clearCache: jest.fn(),
        cacheExists: jest.fn(),
        getMultipleFromCache: jest.fn(),
        deleteByKeyPattern: jest.fn(),
    };
    const service = new GithubService(
        { findOne: jest.fn() } as any,
        {} as any,
        { createOrUpdateConfig: jest.fn() } as any,
        cacheService as any,
        { get: (key: string) => opts.env?.[key] } as unknown as ConfigService,
    );
    jest.spyOn(service, 'getGithubAuthDetails').mockResolvedValue({
        authToken: '',
        org: 'acme',
        authMode: AuthMode.OAUTH,
        installationId: '987',
        ...opts.authDetail,
    } as any);
    const request = jest
        .fn()
        .mockResolvedValue({ status: 201, data: opts.response ?? narrow() });
    const createOctokit = jest
        .spyOn(service as any, 'createOctokitInstance')
        .mockReturnValue({ request });
    const revoke = jest
        .spyOn(service as any, 'revokeInstallationToken')
        .mockResolvedValue(undefined);
    const installationAuth = jest.spyOn(
        service as any,
        'getInstallationAuthentication',
    );
    return {
        service,
        cacheService,
        request,
        createOctokit,
        revoke,
        installationAuth,
    };
}

function expectCacheUntouched(t: ReturnType<typeof makeService>) {
    expect(t.cacheService.getFromCache).not.toHaveBeenCalled();
    expect(t.cacheService.addToCache).not.toHaveBeenCalled();
    expect(t.cacheService.removeFromCache).not.toHaveBeenCalled();
    expect(t.installationAuth).not.toHaveBeenCalled();
}

describe('GithubService.issueRepositoryDownloadToken', () => {
    it('asks the app for one repository with contents:read only, outside the installation-token cache', async () => {
        const t = makeService({});

        const out = await t.service.issueRepositoryDownloadToken({
            organizationAndTeamData: org,
            repositoryId: '123456',
        });

        expect(out).toEqual({ token: TOKEN, expiresAt: EXPIRES });
        expect(t.request).toHaveBeenCalledTimes(1);
        const [route, body] = t.request.mock.calls[0];
        expect(route).toBe(
            'POST /app/installations/{installation_id}/access_tokens',
        );
        expect(body).toEqual({
            installation_id: 987,
            repository_ids: [123456],
            permissions: { contents: 'read' },
        });
        expect(body.repository_ids).toHaveLength(1);
        expect(body).not.toHaveProperty('repositories');
        expectCacheUntouched(t);
        expect(t.revoke).not.toHaveBeenCalled();
    });

    // The PAT is not narrowed to one repository: it never leaves the product,
    // the Runtime issuer answers a source ticket in its place.
    it('never returns the PAT of an organization connected via token auth: it answers personal_token', async () => {
        const t = makeService({
            authDetail: {
                authMode: AuthMode.TOKEN,
                installationId: undefined,
                authToken: encrypt('ghp_runtime_pat_example'),
            },
        });

        const error = await t.service
            .issueRepositoryDownloadToken({
                organizationAndTeamData: org,
                repositoryId: '123456',
            })
            .then(
                (out) => out,
                (e: unknown) => e,
            );

        expect(error).toBeInstanceOf(RepositoryDownloadTokenError);
        expect((error as RepositoryDownloadTokenError).reason).toBe('personal_token');
        expect(JSON.stringify(error)).not.toContain('ghp_runtime_pat_example');
        expect((error as Error).message).not.toContain('ghp_runtime_pat_example');
        expect(t.createOctokit).not.toHaveBeenCalled();
        expectCacheUntouched(t);
    });

    it('a dev stack allowed to hand out the PAT still gets it raw (refused in production)', async () => {
        const saved = { ...process.env };
        process.env.API_RUNTIME_DEV_ALLOW_PAT_DOWNLOAD = 'true';
        for (const k of ['NODE_ENV', 'API_RUNTIME_PRODUCTION_IMAGE', 'API_CLOUD_MODE']) delete process.env[k];
        try {
            const t = makeService({
                authDetail: {
                    authMode: AuthMode.TOKEN,
                    installationId: undefined,
                    authToken: encrypt('ghp_runtime_pat_example'),
                },
            });
            const out = await t.service.issueRepositoryDownloadToken({
                organizationAndTeamData: org,
                repositoryId: '123456',
            });
            expect(out.token).toBe('ghp_runtime_pat_example');
        } finally {
            process.env = saved;
        }
    });

    it('refuses token auth when no PAT is stored', async () => {
        const t = makeService({
            authDetail: {
                authMode: AuthMode.TOKEN,
                installationId: undefined,
                authToken: undefined,
            },
        });

        await expect(
            t.service.issueRepositoryDownloadToken({
                organizationAndTeamData: org,
                repositoryId: '123456',
            }),
        ).rejects.toMatchObject({ reason: 'unsupported_auth' });
        expect(t.createOctokit).not.toHaveBeenCalled();
        expectCacheUntouched(t);
    });

    it('refuses an app integration without installation id and a non-numeric repository id', async () => {
        const noInstall = makeService({ authDetail: { installationId: '' } });
        await expect(
            noInstall.service.issueRepositoryDownloadToken({
                organizationAndTeamData: org,
                repositoryId: '123456',
            }),
        ).rejects.toMatchObject({ reason: 'no_installation' });

        const badId = makeService({});
        await expect(
            badId.service.issueRepositoryDownloadToken({
                organizationAndTeamData: org,
                repositoryId: 'acme/widgets',
            }),
        ).rejects.toMatchObject({ reason: 'invalid_repository_id' });
        expect(badId.request).not.toHaveBeenCalled();
    });

    it.each([
        ['an extra permission', narrow({ permissions: { contents: 'read', pull_requests: 'write' } })],
        ['contents:write', narrow({ permissions: { contents: 'write' } })],
        ['a second repository', narrow({ repositories: [{ id: 123456 }, { id: 7 }] })],
        ['another repository', narrow({ repositories: [{ id: 7 }] })],
        ['all repositories', narrow({ repository_selection: 'all', repositories: undefined })],
    ])('refuses and revokes a widened response (%s) and never returns the token', async (_label, response) => {
        const t = makeService({ response });

        const error = await t.service
            .issueRepositoryDownloadToken({
                organizationAndTeamData: org,
                repositoryId: '123456',
            })
            .catch((e) => e);

        expect(error).toBeInstanceOf(RepositoryDownloadTokenError);
        expect(error.reason).toBe('unexpected_scope');
        expect(String(error.message)).not.toContain(TOKEN);
        expect(t.revoke).toHaveBeenCalledWith(TOKEN);
        expectCacheUntouched(t);
    });
});

// GitHub's answer to the mint itself: a removed or suspended App is a refusal an
// admin fixes (the trigger answers it), anything else may pass and is retried.
describe('GithubService.issueRepositoryDownloadToken when GitHub refuses the mint', () => {
    const httpError = (status: number, message: string, headers: Record<string, string> = {}) =>
        Object.assign(new Error(message), { status, response: { headers, data: { message } } });

    const mint = async (error: unknown) => {
        const t = makeService({});
        t.request.mockRejectedValue(error);
        const out = await t.service
            .issueRepositoryDownloadToken({ organizationAndTeamData: org, repositoryId: '123456' })
            .catch((e) => e);
        return { t, out };
    };

    it.each([
        ['404, the App was uninstalled', httpError(404, 'Not Found')],
        ['403, the installation is suspended', httpError(403, 'This installation has been suspended')],
        ['403, the App lacks the permission asked', httpError(403, 'Resource not accessible by integration')],
    ])('%s: no_installation, without the platform message', async (_label, error) => {
        const { t, out } = await mint(error);
        expect(out).toBeInstanceOf(RepositoryDownloadTokenError);
        expect(out.reason).toBe('no_installation');
        expect(out.message).not.toContain((error as Error).message);
        expectCacheUntouched(t);
    });

    it.each([
        ['403 rate limit', httpError(403, 'API rate limit exceeded for installation', { 'x-ratelimit-remaining': '0' })],
        ['403 secondary rate limit', httpError(403, 'You have exceeded a secondary rate limit', { 'retry-after': '60' })],
        ['401, the App credentials', httpError(401, 'Bad credentials')],
        ['502', httpError(502, 'Bad Gateway')],
        ['a network error', Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' })],
    ])('%s stays a transient failure, never a refusal', async (_label, error) => {
        const { out } = await mint(error);
        expect(out).toBe(error);
        expect(out).not.toBeInstanceOf(RepositoryDownloadTokenError);
    });
});

describe('downloadTokenProblem', () => {
    it('accepts exactly one repository with contents:read and the implicit metadata:read', () => {
        expect(downloadTokenProblem(narrow(), 123456)).toBeNull();
        expect(
            downloadTokenProblem(narrow({ permissions: { contents: 'read' } }), 123456),
        ).toBeNull();
    });

    it('refuses a response without token, expiry or contents:read', () => {
        expect(downloadTokenProblem(narrow({ token: '' }), 123456)).not.toBeNull();
        expect(downloadTokenProblem(narrow({ expires_at: 'x' }), 123456)).not.toBeNull();
        expect(
            downloadTokenProblem(narrow({ permissions: { metadata: 'read' } }), 123456),
        ).toBe('contents:read missing');
    });
});

describe('devPatDownloadAllowed (dev stacks connected with a PAT)', () => {
    it('allows the PAT as download token only with the flag, and never as production', () => {
        expect(devPatDownloadAllowed({})).toBe(false);
        expect(devPatDownloadAllowed({ API_RUNTIME_DEV_ALLOW_PAT_DOWNLOAD: 'true' })).toBe(true);
        for (const prod of [{ NODE_ENV: 'production' }, { API_RUNTIME_PRODUCTION_IMAGE: '1' }, { API_CLOUD_MODE: 'true' }]) {
            expect(devPatDownloadAllowed({ API_RUNTIME_DEV_ALLOW_PAT_DOWNLOAD: 'true', ...prod })).toBe(false);
        }
    });

    it('without the flag a PAT stays refused (the default)', async () => {
        delete process.env.API_RUNTIME_DEV_ALLOW_PAT_DOWNLOAD;
        expect(devPatDownloadAllowed(process.env)).toBe(false);
    });
});

describe('GithubService.streamRepositoryTarball', () => {
    const sha = 'a'.repeat(40);
    let fetchMock: jest.SpyInstance;
    const pat = (extra: Record<string, unknown> = {}) => ({
        authDetail: { authMode: AuthMode.TOKEN, installationId: undefined, authToken: encrypt('ghp_runtime_pat_example'), ...extra },
    });

    function tarballResponse(status: number, bytes = 'tarball-bytes') {
        return new Response(status === 200 ? bytes : 'not found body', {
            status,
            headers: { 'content-length': String(bytes.length) },
        });
    }

    beforeEach(() => {
        fetchMock = jest.spyOn(globalThis, 'fetch');
        mockGuardedFetch.mockReset();
        mockGuardLabels.length = 0;
    });
    afterEach(() => fetchMock.mockRestore());

    // By id: a renamed or transferred repository is still the one the ticket names.
    it('downloads with the PAT of a token-auth org, from the commit archive of that repository id on github.com', async () => {
        fetchMock.mockResolvedValue(tarballResponse(200));
        const t = makeService(pat());

        const out = await t.service.streamRepositoryTarball({ organizationAndTeamData: org, repositoryId: '123456', sha });

        expect(out.status).toBe(200);
        expect(out).toMatchObject({ apiHost: 'api.github.com' });
        expect(await new Response(out.body).text()).toBe('tarball-bytes');
        const [url, init] = fetchMock.mock.calls[0];
        expect(url).toBe(`https://api.github.com/repositories/123456/tarball/${sha}`);
        expect(init.headers.Authorization).toBe('Bearer ghp_runtime_pat_example');
        expect(t.createOctokit).not.toHaveBeenCalled();
        expect(mockGuardedFetch).not.toHaveBeenCalled();
        expect(t.revoke).not.toHaveBeenCalled();
    });

    it('a GHES PAT goes to its own server through the guarded fetch, never to api.github.com', async () => {
        mockGuardedFetch.mockResolvedValue(tarballResponse(200));
        const t = makeService(pat({ host: 'ghes.example.test/' }));

        const out = await t.service.streamRepositoryTarball({ organizationAndTeamData: org, repositoryId: '42', sha });

        expect(out.status).toBe(200);
        expect(out).toMatchObject({ apiHost: 'ghes.example.test' });
        expect(fetchMock).not.toHaveBeenCalled();
        expect(mockGuardLabels).toEqual(['Git server']);
        const [url, init] = mockGuardedFetch.mock.calls[0];
        expect(url).toBe(`https://ghes.example.test/api/v3/repositories/42/tarball/${sha}`);
        expect(init.headers.Authorization).toBe('Bearer ghp_runtime_pat_example');
    });

    it('an App installation downloads with a one-repo contents:read token it mints, and revokes it once GitHub answered', async () => {
        fetchMock.mockResolvedValue(tarballResponse(200));
        const t = makeService({});

        await t.service.streamRepositoryTarball({ organizationAndTeamData: org, repositoryId: '123456', sha });

        expect(t.request.mock.calls[0][1]).toEqual({ installation_id: 987, repository_ids: [123456], permissions: { contents: 'read' } });
        expect(fetchMock.mock.calls[0][1].headers.Authorization).toBe(`Bearer ${TOKEN}`);
        expect(t.revoke).toHaveBeenCalledWith(TOKEN);
    });

    // Issue 2198: the App lives on API_GITHUB_APP_HOST, so its tarball does too.
    it('an App installation on GHES downloads from the App host through the guarded fetch, never from api.github.com', async () => {
        mockGuardedFetch.mockResolvedValue(tarballResponse(200));
        const t = makeService({ env: { API_GITHUB_APP_HOST: 'https://ghe.example.test/' } });

        const out = await t.service.streamRepositoryTarball({ organizationAndTeamData: org, repositoryId: '123456', sha });

        expect(out).toMatchObject({ status: 200, apiHost: 'ghe.example.test' });
        expect(fetchMock).not.toHaveBeenCalled();
        expect(mockGuardLabels).toEqual(['Git server']);
        expect(mockGuardedFetch.mock.calls[0][0]).toBe(`https://ghe.example.test/api/v3/repositories/123456/tarball/${sha}`);
        expect(mockGuardedFetch.mock.calls[0][1].headers.Authorization).toBe(`Bearer ${TOKEN}`);
        expect(t.revoke).toHaveBeenCalledWith(TOKEN);
    });

    it('revokes the minted token when GitHub refuses or the download fails', async () => {
        for (const answer of [() => Promise.resolve(tarballResponse(404)), () => Promise.reject(new Error('socket hang up'))]) {
            fetchMock.mockImplementationOnce(answer);
            const t = makeService({});
            await t.service.streamRepositoryTarball({ organizationAndTeamData: org, repositoryId: '123456', sha }).catch(() => undefined);
            expect(t.revoke).toHaveBeenCalledWith(TOKEN);
        }
    });

    it('answers GitHub\'s status without a body when it is not 200', async () => {
        fetchMock.mockResolvedValue(tarballResponse(404));
        const t = makeService(pat());

        await expect(
            t.service.streamRepositoryTarball({ organizationAndTeamData: org, repositoryId: '1', sha }),
        ).resolves.toEqual({ status: 404 });
    });

    it('refuses a ref that is not a full SHA or an id that is not numeric, before any call', async () => {
        const t = makeService(pat());
        for (const [repositoryId, ref] of [
            ['123', 'main'],
            ['123', `${sha}/../x`],
            ['acme/widgets', sha],
            ['../1', sha],
            ['0', sha],
            ['12a', sha],
        ]) {
            await expect(
                t.service.streamRepositoryTarball({ organizationAndTeamData: org, repositoryId, sha: ref }),
            ).rejects.toBeInstanceOf(RepositoryDownloadTokenError);
        }
        expect(fetchMock).not.toHaveBeenCalled();
        expect(mockGuardedFetch).not.toHaveBeenCalled();
    });
});

describe('GithubService.repositorySourceApiHost (part of the Runtime source scope)', () => {
    let fetchMock: jest.SpyInstance;
    beforeEach(() => {
        fetchMock = jest.spyOn(globalThis, 'fetch');
        mockGuardedFetch.mockReset();
    });
    afterEach(() => fetchMock.mockRestore());

    it('is the host the tarball would come from, read from the stored connection without calling GitHub', async () => {
        const app = makeService({});
        const pat = makeService({ authDetail: { authMode: AuthMode.TOKEN, installationId: undefined, authToken: encrypt('ghp_x') } });
        const ghes = makeService({ authDetail: { authMode: AuthMode.TOKEN, installationId: undefined, authToken: encrypt('ghp_x'), host: 'https://GHES.example.test/' } });

        const appOnGhes = makeService({ env: { API_GITHUB_APP_HOST: 'https://GHE.example.test/' } });

        await expect(app.service.repositorySourceApiHost(org)).resolves.toBe('api.github.com');
        await expect(appOnGhes.service.repositorySourceApiHost(org)).resolves.toBe('ghe.example.test');
        await expect(pat.service.repositorySourceApiHost(org)).resolves.toBe('api.github.com');
        await expect(ghes.service.repositorySourceApiHost(org)).resolves.toBe('ghes.example.test');

        for (const t of [app, pat, ghes]) {
            expect(t.request).not.toHaveBeenCalled();
            expect(t.createOctokit).not.toHaveBeenCalled();
            expect(t.revoke).not.toHaveBeenCalled();
        }
        expect(fetchMock).not.toHaveBeenCalled();
        expect(mockGuardedFetch).not.toHaveBeenCalled();
    });

    it('refuses a token connection with no PAT stored', async () => {
        const t = makeService({ authDetail: { authMode: AuthMode.TOKEN, installationId: undefined, authToken: '' } });
        await expect(t.service.repositorySourceApiHost(org)).rejects.toMatchObject({ reason: 'unsupported_auth' });
    });
});

describe('GithubService.issueSubmoduleDownloadToken', () => {
    const commons = (overrides: Record<string, unknown> = {}) => narrow({ repositories: [{ id: 42, full_name: 'acme/commons' }], ...overrides });

    it('asks the installation for the submodule repository by name, contents:read only', async () => {
        const t = makeService({ response: commons() });
        await expect(t.service.issueSubmoduleDownloadToken({ organizationAndTeamData: org, fullName: 'acme/commons' })).resolves.toEqual({ token: TOKEN, expiresAt: EXPIRES });
        expect(t.request).toHaveBeenCalledWith('POST /app/installations/{installation_id}/access_tokens', { installation_id: 987, repositories: ['commons'], permissions: { contents: 'read' } });
    });

    it('names the repository when the installation does not reach it (GitHub answers 422)', async () => {
        const t = makeService({});
        t.request.mockRejectedValueOnce(Object.assign(new Error('Unprocessable'), { status: 422 }));
        await expect(t.service.issueSubmoduleDownloadToken({ organizationAndTeamData: org, fullName: 'acme/commons' })).rejects.toMatchObject({ reason: 'no_installation', message: expect.stringContaining('acme/commons') });
    });

    it("refuses and revokes a token for another owner's repository of the same name", async () => {
        const t = makeService({ response: commons({ repositories: [{ id: 42, full_name: 'other/commons' }] }) });
        await expect(t.service.issueSubmoduleDownloadToken({ organizationAndTeamData: org, fullName: 'acme/commons' })).rejects.toMatchObject({ reason: 'no_installation' });
        expect(t.revoke).toHaveBeenCalledWith(TOKEN);
    });

    it('never hands out the PAT of a token-auth organization', async () => {
        const t = makeService({ authDetail: { authMode: AuthMode.TOKEN, installationId: undefined, authToken: encrypt('ghp_personal') } });
        await expect(t.service.issueSubmoduleDownloadToken({ organizationAndTeamData: org, fullName: 'acme/commons' })).rejects.toMatchObject({ reason: 'personal_token' });
        expect(t.request).not.toHaveBeenCalled();
    });
});
