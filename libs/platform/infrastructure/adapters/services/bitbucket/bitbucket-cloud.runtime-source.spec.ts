jest.mock('@libs/common/utils/crypto', () => ({
    decrypt: (value: string) => `plain-${value}`,
    encrypt: (value: string) => value,
}));

import { BitbucketCloudService } from './bitbucket-cloud.service';
import { RepositoryDownloadTokenError } from '../github/repository-download-token';

const org = { organizationId: 'org-1', teamId: 'team-1' };
const SHA = 'a'.repeat(40);
const WS = '11111111-1111-1111-1111-111111111111';
const REPO = '22222222-2222-2222-2222-222222222222';
const AUTH = `Basic ${Buffer.from('dev@example.test:plain-secret').toString('base64')}`;

const json = (status: number, body: unknown) =>
    new Response(status === 204 ? null : JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** The service without its constructor: only what a test hands it. */
const make = (api: jest.Mock, detail: Record<string, unknown> = { email: 'dev@example.test', appPassword: 'secret', authMode: 'token' }) => {
    const service = Object.create(BitbucketCloudService.prototype) as any;
    const values: Record<string, unknown> = {
        logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn() },
        getAuthDetails: jest.fn().mockResolvedValue(detail),
        getWorkspaceFromRepository: jest.fn().mockResolvedValue(WS),
        safeFetch: api,
        fullHashes: new Map(),
    };
    for (const [key, value] of Object.entries(values)) Object.defineProperty(service, key, { value, writable: true });
    return service as BitbucketCloudService;
};

const repoPath = `/repositories/${encodeURIComponent(`{${WS}}`)}/${encodeURIComponent(`{${REPO}}`)}`;

describe('BitbucketCloudService Kody Runtime source', () => {
    const fetchMock = jest.fn();
    beforeEach(() => {
        fetchMock.mockReset();
        global.fetch = fetchMock as any;
    });

    const request = { organizationAndTeamData: org, repository: { id: REPO, name: 'app' }, sha: SHA };
    const infoApi = () => jest.fn().mockResolvedValue(json(200, { full_name: 'acme-ws/app' }));

    it('downloads the commit tarball with the credential in the header, never the URL', async () => {
        const body = new ReadableStream();
        fetchMock.mockResolvedValue(new Response(body, { status: 200, headers: { 'content-length': '10' } }));
        const answer = await make(infoApi()).streamRepositoryArchive(request);

        expect(answer).toMatchObject({ status: 200, format: 'tar.gz', apiHost: 'api.bitbucket.org', contentLength: 10 });
        const [url, init] = fetchMock.mock.calls[0];
        expect(String(url)).toBe(`https://bitbucket.org/acme-ws/app/get/${SHA}.tar.gz`);
        expect(String(url)).not.toContain('secret');
        expect(init.headers).toEqual({ Authorization: AUTH });
        expect(init.redirect).toBe('manual');
    });

    it('follows a redirect to Bitbucket storage without the credential', async () => {
        fetchMock
            .mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: 'https://bbuseruploads.s3.amazonaws.com/x?sig=1' } }))
            .mockResolvedValueOnce(new Response(new ReadableStream(), { status: 200 }));
        const answer = await make(infoApi()).streamRepositoryArchive(request);

        expect(answer.status).toBe(200);
        expect(String(fetchMock.mock.calls[1][0])).toBe('https://bbuseruploads.s3.amazonaws.com/x?sig=1');
        expect(fetchMock.mock.calls[1][1].headers).toEqual({});
    });

    it('refuses a redirect to a host that is not Bitbucket', async () => {
        fetchMock.mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: 'https://evil.example.test/x' } }));
        expect(await make(infoApi()).streamRepositoryArchive(request)).toEqual({ status: 502 });
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('passes a 404 through with the body cancelled', async () => {
        const cancel = jest.fn().mockResolvedValue(undefined);
        const res = new Response('nope', { status: 404 });
        Object.defineProperty(res, 'body', { value: { cancel } });
        fetchMock.mockResolvedValue(res);
        expect(await make(infoApi()).streamRepositoryArchive(request)).toEqual({ status: 404 });
        expect(cancel).toHaveBeenCalled();
    });

    it('throws unsupported_auth without a stored credential', async () => {
        const service = make(infoApi(), { authMode: 'token' });
        await expect(service.streamRepositoryArchive(request)).rejects.toMatchObject({ reason: 'unsupported_auth' });
        await expect(service.repositorySourceApiHost(org)).rejects.toBeInstanceOf(RepositoryDownloadTokenError);
    });

    it('downloads a 64-character commit', async () => {
        const sha = 'd'.repeat(64);
        fetchMock.mockResolvedValue(new Response(new ReadableStream(), { status: 200 }));
        expect(await make(infoApi()).streamRepositoryArchive({ ...request, sha })).toMatchObject({ status: 200 });
        expect(String(fetchMock.mock.calls[0][0])).toBe(`https://bitbucket.org/acme-ws/app/get/${sha}.tar.gz`);
    });

    it('refuses anything but a full commit SHA', async () => {
        await expect(make(infoApi()).streamRepositoryArchive({ ...request, sha: 'main' })).rejects.toBeInstanceOf(RepositoryDownloadTokenError);
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it('reads the main branch and its head hash', async () => {
        const api = jest
            .fn()
            .mockResolvedValueOnce(json(200, { mainbranch: { name: 'main' } }))
            .mockResolvedValueOnce(json(200, { target: { hash: SHA } }));
        expect(await make(api).getDefaultBranchHead({ organizationAndTeamData: org, repository: { id: REPO, name: 'app' } })).toEqual({ branch: 'main', sha: SHA });
        expect(api.mock.calls[1][0]).toBe(`https://api.bitbucket.org/2.0${repoPath}/refs/branches/main?fields=target.hash`);
        expect(api.mock.calls[1][1].headers.Authorization).toBe(AUTH);
    });

    it('answers null for a repository that is not there', async () => {
        const api = jest.fn().mockResolvedValue(json(404, {}));
        expect(await make(api).getDefaultBranchHead({ organizationAndTeamData: org, repository: { id: REPO, name: 'app' } })).toBeNull();
    });

    it('reads a file at the commit, null for a directory or a missing path, error past the bound', async () => {
        const params = { organizationAndTeamData: org, repository: { id: REPO, name: 'app' }, path: 'src/a b.ts', ref: SHA, maxBytes: 100 };
        const file = jest
            .fn()
            .mockResolvedValueOnce(json(200, { type: 'commit_file', size: 5 }))
            .mockResolvedValueOnce(new Response('hello', { status: 200 }));
        expect(await make(file).getFileContentAtRef(params)).toBe('hello');
        expect(file.mock.calls[1][0]).toBe(`https://api.bitbucket.org/2.0${repoPath}/src/${SHA}/src/a%20b.ts`);

        expect(await make(jest.fn().mockResolvedValue(json(200, { type: 'commit_directory' }))).getFileContentAtRef(params)).toBeNull();
        expect(await make(jest.fn().mockResolvedValue(json(404, {}))).getFileContentAtRef(params)).toBeNull();
        await expect(make(jest.fn().mockResolvedValue(json(200, { type: 'commit_file', size: 101 }))).getFileContentAtRef(params)).rejects.toThrow('more than 100');
    });

    it('resolves an abbreviated hash to the full one once', async () => {
        const api = jest.fn().mockResolvedValue(json(200, { hash: SHA }));
        const service = make(api);
        const input = { organizationAndTeamData: org, repositoryId: REPO, hash: SHA.slice(0, 12) };
        expect(await service.resolveFullCommitHash(input)).toBe(SHA);
        expect(await service.resolveFullCommitHash(input)).toBe(SHA);
        expect(api).toHaveBeenCalledTimes(1);
    });

    it('reads write permission from the workspace, unknown when it is not answered', async () => {
        const params = { organizationAndTeamData: org, repository: { id: REPO }, userId: '33333333-3333-3333-3333-333333333333' };
        expect(await make(jest.fn().mockResolvedValue(json(200, { values: [{ permission: 'write' }] }))).userCanWrite(params)).toBe(true);
        expect(await make(jest.fn().mockResolvedValue(json(200, { values: [{ permission: 'read' }] }))).userCanWrite(params)).toBe(false);
        expect(await make(jest.fn().mockResolvedValue(json(403, {}))).userCanWrite(params)).toBeUndefined();
        // A 200 without the permissions list is no evidence: never read as a denial.
        expect(await make(jest.fn().mockResolvedValue(json(200, {}))).userCanWrite(params)).toBeUndefined();
        expect(await make(jest.fn().mockResolvedValue(json(200, { values: null }))).userCanWrite(params)).toBeUndefined();
        expect(await make(jest.fn().mockResolvedValue(json(200, { values: [] }))).userCanWrite(params)).toBe(false);
    });
});
