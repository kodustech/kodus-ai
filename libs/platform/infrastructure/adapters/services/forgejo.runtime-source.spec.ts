const repoGet = jest.fn();
const repoGetBranch = jest.fn();
const repoGetContents = jest.fn();
const guardedFetch = jest.fn();
const guardLabels: string[] = [];

jest.mock('@llamaduck/forgejo-ts', () => ({
    ...jest.requireActual('@llamaduck/forgejo-ts'),
    repoGet: (...args: unknown[]) => repoGet(...args),
    repoGetBranch: (...args: unknown[]) => repoGetBranch(...args),
    repoGetContents: (...args: unknown[]) => repoGetContents(...args),
}));

jest.mock('@libs/llm/gateway-address-guard', () => ({
    ...jest.requireActual('@libs/llm/gateway-address-guard'),
    integrationGuardedFetch: (_inner: unknown, label: string) => {
        guardLabels.push(label);
        return (...args: unknown[]) => guardedFetch(...args);
    },
}));

jest.mock('@libs/common/utils/crypto', () => ({
    ...jest.requireActual('@libs/common/utils/crypto'),
    decrypt: (value: string) => `plain-${value}`,
}));

import { ForgejoService } from './forgejo.service';
import { RepositoryDownloadTokenError } from './github/repository-download-token';

const SHA = 'a'.repeat(40);
const orgTeam = { organizationId: 'org-1', teamId: 'team-1' };

function makeService(
    auth: unknown = {
        host: 'https://Git.Example.test',
        accessToken: 'sealed',
    },
    configured: unknown[] = [],
) {
    const service = Object.create(ForgejoService.prototype) as ForgejoService;
    Object.defineProperty(service, 'logger', {
        value: { warn: jest.fn(), error: jest.fn(), log: jest.fn() },
    });
    jest.spyOn(service, 'getAuthDetails').mockResolvedValue(auth as never);
    jest.spyOn(service, 'createForgejoClient').mockReturnValue({} as never);
    jest.spyOn(
        service as unknown as {
            findOneByOrganizationAndTeamDataAndConfigKey: () => Promise<unknown>;
        },
        'findOneByOrganizationAndTeamDataAndConfigKey',
    ).mockResolvedValue(configured);
    return service;
}

function answer(
    status: number,
    opts: { location?: string; body?: string; length?: string } = {},
) {
    const cancel = jest.fn().mockResolvedValue(undefined);
    const body =
        opts.body === undefined
            ? null
            : Object.assign(
                  new ReadableStream<Uint8Array>({
                      start(c) {
                          c.enqueue(new TextEncoder().encode(opts.body));
                          c.close();
                      },
                  }),
                  {},
              );
    const headers = new Headers();
    if (opts.location) headers.set('location', opts.location);
    if (opts.length) headers.set('content-length', opts.length);
    const res = {
        status,
        headers,
        body: body ? Object.assign(body, { cancel }) : null,
    };
    return { res, cancel };
}

const archiveParams = {
    organizationAndTeamData: orgTeam,
    repository: { id: '7', name: 'acme/ledger' },
    sha: SHA,
};

describe('ForgejoService — Runtime source archive', () => {
    beforeEach(() => {
        guardedFetch.mockReset();
        guardLabels.length = 0;
    });

    it('downloads the commit tar.gz from the connection, token in the Authorization header only', async () => {
        const { res } = answer(200, { body: 'tgz', length: '3' });
        guardedFetch.mockResolvedValue(res);

        const out = await makeService().streamRepositoryArchive(archiveParams);

        expect(guardLabels).toEqual(['Git server']);
        const [url, init] = guardedFetch.mock.calls[0];
        expect(url).toBe(
            `https://git.example.test/api/v1/repos/acme/ledger/archive/${SHA}.tar.gz`,
        );
        expect(String(url)).not.toContain('sealed');
        expect(init.headers).toEqual({ Authorization: 'token plain-sealed' });
        expect(init.redirect).toBe('manual');
        expect(out).toMatchObject({
            status: 200,
            format: 'tar.gz',
            apiHost: 'git.example.test',
            contentLength: 3,
        });
    });

    it('takes the owner apart from the name, as the Runtime hands it', async () => {
        guardedFetch.mockResolvedValue(answer(200, { body: 'x' }).res);
        await makeService().streamRepositoryArchive({
            ...archiveParams,
            repository: { id: '7', name: 'ledger', fullName: 'acme/ledger' },
        });
        expect(guardedFetch.mock.calls[0][0]).toContain(
            '/repos/acme/ledger/archive/',
        );
    });

    it('follows a redirect to object storage on another host without the Authorization header', async () => {
        const first = answer(302, {
            location: 'https://storage.example.test/bucket/a.tar.gz?sig=1',
            body: '',
        });
        guardedFetch
            .mockResolvedValueOnce(first.res)
            .mockResolvedValueOnce(answer(200, { body: 'tgz' }).res);

        const out = await makeService().streamRepositoryArchive(archiveParams);

        expect(out.status).toBe(200);
        expect(first.cancel).toHaveBeenCalled();
        const [url, init] = guardedFetch.mock.calls[1];
        expect(url).toBe('https://storage.example.test/bucket/a.tar.gz?sig=1');
        expect(init.headers).toEqual({});
    });

    it('keeps the header on a redirect within the same server', async () => {
        guardedFetch
            .mockResolvedValueOnce(
                answer(307, {
                    location: '/api/v1/repos/acme/renamed/archive/x.tar.gz',
                }).res,
            )
            .mockResolvedValueOnce(answer(200, { body: 'tgz' }).res);
        await makeService().streamRepositoryArchive(archiveParams);
        expect(guardedFetch.mock.calls[1][1].headers).toEqual({
            Authorization: 'token plain-sealed',
        });
    });

    it('refuses an endless redirect chain', async () => {
        guardedFetch.mockImplementation(
            async () =>
                answer(302, { location: 'https://storage.example.test/loop' })
                    .res,
        );
        const out = await makeService().streamRepositoryArchive(archiveParams);
        expect(out.status).toBe(508);
        expect(out.body).toBeUndefined();
    });

    it('passes a 404 through without a body', async () => {
        const { res, cancel } = answer(404, { body: 'not found' });
        guardedFetch.mockResolvedValue(res);
        const out = await makeService().streamRepositoryArchive(archiveParams);
        expect(out).toEqual({ status: 404 });
        expect(cancel).toHaveBeenCalled();
    });

    it('cancels the body of any other non-200 answer', async () => {
        const { res, cancel } = answer(500, {
            body: 'boom token plain-sealed',
        });
        guardedFetch.mockResolvedValue(res);
        const out = await makeService().streamRepositoryArchive(archiveParams);
        expect(out).toEqual({ status: 500 });
        expect(cancel).toHaveBeenCalled();
    });

    it('throws unsupported_auth without a stored token, before any call', async () => {
        const service = makeService({ host: 'https://git.example.test' });
        await expect(
            service.streamRepositoryArchive(archiveParams),
        ).rejects.toMatchObject({ reason: 'unsupported_auth' });
        await expect(
            service.repositorySourceApiHost(orgTeam),
        ).rejects.toBeInstanceOf(RepositoryDownloadTokenError);
        expect(guardedFetch).not.toHaveBeenCalled();
    });

    it('downloads the 64-character commit of a SHA-256 repository', async () => {
        const { res } = answer(200, { body: 'tgz', length: '3' });
        guardedFetch.mockResolvedValue(res);
        const sha = 'd'.repeat(64);

        const out = await makeService().streamRepositoryArchive({
            ...archiveParams,
            sha,
        });

        expect(out.status).toBe(200);
        expect(guardedFetch.mock.calls[0][0]).toBe(
            `https://git.example.test/api/v1/repos/acme/ledger/archive/${sha}.tar.gz`,
        );
    });

    it('refuses anything but a full commit SHA', async () => {
        await expect(
            makeService().streamRepositoryArchive({
                ...archiveParams,
                sha: 'main',
            }),
        ).rejects.toMatchObject({ reason: 'invalid_repository_id' });
        expect(guardedFetch).not.toHaveBeenCalled();
    });

    it('names the API host in lowercase without scheme', async () => {
        expect(await makeService().repositorySourceApiHost(orgTeam)).toBe(
            'git.example.test',
        );
    });
});

describe('ForgejoService — default branch head and file at ref', () => {
    beforeEach(() => {
        repoGet.mockReset();
        repoGetBranch.mockReset();
        repoGetContents.mockReset();
    });

    const repository = { id: '7', name: 'ledger', owner: 'acme' };

    it('reads the default branch, then its head commit', async () => {
        repoGet.mockResolvedValue({
            status: 200,
            data: { default_branch: 'trunk' },
        });
        repoGetBranch.mockResolvedValue({
            status: 200,
            data: { commit: { id: SHA } },
        });

        const head = await makeService().getDefaultBranchHead({
            organizationAndTeamData: orgTeam,
            repository,
        });

        expect(head).toEqual({ branch: 'trunk', sha: SHA });
        expect(repoGetBranch).toHaveBeenCalledWith(
            expect.objectContaining({
                path: { owner: 'acme', repo: 'ledger', branch: 'trunk' },
            }),
        );
    });

    it('is null for a missing repository or an empty one', async () => {
        repoGet.mockResolvedValueOnce({ error: {}, response: { status: 404 } });
        expect(
            await makeService().getDefaultBranchHead({
                organizationAndTeamData: orgTeam,
                repository,
            }),
        ).toBeNull();
        repoGet.mockResolvedValueOnce({
            status: 200,
            data: { default_branch: 'main', empty: true },
        });
        expect(
            await makeService().getDefaultBranchHead({
                organizationAndTeamData: orgTeam,
                repository,
            }),
        ).toBeNull();
    });

    it('resolves a bare name by the configured repository id', async () => {
        repoGet.mockResolvedValue({
            status: 200,
            data: { default_branch: 'main' },
        });
        repoGetBranch.mockResolvedValue({
            status: 200,
            data: { commit: { id: SHA } },
        });
        await makeService(undefined, [
            { id: '7', name: 'acme/ledger' },
        ]).getDefaultBranchHead({
            organizationAndTeamData: orgTeam,
            repository: { id: '7', name: 'ledger' },
        });
        expect(repoGet).toHaveBeenCalledWith(
            expect.objectContaining({
                path: { owner: 'acme', repo: 'ledger' },
            }),
        );
    });

    it('throws when the configured repositories cannot be read, never reads it as no repository', async () => {
        const service = makeService();
        jest.spyOn(
            service as unknown as {
                findOneByOrganizationAndTeamDataAndConfigKey: () => Promise<unknown>;
            },
            'findOneByOrganizationAndTeamDataAndConfigKey',
        ).mockRejectedValue(new Error('database unavailable'));
        await expect(
            service.getDefaultBranchHead({
                organizationAndTeamData: orgTeam,
                repository: { id: '7', name: 'ledger' },
            }),
        ).rejects.toThrow('database unavailable');
        expect(repoGet).not.toHaveBeenCalled();
        expect(
            await service.userCanWrite({
                organizationAndTeamData: orgTeam,
                repository: { id: '7', name: 'ledger' },
                login: 'someone',
            }),
        ).toBeUndefined();
    });

    it('throws when Forgejo fails, never reads it as no branch', async () => {
        repoGet.mockResolvedValue({
            error: { message: 'x' },
            response: { status: 500, headers: {} },
        });
        await expect(
            makeService().getDefaultBranchHead({
                organizationAndTeamData: orgTeam,
                repository,
            }),
        ).rejects.toThrow();
    });

    const fileParams = {
        organizationAndTeamData: orgTeam,
        repository,
        path: 'src/app.ts',
        ref: SHA,
        maxBytes: 10,
    };

    it('reads one file at the exact commit', async () => {
        repoGetContents.mockResolvedValue({
            status: 200,
            data: {
                type: 'file',
                size: 5,
                encoding: 'base64',
                content: Buffer.from('hello').toString('base64'),
            },
        });
        expect(await makeService().getFileContentAtRef(fileParams)).toBe(
            'hello',
        );
        expect(repoGetContents).toHaveBeenCalledWith(
            expect.objectContaining({
                path: { owner: 'acme', repo: 'ledger', filepath: 'src/app.ts' },
                query: { ref: SHA },
            }),
        );
    });

    it('is null on 404 or a directory', async () => {
        repoGetContents.mockResolvedValueOnce({
            error: {},
            response: { status: 404 },
        });
        expect(await makeService().getFileContentAtRef(fileParams)).toBeNull();
        repoGetContents.mockResolvedValueOnce({
            status: 200,
            data: [{ type: 'file' }],
        });
        expect(await makeService().getFileContentAtRef(fileParams)).toBeNull();
    });

    it('throws for a file larger than maxBytes', async () => {
        repoGetContents.mockResolvedValue({
            status: 200,
            data: { type: 'file', size: 11, encoding: 'base64', content: '' },
        });
        await expect(
            makeService().getFileContentAtRef(fileParams),
        ).rejects.toThrow(/more than 10/);
    });
});
