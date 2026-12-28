jest.mock('@libs/common/utils/crypto', () => ({
    decrypt: (value: string) => `plain-${value}`,
    encrypt: (value: string) => value,
}));

const guardedSend = jest.fn();
const guardedLabels: string[] = [];
jest.mock('@libs/llm/gateway-address-guard', () => ({
    integrationGuardedFetch: (_inner: unknown, label: string) => {
        guardedLabels.push(label);
        return guardedSend;
    },
}));

import { AuthMode } from '@libs/platform/domain/platformIntegrations/enums/codeManagement/authMode.enum';
import { RepositoryDownloadTokenError } from '../github/repository-download-token';
import { AzureReposService } from './azureRepos.service';

const SHA = 'a'.repeat(40);
const ORG = { organizationId: 'org-1', teamId: 'team-1' };
const REPO = { id: '11111111-2222-3333-4444-555555555555', name: 'api' };
const BASIC = `Basic ${Buffer.from(':plain-enc-pat').toString('base64')}`;

function makeService(auth: Record<string, unknown> | undefined, projectId: string | null = 'project-1') {
    const service = new AzureReposService({} as any, {} as any, {} as any, {} as any, {} as any, undefined);
    jest.spyOn(service as any, 'getAuthDetails').mockResolvedValue(auth);
    jest.spyOn(service as any, 'runtimeProjectIdOf').mockResolvedValue(projectId);
    return service;
}

const services = (extra: Record<string, unknown> = {}) => ({ orgName: 'acme', token: 'enc-pat', authMode: AuthMode.TOKEN, ...extra });

function streamOf(text: string) {
    return new ReadableStream<Uint8Array>({
        start(c) {
            c.enqueue(new TextEncoder().encode(text));
            c.close();
        },
    });
}

describe('AzureReposService Kody Runtime source', () => {
    let fetchMock: jest.Mock;
    const realFetch = global.fetch;

    beforeEach(() => {
        fetchMock = jest.fn();
        global.fetch = fetchMock as any;
        guardedSend.mockReset();
        guardedLabels.length = 0;
    });
    afterAll(() => {
        global.fetch = realFetch;
    });

    describe('streamRepositoryArchive', () => {
        it('downloads the Items API zip of the commit with the PAT in the header only', async () => {
            fetchMock.mockResolvedValue(new Response(streamOf('PK'), { status: 200, headers: { 'content-length': '2' } }));
            const answer = await makeService(services()).streamRepositoryArchive({ organizationAndTeamData: ORG, repository: REPO, sha: SHA });

            expect(answer).toMatchObject({ status: 200, format: 'zip', apiHost: 'dev.azure.com', contentLength: 2 });
            const [url, init] = fetchMock.mock.calls[0];
            const parsed = new URL(url);
            expect(`${parsed.origin}${parsed.pathname}`).toBe(`https://dev.azure.com/acme/project-1/_apis/git/repositories/${REPO.id}/items`);
            expect(Object.fromEntries(parsed.searchParams)).toEqual({
                'scopePath': '/',
                'recursionLevel': 'full',
                'versionDescriptor.version': SHA,
                'versionDescriptor.versionType': 'commit',
                '$format': 'zip',
                'download': 'true',
                'api-version': '7.1',
            });
            expect(url).not.toContain('enc-pat');
            expect(init.headers).toMatchObject({ Authorization: BASIC, Accept: 'application/zip', 'X-TFS-FedAuthRedirect': 'Suppress' });
            expect(init.redirect).toBe('manual');
            expect(guardedSend).not.toHaveBeenCalled();
        });

        it('passes a 404 through', async () => {
            fetchMock.mockResolvedValue(new Response('missing', { status: 404 }));
            const answer = await makeService(services()).streamRepositoryArchive({ organizationAndTeamData: ORG, repository: REPO, sha: SHA });
            expect(answer).toEqual({ status: 404 });
        });

        it('cancels the body of any other status and returns only the status', async () => {
            const cancel = jest.fn().mockResolvedValue(undefined);
            fetchMock.mockResolvedValue({ status: 500, body: { cancel }, headers: new Headers() });
            const answer = await makeService(services()).streamRepositoryArchive({ organizationAndTeamData: ORG, repository: REPO, sha: SHA });
            expect(answer).toEqual({ status: 500 });
            expect(cancel).toHaveBeenCalled();
        });

        it('answers 404 without calling Azure when the repository is not in the team listing', async () => {
            const answer = await makeService(services(), null).streamRepositoryArchive({ organizationAndTeamData: ORG, repository: REPO, sha: SHA });
            expect(answer).toEqual({ status: 404 });
            expect(fetchMock).not.toHaveBeenCalled();
        });

        it.each([
            ['no connection', undefined],
            ['OAuth', services({ authMode: AuthMode.OAUTH })],
            ['no token', services({ token: '' })],
        ])('throws unsupported_auth with %s', async (_name, auth) => {
            await expect(
                makeService(auth as any).streamRepositoryArchive({ organizationAndTeamData: ORG, repository: REPO, sha: SHA }),
            ).rejects.toMatchObject({ name: 'RepositoryDownloadTokenError', reason: 'unsupported_auth' });
            expect(fetchMock).not.toHaveBeenCalled();
        });

        it('downloads a 64-character commit', async () => {
            const sha = 'd'.repeat(64);
            fetchMock.mockResolvedValue(new Response(streamOf('PK'), { status: 200 }));
            const answer = await makeService(services()).streamRepositoryArchive({ organizationAndTeamData: ORG, repository: REPO, sha });
            expect(answer.status).toBe(200);
            expect(new URL(fetchMock.mock.calls[0][0]).searchParams.get('versionDescriptor.version')).toBe(sha);
        });

        it('refuses anything but a full commit SHA', async () => {
            await expect(
                makeService(services()).streamRepositoryArchive({ organizationAndTeamData: ORG, repository: REPO, sha: 'main' }),
            ).rejects.toBeInstanceOf(RepositoryDownloadTokenError);
        });

        it('dials an Azure DevOps Server through the guarded fetch, never dev.azure.com', async () => {
            guardedSend.mockResolvedValue(new Response(streamOf('PK'), { status: 200 }));
            const answer = await makeService(services({ orgUrl: 'https://Git.Example.test/tfs/DefaultCollection/' })).streamRepositoryArchive({
                organizationAndTeamData: ORG,
                repository: REPO,
                sha: SHA,
            });
            expect(answer).toMatchObject({ status: 200, format: 'zip', apiHost: 'git.example.test' });
            expect(guardedLabels).toEqual(['Git server']);
            expect(fetchMock).not.toHaveBeenCalled();
            expect(guardedSend.mock.calls[0][0]).toMatch(/^https:\/\/git\.example\.test\/tfs\/DefaultCollection\/project-1\/_apis\/git\/repositories\//);
        });
    });

    describe('repositorySourceApiHost', () => {
        it('is dev.azure.com for Services, a legacy visualstudio.com URL included', async () => {
            await expect(makeService(services()).repositorySourceApiHost(ORG)).resolves.toBe('dev.azure.com');
            await expect(makeService(services({ orgUrl: 'https://acme.visualstudio.com' })).repositorySourceApiHost(ORG)).resolves.toBe('dev.azure.com');
        });
        it('is the server host for Azure DevOps Server, without calling it', async () => {
            await expect(makeService(services({ orgUrl: 'https://git.example.test/tfs/c' })).repositorySourceApiHost(ORG)).resolves.toBe('git.example.test');
            expect(fetchMock).not.toHaveBeenCalled();
        });
        it('throws unsupported_auth without a PAT', async () => {
            await expect(makeService(services({ authMode: AuthMode.OAUTH })).repositorySourceApiHost(ORG)).rejects.toMatchObject({ reason: 'unsupported_auth' });
        });
    });

    describe('getDefaultBranchHead', () => {
        it('reads the default branch and the exact ref objectId', async () => {
            fetchMock
                .mockResolvedValueOnce(Response.json({ defaultBranch: 'refs/heads/main' }))
                .mockResolvedValueOnce(
                    Response.json({ value: [{ name: 'refs/heads/main-old', objectId: 'b'.repeat(40) }, { name: 'refs/heads/main', objectId: 'C'.repeat(40) }] }),
                );
            await expect(makeService(services()).getDefaultBranchHead({ organizationAndTeamData: ORG, repository: REPO })).resolves.toEqual({
                branch: 'main',
                sha: 'c'.repeat(40),
            });
            const refsUrl = new URL(fetchMock.mock.calls[1][0]);
            expect(refsUrl.pathname).toBe(`/acme/project-1/_apis/git/repositories/${REPO.id}/refs`);
            expect(refsUrl.searchParams.get('filter')).toBe('heads/main');
        });
        it('is null for an empty repository or a missing repository', async () => {
            fetchMock.mockResolvedValueOnce(Response.json({ id: REPO.id }));
            await expect(makeService(services()).getDefaultBranchHead({ organizationAndTeamData: ORG, repository: REPO })).resolves.toBeNull();
            fetchMock.mockResolvedValueOnce(new Response('', { status: 404 }));
            await expect(makeService(services()).getDefaultBranchHead({ organizationAndTeamData: ORG, repository: REPO })).resolves.toBeNull();
        });
        it('throws on another status', async () => {
            fetchMock.mockResolvedValueOnce(new Response('', { status: 401 }));
            await expect(makeService(services()).getDefaultBranchHead({ organizationAndTeamData: ORG, repository: REPO })).rejects.toThrow('401');
        });
    });

    describe('getFileContentAtRef', () => {
        const read = (service: AzureReposService, maxBytes = 100, ref = SHA) =>
            service.getFileContentAtRef({ organizationAndTeamData: ORG, repository: REPO, path: 'kody/flows.yml', ref, maxBytes });

        it('reads the file at the commit', async () => {
            fetchMock.mockResolvedValueOnce(Response.json({ gitObjectType: 'blob', content: 'hello' }));
            await expect(read(makeService(services()))).resolves.toBe('hello');
            const url = new URL(fetchMock.mock.calls[0][0]);
            expect(url.searchParams.get('path')).toBe('/kody/flows.yml');
            expect(url.searchParams.get('versionDescriptor.version')).toBe(SHA);
            expect(url.searchParams.get('versionDescriptor.versionType')).toBe('commit');
            expect(url.searchParams.get('includeContent')).toBe('true');
        });
        it('is null when the file or the path is not a file', async () => {
            fetchMock.mockResolvedValueOnce(new Response('', { status: 404 }));
            await expect(read(makeService(services()))).resolves.toBeNull();
            fetchMock.mockResolvedValueOnce(Response.json({ isFolder: true, gitObjectType: 'tree' }));
            await expect(read(makeService(services()))).resolves.toBeNull();
        });
        it('throws past maxBytes instead of truncating', async () => {
            fetchMock.mockResolvedValueOnce(Response.json({ gitObjectType: 'blob', content: 'x'.repeat(11) }));
            await expect(read(makeService(services()), 10)).rejects.toThrow('larger than 10 bytes');
        });
        it('refuses a branch name', async () => {
            await expect(read(makeService(services()), 10, 'main')).rejects.toThrow('full commit SHA');
            expect(fetchMock).not.toHaveBeenCalled();
        });
    });

    it('userCanWrite does not answer (the trigger fails closed)', async () => {
        await expect(makeService(services()).userCanWrite({ organizationAndTeamData: ORG, repository: REPO, login: 'someone' })).resolves.toBeUndefined();
    });

    describe('the repository project lookup', () => {
        const withListing = (lookup: jest.Mock) => {
            const service = new AzureReposService({} as any, {} as any, {} as any, {} as any, {} as any, undefined);
            jest.spyOn(service as any, 'getAuthDetails').mockResolvedValue(services());
            jest.spyOn(service as any, 'findOneByOrganizationAndTeamDataAndConfigKey').mockImplementation(lookup);
            return service;
        };

        it('a failed lookup is thrown, never answered as a repository that is not there', async () => {
            const service = withListing(jest.fn().mockRejectedValue(new Error('database unavailable')));
            await expect(service.streamRepositoryArchive({ organizationAndTeamData: ORG, repository: REPO, sha: SHA })).rejects.toThrow('database unavailable');
            await expect(service.getDefaultBranchHead({ organizationAndTeamData: ORG, repository: REPO })).rejects.toThrow('database unavailable');
            expect(fetchMock).not.toHaveBeenCalled();
            expect(guardedSend).not.toHaveBeenCalled();
        });

        it('a repository the listing does not hold is not there (404), without a request', async () => {
            const service = withListing(jest.fn().mockResolvedValue([{ id: 'another', project: { id: 'p' } }]));
            expect(await service.streamRepositoryArchive({ organizationAndTeamData: ORG, repository: REPO, sha: SHA })).toEqual({ status: 404 });
            expect(fetchMock).not.toHaveBeenCalled();
            expect(guardedSend).not.toHaveBeenCalled();
        });
    });
});
