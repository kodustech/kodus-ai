const guardedFetch = jest.fn();
jest.mock('@libs/llm/gateway-address-guard', () => ({
    ...jest.requireActual('@libs/llm/gateway-address-guard'),
    integrationGuardedFetch: jest.fn(() => guardedFetch),
}));
jest.mock('@libs/common/utils/crypto', () => ({
    decrypt: (value: string) => `plain-${value}`,
    encrypt: (value: string) => value,
}));

import { integrationGuardedFetch } from '@libs/llm/gateway-address-guard';
import { BitbucketDataCenterService } from './bitbucket-data-center.service';
import { RepositoryDownloadTokenError } from '../github/repository-download-token';

const org = { organizationId: 'org-1', teamId: 'team-1' };
const SHA = 'b'.repeat(40);

const make = (overrides: Record<string, unknown> = {}, detail: Record<string, unknown> = { host: 'https://Git.Example.test/', appPassword: 'pat', authMode: 'token' }) => {
    const service = Object.create(BitbucketDataCenterService.prototype) as any;
    const values = {
        logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn() },
        getAuthDetails: jest.fn().mockResolvedValue(detail),
        getRepoConfig: jest.fn().mockResolvedValue({ id: '7', name: 'app', workspaceId: 'PRJ' }),
        ...overrides,
    };
    for (const [key, value] of Object.entries(values)) Object.defineProperty(service, key, { value, writable: true });
    return service as BitbucketDataCenterService;
};

describe('BitbucketDataCenterService Kody Runtime source', () => {
    beforeEach(() => guardedFetch.mockReset());
    const request = { organizationAndTeamData: org, repository: { id: '7', name: 'app' }, sha: SHA };

    it('downloads the archive through the guarded fetch, credential in the header only', async () => {
        guardedFetch.mockResolvedValue(new Response(new ReadableStream(), { status: 200 }));
        const answer = await make().streamRepositoryArchive(request);

        expect(answer).toMatchObject({ status: 200, format: 'tar.gz', apiHost: 'git.example.test' });
        expect(integrationGuardedFetch).toHaveBeenCalledWith(undefined, 'Git server');
        const [url, init] = guardedFetch.mock.calls[0];
        expect(url).toBe(`https://git.example.test/rest/api/latest/projects/PRJ/repos/app/archive?at=${SHA}&format=tar.gz`);
        expect(url).not.toContain('pat');
        expect(init.headers).toEqual({ Authorization: 'Bearer plain-pat' });
    });

    it('downloads a 64-character commit', async () => {
        const sha = 'd'.repeat(64);
        guardedFetch.mockResolvedValue(new Response(new ReadableStream(), { status: 200 }));
        expect(await make().streamRepositoryArchive({ ...request, sha })).toMatchObject({ status: 200 });
        expect(guardedFetch.mock.calls[0][0]).toContain(`archive?at=${sha}&`);
    });

    it('passes a non-200 through with the body cancelled', async () => {
        const cancel = jest.fn().mockResolvedValue(undefined);
        const res = new Response('x', { status: 404 });
        Object.defineProperty(res, 'body', { value: { cancel } });
        guardedFetch.mockResolvedValue(res);
        expect(await make().streamRepositoryArchive(request)).toEqual({ status: 404 });
        expect(cancel).toHaveBeenCalled();
    });

    it('throws unsupported_auth without a host or token', async () => {
        await expect(make({}, { authMode: 'token' }).streamRepositoryArchive(request)).rejects.toMatchObject({ reason: 'unsupported_auth' });
        await expect(make({}, { host: 'https://git.example.test' }).repositorySourceApiHost(org)).rejects.toBeInstanceOf(RepositoryDownloadTokenError);
        expect(await make().repositorySourceApiHost(org)).toBe('git.example.test');
    });

    it('reads the default branch head in one call', async () => {
        const get = jest.fn().mockResolvedValue({ status: 200, data: { displayId: 'main', latestCommit: SHA } });
        const service = make({ getAxiosInstance: () => ({ get }) });
        expect(await service.getDefaultBranchHead({ organizationAndTeamData: org, repository: { id: '7', name: 'app' } })).toEqual({ branch: 'main', sha: SHA });
        expect(get).toHaveBeenCalledWith('/projects/PRJ/repos/app/branches/default');
    });

    it('reads a file at the commit, null on 404', async () => {
        const get = jest.fn().mockResolvedValueOnce({ data: Buffer.from('hi') }).mockRejectedValueOnce({ response: { status: 404 } });
        const service = make({ getAxiosInstance: () => ({ get }) });
        const params = { organizationAndTeamData: org, repository: { id: '7', name: 'app' }, path: 'src/x.ts', ref: SHA, maxBytes: 10 };
        expect(await service.getFileContentAtRef(params)).toBe('hi');
        expect(get).toHaveBeenCalledWith('/projects/PRJ/repos/app/raw/src/x.ts', expect.objectContaining({ params: { at: SHA }, maxContentLength: 10 }));
        expect(await service.getFileContentAtRef(params)).toBeNull();
    });
});
