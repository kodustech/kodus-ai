// A self-managed host is dialed through the integration guard; the spec sees what goes through it.
const mockGuardedFetch = jest.fn();
const mockGuardLabels: string[] = [];
jest.mock('@libs/llm/gateway-address-guard', () => ({
    ...jest.requireActual('@libs/llm/gateway-address-guard'),
    integrationGuardedFetch: (_inner: unknown, label: string) => {
        mockGuardLabels.push(label);
        return mockGuardedFetch;
    },
}));

import { encrypt } from '@libs/common/utils/crypto';
import { AuthMode } from '@libs/platform/domain/platformIntegrations/enums/codeManagement/authMode.enum';

import { RepositoryDownloadTokenError } from './github/repository-download-token';
import { GitlabService } from './gitlab.service';

const org = { organizationId: 'org-1', teamId: 'team-1' };
const SHA = 'c'.repeat(40);
const PAT = 'glpat-fake-token';
const OAUTH = 'oauth-fake-token';

const make = (authDetail: Record<string, unknown>, api: any = {}) => {
    const service = Object.create(GitlabService.prototype) as GitlabService;
    const values = {
        logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn() },
        getAuthDetails: jest.fn().mockResolvedValue(authDetail),
        instanceGitlabApi: jest.fn().mockReturnValue(api),
    };
    for (const [key, value] of Object.entries(values)) {
        Object.defineProperty(service, key, { value, writable: true });
    }
    return service;
};

const body = () => {
    const cancel = jest.fn().mockResolvedValue(undefined);
    return { stream: { cancel } as unknown as ReadableStream<Uint8Array>, cancel };
};
const answer = (status: number, stream: ReadableStream<Uint8Array> | null, length?: string) =>
    ({
        status,
        body: stream,
        headers: new Headers(length ? { 'content-length': length } : {}),
    }) as unknown as Response;

const archive = (service: GitlabService, id = '4711', sha = SHA) =>
    service.streamRepositoryArchive({
        organizationAndTeamData: org,
        repository: { id, name: 'acme/api' },
        sha,
    });

describe('GitlabService.streamRepositoryArchive', () => {
    let globalFetch: jest.SpyInstance;
    beforeEach(() => {
        mockGuardedFetch.mockReset();
        mockGuardLabels.length = 0;
        globalFetch = jest.spyOn(global, 'fetch');
    });
    afterEach(() => globalFetch.mockRestore());

    it('asks gitlab.com for the tar.gz of the commit with the PAT in PRIVATE-TOKEN only', async () => {
        const { stream } = body();
        globalFetch.mockResolvedValue(answer(200, stream, '1234'));
        const out = await archive(make({ authMode: AuthMode.TOKEN, accessToken: encrypt(PAT) }));

        const [url, init] = globalFetch.mock.calls[0];
        expect(url).toBe(`https://gitlab.com/api/v4/projects/4711/repository/archive.tar.gz?sha=${SHA}`);
        expect(String(url)).not.toContain(PAT);
        expect(init.headers).toEqual({ 'PRIVATE-TOKEN': PAT });
        expect(init.redirect).toBe('manual');
        expect(out).toEqual({ status: 200, body: stream, contentLength: 1234, format: 'tar.gz', apiHost: 'gitlab.com' });
        expect(mockGuardedFetch).not.toHaveBeenCalled();
    });

    it('asks for the 64-character commit of a SHA-256 project', async () => {
        const sha = 'd'.repeat(64);
        globalFetch.mockResolvedValue(answer(200, body().stream, '1234'));
        const out = await archive(make({ authMode: AuthMode.TOKEN, accessToken: encrypt(PAT) }), '4711', sha);
        expect(out.status).toBe(200);
        expect(globalFetch.mock.calls[0][0]).toBe(`https://gitlab.com/api/v4/projects/4711/repository/archive.tar.gz?sha=${sha}`);
    });

    it('sends an OAuth token as a Bearer header', async () => {
        globalFetch.mockResolvedValue(answer(200, body().stream));
        await archive(make({ authMode: AuthMode.OAUTH, accessToken: OAUTH }));
        expect(globalFetch.mock.calls[0][1].headers).toEqual({ Authorization: `Bearer ${OAUTH}` });
    });

    it('dials a self-managed host through the guarded fetch', async () => {
        const { stream } = body();
        mockGuardedFetch.mockResolvedValue(answer(200, stream));
        const out = await archive(
            make({ authMode: AuthMode.TOKEN, accessToken: encrypt(PAT), host: 'https://Git.Example.test/' }),
        );
        expect(globalFetch).not.toHaveBeenCalled();
        expect(mockGuardLabels).toEqual(['Git server']);
        expect(mockGuardedFetch.mock.calls[0][0]).toBe(
            `https://Git.Example.test/api/v4/projects/4711/repository/archive.tar.gz?sha=${SHA}`,
        );
        expect(out).toMatchObject({ status: 200, apiHost: 'git.example.test' });
    });

    it('passes a 404 through with the body cancelled', async () => {
        const { stream, cancel } = body();
        globalFetch.mockResolvedValue(answer(404, stream));
        await expect(archive(make({ authMode: AuthMode.OAUTH, accessToken: OAUTH }))).resolves.toEqual({ status: 404 });
        expect(cancel).toHaveBeenCalled();
    });

    it('does not follow a redirect: the 3xx comes back without a body', async () => {
        const { stream, cancel } = body();
        globalFetch.mockResolvedValue(answer(302, stream));
        await expect(archive(make({ authMode: AuthMode.OAUTH, accessToken: OAUTH }))).resolves.toEqual({ status: 302 });
        expect(cancel).toHaveBeenCalled();
    });

    it('refuses a connection without a credential as unsupported_auth', async () => {
        await expect(archive(make({ authMode: AuthMode.OAUTH }))).rejects.toMatchObject({
            name: 'RepositoryDownloadTokenError',
            reason: 'unsupported_auth',
        });
        expect(globalFetch).not.toHaveBeenCalled();
    });

    it.each([
        ['acme%2Fapi', SHA],
        ['4711', 'main'],
        ['4711', SHA.slice(0, 12)],
    ])('refuses project %s at %s before any request', async (id, sha) => {
        await expect(
            archive(make({ authMode: AuthMode.OAUTH, accessToken: OAUTH }), id, sha),
        ).rejects.toBeInstanceOf(RepositoryDownloadTokenError);
        expect(globalFetch).not.toHaveBeenCalled();
    });
});

describe('GitlabService.repositorySourceApiHost', () => {
    it('reads the host from the stored connection', async () => {
        await expect(
            make({ authMode: AuthMode.OAUTH, accessToken: OAUTH }).repositorySourceApiHost(org),
        ).resolves.toBe('gitlab.com');
        await expect(
            make({ authMode: AuthMode.TOKEN, accessToken: encrypt(PAT), host: 'git.example.test:8443' }).repositorySourceApiHost(org),
        ).resolves.toBe('git.example.test:8443');
    });

    it('throws unsupported_auth without a credential', async () => {
        await expect(make({ authMode: AuthMode.TOKEN }).repositorySourceApiHost(org)).rejects.toMatchObject({
            reason: 'unsupported_auth',
        });
    });
});

const notFound = () => Object.assign(new Error('Not Found'), { cause: { response: { status: 404 } } });
const repository = { id: '4711', name: 'acme/api' };

describe('GitlabService.getDefaultBranchHead', () => {
    it('resolves an explicitly selected configuration branch directly', async () => {
        const api = { Branches: { show: jest.fn().mockResolvedValue({ commit: { id: SHA } }) } };
        const service = make({ authMode: AuthMode.OAUTH, accessToken: OAUTH }, api);
        const branch = 'release/shop';
        await expect(service.getDefaultBranchHead({ organizationAndTeamData: org, repository, branch })).resolves.toEqual({ branch, sha: SHA });
        expect(api.Branches.show).toHaveBeenCalledWith('4711', branch);
    });

    it('answers the default branch and the commit at its head', async () => {
        const api = {
            Projects: { show: jest.fn().mockResolvedValue({ default_branch: 'trunk' }) },
            Branches: { show: jest.fn().mockResolvedValue({ commit: { id: SHA } }) },
        };
        const service = make({ authMode: AuthMode.OAUTH, accessToken: OAUTH }, api);
        await expect(service.getDefaultBranchHead({ organizationAndTeamData: org, repository })).resolves.toEqual({
            branch: 'trunk',
            sha: SHA,
        });
        expect(api.Branches.show).toHaveBeenCalledWith('4711', 'trunk');
    });

    it('is null for an empty project or a 404, and throws anything else', async () => {
        const empty = make({}, { Projects: { show: jest.fn().mockResolvedValue({ default_branch: null }) } });
        await expect(empty.getDefaultBranchHead({ organizationAndTeamData: org, repository })).resolves.toBeNull();
        const gone = make({}, { Projects: { show: jest.fn().mockRejectedValue(notFound()) } });
        await expect(gone.getDefaultBranchHead({ organizationAndTeamData: org, repository })).resolves.toBeNull();
        const down = make({}, { Projects: { show: jest.fn().mockRejectedValue(new Error('boom')) } });
        await expect(down.getDefaultBranchHead({ organizationAndTeamData: org, repository })).rejects.toThrow('boom');
    });
});

describe('GitlabService.getFileContentAtRef', () => {
    const read = (show: jest.Mock, maxBytes = 100) =>
        make({}, { RepositoryFiles: { show } }).getFileContentAtRef({
            organizationAndTeamData: org,
            repository,
            path: 'src/app.ts',
            ref: SHA,
            maxBytes,
        });

    it('reads the file at the exact commit', async () => {
        const show = jest.fn().mockResolvedValue({
            size: 5,
            encoding: 'base64',
            content: Buffer.from('hello').toString('base64'),
        });
        await expect(read(show)).resolves.toBe('hello');
        expect(show).toHaveBeenCalledWith('4711', 'src/app.ts', SHA);
    });

    it('is null when the file is not there', async () => {
        await expect(read(jest.fn().mockRejectedValue(notFound()))).resolves.toBeNull();
    });

    it('throws for a file larger than maxBytes instead of truncating it', async () => {
        const show = jest.fn().mockResolvedValue({
            size: 500,
            encoding: 'base64',
            content: Buffer.from('x'.repeat(500)).toString('base64'),
        });
        await expect(read(show)).rejects.toThrow(/more than 100/);
    });
});
