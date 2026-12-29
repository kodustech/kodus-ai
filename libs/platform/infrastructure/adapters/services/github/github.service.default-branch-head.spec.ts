import { ConfigService } from '@nestjs/config';

import { AuthMode } from '@libs/platform/domain/platformIntegrations/enums/codeManagement/authMode.enum';

import { GithubService } from './github.service';

jest.mock('@libs/mcp-server/services/mcp-manager.service', () => ({
    MCPManagerService: jest.fn(),
}));

const organizationAndTeamData = { organizationId: 'org-1', teamId: 'team-1' };
const repository = { id: '42', name: 'api', owner: 'acme' };
const SHA = 'c'.repeat(40);

function build(rest: Record<string, jest.Mock>, getBlob = jest.fn()): GithubService {
    const service = new GithubService(
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        { get: jest.fn() } as unknown as ConfigService,
    );
    jest.spyOn(service, 'getGithubAuthDetails').mockResolvedValue({
        authMode: AuthMode.OAUTH,
        org: 'acme',
        accountType: 'organization',
    } as any);
    (service as any).instanceOctokit = jest
        .fn()
        .mockResolvedValue({ rest: { repos: rest, git: { getBlob } } });
    return service;
}

const notFound = () =>
    jest
        .fn()
        .mockRejectedValue(
            Object.assign(new Error('Not Found'), { status: 404 }),
        );

describe('GithubService.getDefaultBranchHead', () => {
    it('resolves the exact named configuration branch without a default-branch fallback', async () => {
        const get = jest.fn();
        const getBranch = jest.fn().mockResolvedValue({ data: { commit: { sha: SHA } } });
        const branch = 'releases/shop';
        expect(await build({ get, getBranch }).getDefaultBranchHead({ organizationAndTeamData, repository, branch })).toEqual({ branch, sha: SHA });
        expect(get).not.toHaveBeenCalled();
        expect(getBranch.mock.calls).toEqual([[{ owner: 'acme', repo: 'api', branch }]]);
    });

    it('reads the default branch, then the SHA at its head', async () => {
        const get = jest
            .fn()
            .mockResolvedValue({ data: { default_branch: 'trunk' } });
        const getBranch = jest
            .fn()
            .mockResolvedValue({ data: { commit: { sha: SHA } } });
        await expect(
            build({ get, getBranch }).getDefaultBranchHead({
                organizationAndTeamData,
                repository,
            }),
        ).resolves.toEqual({ branch: 'trunk', sha: SHA });
        expect(getBranch).toHaveBeenCalledWith({
            owner: 'acme',
            repo: 'api',
            branch: 'trunk',
        });
    });

    it('is null for a missing repo or an empty one, and rethrows anything else', async () => {
        await expect(
            build({
                get: notFound(),
                getBranch: jest.fn(),
            }).getDefaultBranchHead({ organizationAndTeamData, repository }),
        ).resolves.toBeNull();
        const get = jest
            .fn()
            .mockResolvedValue({ data: { default_branch: 'main' } });
        await expect(
            build({ get, getBranch: notFound() }).getDefaultBranchHead({
                organizationAndTeamData,
                repository,
            }),
        ).resolves.toBeNull();
        const failing = jest
            .fn()
            .mockRejectedValue(
                Object.assign(new Error('boom'), { status: 502 }),
            );
        await expect(
            build({ get: failing, getBranch: jest.fn() }).getDefaultBranchHead({
                organizationAndTeamData,
                repository,
            }),
        ).rejects.toThrow('boom');
    });
});

describe('GithubService.getFileContentAtRef', () => {
    const read = (getContent: jest.Mock, maxBytes = 1_024) =>
        build({ getContent }).getFileContentAtRef({
            organizationAndTeamData,
            repository,
            path: '.kodus/workspace.yaml',
            ref: SHA,
            maxBytes,
        });

    it('reads omitted content by blob SHA and respects the limit before fetching it', async () => {
        const sha = 'd'.repeat(40);
        const text = 'x'.repeat(1_048_577);
        const getContent = jest.fn().mockResolvedValue({
            data: { type: 'file', encoding: 'none', size: text.length, content: '', sha },
        });
        const getBlob = jest.fn().mockResolvedValue({
            data: { sha, encoding: 'base64', content: Buffer.from(text).toString('base64') },
        });
        const service = build({ getContent }, getBlob);
        const params = { organizationAndTeamData, repository, path: 'package-lock.json', ref: SHA };
        await expect(service.getFileContentAtRef({ ...params, maxBytes: 1024 })).rejects.toThrow('more than');
        expect(getBlob).not.toHaveBeenCalled();
        const content = await service.getFileContentAtRef({ ...params, maxBytes: text.length });
        expect(content?.length).toBe(text.length);
        expect(content === text).toBe(true);
        expect(getBlob).toHaveBeenCalledWith({ owner: 'acme', repo: 'api', file_sha: sha });
    });

    it('refuses incomplete blobs and accepts a genuinely empty file', async () => {
        const sha = 'd'.repeat(40);
        const getContent = jest.fn().mockResolvedValue({
            data: { type: 'file', encoding: 'none', content: '', size: 4, sha },
        });
        const getBlob = jest.fn().mockResolvedValue({ data: { sha, encoding: 'base64', content: 'YQ==' } });
        await expect(build({ getContent }, getBlob).getFileContentAtRef({
            organizationAndTeamData, repository, path: 'yarn.lock', ref: SHA, maxBytes: 20,
        })).rejects.toThrow('Incomplete');
        await expect(read(jest.fn().mockResolvedValue({
            data: { type: 'file', encoding: 'base64', size: 0, content: '' },
        }))).resolves.toBe('');
    });

    it('reads the file at the exact commit and decodes it', async () => {
        const getContent = jest.fn().mockResolvedValue({
            data: {
                type: 'file',
                size: 11,
                encoding: 'base64',
                content: Buffer.from('version: 1\n').toString('base64'),
            },
        });
        await expect(read(getContent)).resolves.toBe('version: 1\n');
        expect(getContent).toHaveBeenCalledWith({
            owner: 'acme',
            repo: 'api',
            path: '.kodus/workspace.yaml',
            ref: SHA,
        });
    });

    it('is null when the file is not there or is a directory', async () => {
        await expect(read(notFound())).resolves.toBeNull();
        await expect(
            read(jest.fn().mockResolvedValue({ data: [] })),
        ).resolves.toBeNull();
    });

    it('refuses a file larger than asked instead of truncating it', async () => {
        const getContent = jest
            .fn()
            .mockResolvedValue({
                data: {
                    type: 'file',
                    size: 4_096,
                    encoding: 'base64',
                    content: '',
                },
            });
        await expect(read(getContent, 1_024)).rejects.toThrow('more than 1024');
    });
});

describe('GithubService.compareCommits', () => {
    const MAIN = 'd'.repeat(40);
    const MERGE_BASE = 'e'.repeat(40);
    const compare = (compareCommitsWithBasehead: jest.Mock) =>
        build({ compareCommitsWithBasehead }).compareCommits({
            organizationAndTeamData,
            repository,
            base: MAIN,
            head: SHA,
        });

    it('asks for main...head with one commit listed, and answers the true merge base and how many commits main has that the head does not', async () => {
        const compareCommitsWithBasehead = jest.fn().mockResolvedValue({
            data: {
                merge_base_commit: { sha: MERGE_BASE },
                behind_by: 7,
                ahead_by: 2,
            },
        });
        await expect(compare(compareCommitsWithBasehead)).resolves.toEqual({
            mergeBase: MERGE_BASE,
            behindBy: 7,
        });
        expect(compareCommitsWithBasehead).toHaveBeenCalledWith({
            owner: 'acme',
            repo: 'api',
            basehead: `${MAIN}...${SHA}`,
            per_page: 1,
        });
    });

    it('is null when the commits are not there (a 404) or the answer has no merge base, and rethrows anything else', async () => {
        await expect(compare(notFound())).resolves.toBeNull();
        await expect(
            compare(
                jest.fn().mockResolvedValue({ data: { behind_by: 1 } }),
            ),
        ).resolves.toBeNull();
        await expect(
            compare(
                jest
                    .fn()
                    .mockRejectedValue(
                        Object.assign(new Error('boom'), { status: 502 }),
                    ),
            ),
        ).rejects.toThrow('boom');
    });
});

describe('GithubService.getFilesContentAtRef', () => {
    const buildBatch = (graphql: jest.Mock, getContent = jest.fn()) => {
        const service = build({ getContent });
        (service as any).instanceGraphQL = jest.fn().mockResolvedValue(graphql);
        return service;
    };
    const ask = (service: GithubService, paths: string[], maxBytes = 1_024) =>
        service.getFilesContentAtRef({ organizationAndTeamData, repository, paths, ref: SHA, maxBytes });

    it('reads 120 files with 3 GraphQL queries and no REST call', async () => {
        const getContent = jest.fn();
        const graphql = jest.fn(async (_q: string, vars: Record<string, string>) => ({
            repository: Object.fromEntries(
                Object.keys(vars)
                    .filter((k) => /^e\d+$/.test(k))
                    .map((k) => [`f${k.slice(1)}`, { byteSize: 3, isTruncated: false, isBinary: false, text: `t:${vars[k]}` }]),
            ),
        }));
        const paths = Array.from({ length: 120 }, (_, i) => `src/m${i}.ts`);
        const out = await ask(buildBatch(graphql, getContent), paths);
        expect(graphql).toHaveBeenCalledTimes(3);
        expect(getContent).not.toHaveBeenCalled();
        expect(out.size).toBe(120);
        expect(out.get('src/m60.ts')).toBe(`t:${SHA}:src/m60.ts`);
        expect(graphql.mock.calls[0][1]).toMatchObject({ owner: 'acme', name: 'api', e0: `${SHA}:src/m0.ts` });
    });

    it('settles a missing path and a directory as null, and leaves binary, truncated and oversize ones to the caller', async () => {
        const graphql = jest.fn(async () => ({
            repository: {
                f0: null,
                f1: {},
                f2: { byteSize: 3, isTruncated: false, isBinary: true, text: null },
                f3: { byteSize: 3, isTruncated: true, isBinary: false, text: 'abc' },
                f4: { byteSize: 5_000, isTruncated: false, isBinary: false, text: 'x'.repeat(5_000) },
                f5: { byteSize: 2, isTruncated: false, isBinary: false, text: 'ok' },
            },
        }));
        const out = await ask(buildBatch(graphql), ['gone', 'dir', 'bin', 'cut', 'big', 'ok']);
        expect([...out.entries()]).toEqual([
            ['gone', null],
            ['dir', null],
            ['ok', 'ok'],
        ]);
    });

    it('answers nothing when the query fails, so the files are read one by one', async () => {
        const out = await ask(buildBatch(jest.fn().mockRejectedValue(new Error('rate limited'))), ['a.ts', 'b.ts']);
        expect(out.size).toBe(0);
    });
});

describe('GithubService.listFileCommits', () => {
    const ask = { organizationAndTeamData, repository, path: 'src/a.rb', ref: SHA, limit: 5 };

    it('asks for the commits of one path up to the commit', async () => {
        const listCommits = jest.fn().mockResolvedValue({ data: [{ sha: SHA, commit: { message: 'fix: a', committer: { date: '2026-01-02T00:00:00Z' } } }] });
        expect(await build({ listCommits }).listFileCommits(ask)).toEqual([{ sha: SHA, date: '2026-01-02T00:00:00Z', message: 'fix: a' }]);
        expect(listCommits).toHaveBeenCalledWith({ owner: 'acme', repo: 'api', sha: SHA, path: 'src/a.rb', per_page: 5 });
    });

    it('answers null, never an empty history, for a commit it cannot see, and throws any other failure', async () => {
        expect(await build({ listCommits: notFound() }).listFileCommits(ask)).toBeNull();
        await expect(build({ listCommits: jest.fn().mockRejectedValue(Object.assign(new Error('boom'), { status: 500 })) }).listFileCommits(ask)).rejects.toThrow('boom');
    });
});
