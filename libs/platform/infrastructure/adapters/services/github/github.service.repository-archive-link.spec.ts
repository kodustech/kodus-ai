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

const org = { organizationId: 'org-1', teamId: 'team-1' };

function makeService(opts: {
    authDetail?: Record<string, unknown>;
    response?: Record<string, unknown>;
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
        { get: jest.fn() } as unknown as ConfigService,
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
        .mockResolvedValue({ status: 201, data: opts.response ?? {} });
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


describe('GithubService.repositoryArchiveLink (the Runtime cell downloads from GitHub, not through Kodus)', () => {
    const sha = 'b'.repeat(40);
    const PAT = 'ghp_runtime_pat_example';
    const repository = { id: '123456', name: 'widgets' };
    let fetchMock: jest.SpyInstance;
    const pat = (extra: Record<string, unknown> = {}) => ({
        authDetail: { authMode: AuthMode.TOKEN, installationId: undefined, authToken: encrypt(PAT), ...extra },
    });
    const redirect = (location: string | null, status = 302) =>
        new Response(null, { status, headers: location ? { location } : {} });

    beforeEach(() => {
        fetchMock = jest.spyOn(globalThis, 'fetch');
        mockGuardedFetch.mockReset();
    });
    afterEach(() => fetchMock.mockRestore());

    it('asks api.github.com with the PAT, follows no redirect, and answers the Location GitHub signed', async () => {
        const signed = `https://codeload.github.com/acme/widgets/legacy.tar.gz/${sha}?token=SIGNEDtoken123`;
        fetchMock.mockResolvedValue(redirect(signed));
        const t = makeService(pat());

        const out = await t.service.repositoryArchiveLink({ organizationAndTeamData: org, repository, sha });

        expect(out).toEqual({ kind: 'link', location: signed, apiHost: 'api.github.com' });
        expect(fetchMock).toHaveBeenCalledTimes(1);
        const [url, init] = fetchMock.mock.calls[0];
        expect(url).toBe(`https://api.github.com/repositories/123456/tarball/${sha}`);
        expect(init.redirect).toBe('manual');
        expect(init.headers.Authorization).toBe(`Bearer ${PAT}`);
        // The PAT goes to the API only: the answer carries GitHub's signed URL, never the PAT.
        expect(JSON.stringify(out)).not.toContain(PAT);
    });

    it('asks for the 64-character commit of a SHA-256 repository', async () => {
        const sha256 = 'd'.repeat(64);
        const signed = `https://codeload.github.com/acme/widgets/legacy.tar.gz/${sha256}?token=SIGNEDtoken123`;
        fetchMock.mockResolvedValue(redirect(signed));
        await expect(makeService(pat()).service.repositoryArchiveLink({ organizationAndTeamData: org, repository, sha: sha256 })).resolves.toMatchObject({ kind: 'link', location: signed });
        expect(fetchMock.mock.calls[0][0]).toBe(`https://api.github.com/repositories/123456/tarball/${sha256}`);
    });

    it('a GHES server is never a link (cells must not reach a private host): nothing is called', async () => {
        const t = makeService(pat({ host: 'ghes.example.test/' }));

        await expect(t.service.repositoryArchiveLink({ organizationAndTeamData: org, repository, sha })).resolves.toEqual({ kind: 'none', reason: 'self_hosted_server' });
        expect(fetchMock).not.toHaveBeenCalled();
        expect(mockGuardedFetch).not.toHaveBeenCalled();
    });

    it('an App installation is not a link (its cell already gets a one-repository token): nothing is called', async () => {
        const t = makeService({});

        await expect(t.service.repositoryArchiveLink({ organizationAndTeamData: org, repository, sha })).resolves.toEqual({ kind: 'none', reason: 'not_a_personal_token' });
        expect(fetchMock).not.toHaveBeenCalled();
        expect(t.createOctokit).not.toHaveBeenCalled();
    });

    it('anything but a 302 with a Location, or a failed request, is none with a reason that carries nothing of the request', async () => {
        for (const [answer, reason] of [
            [() => Promise.resolve(redirect(null, 404)), 'status_404'],
            [() => Promise.resolve(new Response('bytes', { status: 200 })), 'status_200'],
            [() => Promise.resolve(redirect(null)), 'status_302'],
            [() => Promise.reject(new TypeError('fetch failed')), 'request_failed:TypeError'],
        ] as const) {
            fetchMock.mockImplementationOnce(answer);
            const t = makeService(pat());
            await expect(t.service.repositoryArchiveLink({ organizationAndTeamData: org, repository, sha })).resolves.toEqual({ kind: 'none', reason });
        }
    });

    it('refuses a ref that is not a full SHA or an id that is not numeric, before any call', async () => {
        const t = makeService(pat());
        for (const [id, ref] of [['123', 'main'], ['acme/widgets', sha]]) {
            await expect(t.service.repositoryArchiveLink({ organizationAndTeamData: org, repository: { id, name: 'w' }, sha: ref })).resolves.toEqual({ kind: 'none', reason: 'invalid_repository_or_commit' });
        }
        expect(fetchMock).not.toHaveBeenCalled();
    });
});
