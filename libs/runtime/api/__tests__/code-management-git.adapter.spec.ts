import { PullRequestState } from '@libs/core/domain/enums/pullRequestState.enum';

import { CodeManagementRuntimeGitAdapter, IntegrationConfigOrgRepositories } from '../infrastructure/code-management-git.adapter';

it('keeps repositories and cached recipe reads scoped to the connected Git server', async () => {
    const catalog = new IntegrationConfigOrgRepositories(
        { findFirstCreatedTeam: async () => ({ uuid: 'team' }) } as any,
        { findAllOfTeamByConfigKey: async () => ['first', 'second'].map(uuid => ({
            integration: { uuid }, configValue: [{ id: 7, full_name: 'owner/app' }],
        })) } as any,
    );
    const { teamId, repositories } = await catalog.list('org');
    expect(repositories.map(r => r.integrationId)).toEqual(['first', 'second']);
    const adapter = new CodeManagementRuntimeGitAdapter({
        getFileContentAtRef: async ({ organizationAndTeamData }: any) => [organizationAndTeamData.teamId, organizationAndTeamData.integrationId].join('/'),
    } as any);
    const read = (index: number, team = teamId) => adapter.readFileAtCommit({
        organizationId: 'org', teamId: team, ...repositories[index], path: 'ci.yml', sha: 'f'.repeat(40), maxBytes: 100,
    });
    expect(await read(0)).toBe('team/first');
    expect(await read(1)).toBe('team/second');
    expect(await read(0, 'other')).toBe('other/first');
});

it("lists the repositories of the org's active team, not of a removed one", async () => {
    const catalog = new IntegrationConfigOrgRepositories(
        {
            findOneByOrganizationId: async () => ({ uuid: 'removed', status: 'removed' }),
            findFirstCreatedTeam: async () => ({ uuid: 'active', status: 'active' }),
        } as any,
        { findAllOfTeamByConfigKey: async (_key: unknown, { teamId }: { teamId: string }) => teamId === 'active'
            ? [{ integration: { uuid: 'gh' }, configValue: [{ id: 7, full_name: 'owner/app' }] }]
            : [] } as any,
    );
    const { teamId, repositories } = await catalog.list('org');
    expect(teamId).toBe('active');
    expect(repositories.map(r => r.repositoryName)).toEqual(['owner/app']);
});

// Environments store the repository as owner/repo (the integration's
// full_name); the platform calls take the repo name, owner apart. Passing the
// full name made GitHub look for owner/owner/repo and every PR lookup 404.
describe('CodeManagementRuntimeGitAdapter: repository names', () => {
    const calls: any[] = [];
    const codeManagement = {
        getPullRequest: async (input: any) => {
            calls.push(['getPullRequest', input.repository]);
            return { head: { sha: 'a'.repeat(40), repo: { id: 1 } }, base: { sha: 'b'.repeat(40), repo: { id: 1 } }, state: PullRequestState.OPENED, user: { id: 9, login: 'dev' } };
        },
        getFilesByPullRequestId: async (input: any) => {
            calls.push(['getFilesByPullRequestId', input.repository]);
            return [{ filename: 'src/a.ts', patch: '@@' }];
        },
    };
    const adapter = new CodeManagementRuntimeGitAdapter(codeManagement as any);
    const input = { organizationId: 'o', teamId: 't', repositoryId: '42', repositoryName: 'acme/shop', prNumber: 7 };

    beforeEach(() => (calls.length = 0));

    it('splits owner/repo for the PR head and the diff', async () => {
        const head = await adapter.getPullRequestHead(input);
        await adapter.getPullRequestDiff({ ...input, headSha: 'a'.repeat(40) });
        expect(calls).toEqual([
            ['getPullRequest', { id: '42', owner: 'acme', name: 'shop' }],
            ['getFilesByPullRequestId', { id: '42', owner: 'acme', name: 'shop' }],
        ]);
        expect(head).toMatchObject({ headSha: 'a'.repeat(40), fork: false, state: 'open', authorLogin: 'dev' });
    });

    it('keeps a bare repo name as it is', async () => {
        await adapter.getPullRequestHead({ ...input, repositoryName: 'shop' });
        expect(calls[0][1]).toEqual({ id: '42', name: 'shop' });
    });
});

describe('CodeManagementRuntimeGitAdapter: facts from the Git API (ADR-057)', () => {
    const input = { organizationId: 'o', teamId: 't', repositoryId: '42', repositoryName: 'acme/shop', prNumber: 7 };
    const pr = (patch: any = {}) => ({
        head: { sha: 'a'.repeat(40), repo: { id: 1 } },
        base: { sha: 'b'.repeat(40), repo: { id: 1 } },
        state: PullRequestState.OPENED,
        user: { id: 9, login: 'dev' },
        ...patch,
    });

    it('takes the base branch only from the native PR target ref', async () => {
        const adapter = new CodeManagementRuntimeGitAdapter({
            getPullRequest: async () => pr({ head: { sha: 'a'.repeat(40), ref: 'feature/other', repo: { id: 1 } }, base: { sha: 'b'.repeat(40), ref: 'release/2026', repo: { id: 1, defaultBranch: 'main' } } }),
        } as any);
        expect(await adapter.getPullRequestHead(input)).toMatchObject({ baseBranch: 'release/2026' });
    });

    it.each([undefined, null, '', ' branch ', 'bad\nref', 'x'.repeat(1025)])('omits absent or unusable native ref metadata, never inferring a branch (%j)', async (ref) => {
        const adapter = new CodeManagementRuntimeGitAdapter({
            getPullRequest: async () => pr({ head: { sha: 'a'.repeat(40), ref: 'feature/head', repo: { id: 1 } }, base: { sha: 'b'.repeat(40), ref, repo: { id: 1, defaultBranch: 'main' } } }),
        } as any);
        const head = await adapter.getPullRequestHead(input);
        expect(head).toMatchObject({ baseSha: 'b'.repeat(40) });
        expect(head).not.toHaveProperty('baseBranch');
    });

    it('reads draft, labels and a bot author from the PR the API returns, asking for labels', async () => {
        let asked: any;
        const adapter = new CodeManagementRuntimeGitAdapter({
            getPullRequest: async (i: any) => ((asked = i), pr({ isDraft: true, labels: ['runtime', 7], user: { id: 1, login: 'renovate[bot]' } })),
        } as any);
        expect(await adapter.getPullRequestHead(input)).toMatchObject({ draft: true, labels: ['runtime'], authorIsBot: true, authorLogin: 'renovate[bot]' });
        expect(asked.includeLabels).toBe(true);
    });

    it("takes GitHub's own word that the author is a bot (user.type Bot), with no [bot] in the login", async () => {
        const adapter = new CodeManagementRuntimeGitAdapter({ getPullRequest: async () => pr({ user: { id: 2, login: 'Copilot', type: 'Bot' } }) } as any);
        expect(await adapter.getPullRequestHead(input)).toMatchObject({ authorIsBot: true, authorLogin: 'Copilot' });
        const person = new CodeManagementRuntimeGitAdapter({ getPullRequest: async () => pr({ user: { id: 3, login: 'maria', type: 'User' } }) } as any);
        expect(await person.getPullRequestHead(input)).not.toHaveProperty('authorIsBot');
    });

    it('passes both refs to the diff cache only when the caller knows the base', async () => {
        const getFilesByPullRequestId = jest.fn().mockResolvedValue([]);
        const adapter = new CodeManagementRuntimeGitAdapter({ getFilesByPullRequestId } as any);
        const headSha = 'a'.repeat(40);
        const baseSha = 'b'.repeat(40);
        await adapter.getPullRequestDiff({ ...input, headSha, baseSha });
        await adapter.getPullRequestDiff({ ...input, headSha });
        expect(getFilesByPullRequestId.mock.calls[0][0]).toMatchObject({ headSha, baseSha });
        expect(getFilesByPullRequestId.mock.calls[1][0]).not.toHaveProperty('baseSha');
    });

    it('says when the diff was cut (too many files or a patch too big), never hides it', async () => {
        const many = Array.from({ length: 501 }, (_, i) => ({ filename: `src/f${i}.md`, patch: '@@' }));
        const adapter = new CodeManagementRuntimeGitAdapter({ getFilesByPullRequestId: async () => many } as any);
        const diff = await adapter.getPullRequestDiff({ ...input, headSha: 'a'.repeat(40) });
        expect(diff.files).toHaveLength(500);
        expect(diff.truncated).toBe(true);

        const big = new CodeManagementRuntimeGitAdapter({ getFilesByPullRequestId: async () => [{ filename: 'a.md', patch: 'x'.repeat(1_000_001) }] } as any);
        expect((await big.getPullRequestDiff({ ...input, headSha: 'a'.repeat(40) })).truncated).toBe(true);

        const small = new CodeManagementRuntimeGitAdapter({ getFilesByPullRequestId: async () => [{ filename: 'a.md', patch: '@@' }] } as any);
        expect(await small.getPullRequestDiff({ ...input, headSha: 'a'.repeat(40) })).toEqual({ files: [{ path: 'a.md', patch: '@@' }], truncated: false });
    });

    it('names the recipe files the PR changes from the whole list, past the cut and by a rename (S-19)', async () => {
        const many = [
            ...Array.from({ length: 500 }, (_, i) => ({ filename: `src/f${i}.md`, patch: '@@' })),
            { filename: '.kodus/workspace.yaml', patch: '@@' },
            { filename: 'ops/old-recipe.yaml', previous_filename: '.kodus/workspace.runtime.yaml', status: 'renamed', patch: '' },
        ];
        const adapter = new CodeManagementRuntimeGitAdapter({ getFilesByPullRequestId: async () => many } as any);
        const diff = await adapter.getPullRequestDiff({ ...input, headSha: 'a'.repeat(40) });
        expect(diff.truncated).toBe(true);
        expect(diff.files.some((f) => f.path === '.kodus/workspace.yaml')).toBe(false);
        expect(diff.recipeFiles).toEqual(['.kodus/workspace.runtime.yaml', '.kodus/workspace.yaml']);

        const none = new CodeManagementRuntimeGitAdapter({ getFilesByPullRequestId: async () => [{ filename: 'kodus/workspace.yaml', patch: '@@' }] } as any);
        expect(await none.getPullRequestDiff({ ...input, headSha: 'a'.repeat(40) })).not.toHaveProperty('recipeFiles');
    });

    it('names the files the PR removes, a rename\'s old path included, from the whole list (the suite drops those specs)', async () => {
        const adapter = new CodeManagementRuntimeGitAdapter({
            getFilesByPullRequestId: async () => [
                { filename: 'src/a.ts', patch: '@@', status: 'modified' },
                { filename: 'e2e/gone.cy.ts', patch: '', status: 'removed' },
                { filename: 'e2e/new-name.cy.ts', previous_filename: 'e2e/old-name.cy.ts', patch: '', status: 'renamed' },
                { filename: 'e2e/added.cy.ts', patch: '@@', status: 'added' },
            ],
        } as any);
        const diff = await adapter.getPullRequestDiff({ ...input, headSha: 'a'.repeat(40) });
        expect(diff.removedFiles).toEqual(['e2e/gone.cy.ts', 'e2e/old-name.cy.ts']);
        const none = new CodeManagementRuntimeGitAdapter({ getFilesByPullRequestId: async () => [{ filename: 'a.md', patch: '@@', status: 'modified' }] } as any);
        expect(await none.getPullRequestDiff({ ...input, headSha: 'a'.repeat(40) })).not.toHaveProperty('removedFiles');
    });

    it('compares main with the head through the platform compare API: the true merge base and how many commits main is ahead', async () => {
        const calls: any[] = [];
        const adapter = new CodeManagementRuntimeGitAdapter({
            compareCommits: async (i: any) => (calls.push(i), { mergeBase: 'e'.repeat(40), behindBy: 4 }),
        } as any);
        expect(await adapter.compareWithMain({ ...input, main: 'd'.repeat(40), head: 'a'.repeat(40) })).toEqual({ mergeBase: 'e'.repeat(40), behindBy: 4 });
        expect(calls[0]).toMatchObject({ base: 'd'.repeat(40), head: 'a'.repeat(40), repository: { id: input.repositoryId } });
        // A platform with no compare API says so; commits the API does not know are null.
        expect(await new CodeManagementRuntimeGitAdapter({ compareCommits: async () => undefined } as any).compareWithMain({ ...input, main: 'd'.repeat(40), head: 'a'.repeat(40) })).toBe('unsupported_platform');
        expect(await new CodeManagementRuntimeGitAdapter({ compareCommits: async () => null } as any).compareWithMain({ ...input, main: 'd'.repeat(40), head: 'a'.repeat(40) })).toBeNull();
    });

    it('reads the post-change content of changed code files at the head, so routes can be extracted', async () => {
        const reads: any[] = [];
        const adapter = new CodeManagementRuntimeGitAdapter({
            getFilesByPullRequestId: async () => [
                { filename: 'src/orders.controller.ts', patch: '@@' },
                { filename: 'src/gone.ts', patch: '@@', status: 'removed' },
                { filename: 'README.md', patch: '@@' },
            ],
            getFileContentAtRef: async (i: any) => (reads.push([i.path, i.ref]), '@Controller("orders") class C {}'),
        } as any);
        const diff = await adapter.getPullRequestDiff({ ...input, headSha: 'c'.repeat(40) });
        expect(reads).toEqual([['src/orders.controller.ts', 'c'.repeat(40)]]);
        expect(diff.files[0].content).toContain('@Controller');
        expect(diff.files[1]).not.toHaveProperty('content');
        expect(diff.files[1]).not.toHaveProperty('removed');
    });

    it('reads the content of code files in other languages too (a Go handler, a Python view)', async () => {
        const reads: string[] = [];
        const adapter = new CodeManagementRuntimeGitAdapter({
            getFilesByPullRequestId: async () => [
                { filename: 'pkg/api/health.go', patch: '@@' },
                { filename: 'app/views.py', patch: '@@' },
                { filename: 'docs/guide.md', patch: '@@' },
            ],
            getFileContentAtRef: async (i: any) => (reads.push(i.path), 'package api'),
        } as any);
        await adapter.getPullRequestDiff({ ...input, headSha: 'c'.repeat(40) });
        expect(reads.sort()).toEqual(['app/views.py', 'pkg/api/health.go']);
    });

    it('org membership: a match by id or login is true, an empty or failed member list is unknown', async () => {
        const members = [{ id: 42, name: 'Maria' }];
        const adapter = new CodeManagementRuntimeGitAdapter({ getListMembers: async () => members } as any);
        expect(await adapter.isOrganizationMember({ organizationId: 'o', teamId: 't', identity: { login: 'maria' } })).toBe(true);
        expect(await adapter.isOrganizationMember({ organizationId: 'o', teamId: 't', identity: { id: '42' } })).toBe(true);
        expect(await adapter.isOrganizationMember({ organizationId: 'o', teamId: 't', identity: { login: 'stranger' } })).toBe(false);
        expect(await new CodeManagementRuntimeGitAdapter({ getListMembers: async () => [] } as any).isOrganizationMember({ organizationId: 'o', teamId: 't', identity: { login: 'maria' } })).toBeUndefined();
        expect(
            await new CodeManagementRuntimeGitAdapter({ getListMembers: async () => Promise.reject(new Error('rate limited')) } as any).isOrganizationMember({
                organizationId: 'o',
                teamId: 't',
                identity: { login: 'maria' },
            }),
        ).toBeUndefined();
    });
});

describe('CodeManagementRuntimeGitAdapter: open pull requests (the lost-webhook reconciler)', () => {
    it("lists the repository's open PRs with their full head SHA, draft flag and last update; an abbreviated or missing SHA is left out", async () => {
        const asked: any[] = [];
        const codeManagement = {
            getPullRequests: async (input: any) => {
                asked.push(input);
                return [
                    { number: 7, state: PullRequestState.OPENED, isDraft: false, updated_at: '2026-11-13T10:00:00Z', head: { sha: 'A'.repeat(40) } },
                    { number: 8, state: PullRequestState.OPENED, isDraft: true, updated_at: 'not a date', head: { sha: 'b'.repeat(40) } },
                    // Bitbucket Cloud's listing abbreviates the hash: it never matches the head a Run recorded.
                    { number: 9, state: PullRequestState.OPENED, isDraft: false, updated_at: '2026-11-13T10:00:00Z', head: { sha: 'c'.repeat(12) } },
                    { number: 10, state: PullRequestState.OPENED, head: {} },
                    { number: 11, state: PullRequestState.CLOSED, head: { sha: 'd'.repeat(40) } },
                ];
            },
        };
        const adapter = new CodeManagementRuntimeGitAdapter(codeManagement as any);
        const listed = await adapter.listOpenPullRequests({ organizationId: 'o', teamId: 't', integrationId: 'installation-a', repositoryId: '42', repositoryName: 'acme/shop' });
        expect(listed).toEqual([
            { number: 7, headSha: 'a'.repeat(40), draft: false, updatedAt: '2026-11-13T10:00:00.000Z' },
            { number: 8, headSha: 'b'.repeat(40), draft: true },
        ]);
        expect(asked).toStrictEqual([{
            organizationAndTeamData: { organizationId: 'o', teamId: 't', integrationId: 'installation-a' },
            repository: { id: '42', name: 'acme/shop' },
            filters: { state: PullRequestState.OPENED },
        }]);
    });
});

// Asked only when a PR read came back empty: whether the integration's own
// credential still reads the repository, as the provider's diagnosis says.
describe('CodeManagementRuntimeGitAdapter: repository read access', () => {
    it("answers the provider's read diagnosis for owner/repo, and unknown when it cannot be asked", async () => {
        const diagnoseRepositoryAccess = jest.fn().mockResolvedValue({ read: 'denied', write: 'unknown', hook: 'unknown' });
        const adapter = new CodeManagementRuntimeGitAdapter({ diagnoseRepositoryAccess } as any);
        const input = { organizationId: 'o', teamId: 't', repositoryId: '42', repositoryName: 'acme/shop' };
        await expect(adapter.repositoryReadAccess(input)).resolves.toBe('denied');
        expect(diagnoseRepositoryAccess).toHaveBeenCalledWith({
            organizationAndTeamData: { organizationId: 'o', teamId: 't' },
            repository: { id: '42', name: 'shop', fullName: 'acme/shop' },
        });
        diagnoseRepositoryAccess.mockRejectedValueOnce(new Error('db down'));
        await expect(adapter.repositoryReadAccess(input)).resolves.toBe('unknown');
    });
});

describe('CodeManagementRuntimeGitAdapter: file reads per commit (Git API call count)', () => {
    const repo = { organizationId: 'o', teamId: 't', repositoryId: 'r1', repositoryName: 'acme/shop', sha: 'a'.repeat(40) };
    const paths = Array.from({ length: 120 }, (_, i) => `src/m${i}.ts`);

    /** A fake platform that counts the calls the Git API would see. */
    const platform = (opts: { batch?: boolean; unsettled?: string[] } = {}) => {
        const calls = { rest: 0, batch: 0 };
        const codeManagement: any = {
            getFileContentAtRef: async (i: any) => (calls.rest++, `rest ${i.path}`),
            // CodeManagementService answers undefined when the platform has no batch read.
            getFilesContentAtRef: async (i: any) => {
                if (opts.batch === false) return undefined;
                calls.batch++;
                return new Map(i.paths.filter((p: string) => !opts.unsettled?.includes(p)).map((p: string) => [p, p === 'src/m1.ts' ? null : `batch ${p}`]));
            },
        };
        return { calls, adapter: new CodeManagementRuntimeGitAdapter(codeManagement) };
    };

    it('answers null for a file too large to read alone, keeps the others, and still throws on any other failure', async () => {
        const read = (message: string) =>
            new CodeManagementRuntimeGitAdapter({
                getFilesContentAtRef: async () => new Map([['a.ts', 'a']]),
                getFileContentAtRef: async (i: any) => {
                    if (i.path === 'big.ts') throw new Error(message);
                    return 'b';
                },
            } as any).readFilesAtCommit({ ...repo, paths: ['a.ts', 'big.ts', 'b.ts'], maxBytes: 1024 });
        expect(await read('big.ts is 2048 bytes, more than 1024')).toEqual(new Map([['a.ts', 'a'], ['big.ts', null], ['b.ts', 'b']]));
        await expect(read('502 from the platform')).rejects.toThrow('502');
    });

    it('reads 120 files with batch calls and no per-file call (was 120 per-file calls)', async () => {
        const { calls, adapter } = platform();
        const out = (await adapter.readFilesAtCommit({ ...repo, paths, maxBytes: 1024 })) as Map<string, string | null>;
        expect(out.size).toBe(120);
        expect(out.get('src/m0.ts')).toBe('batch src/m0.ts');
        expect(out.get('src/m1.ts')).toBeNull();
        expect(calls).toEqual({ rest: 0, batch: 1 });
    });

    it('reads again from the commit cache: the same commit is not asked twice, another commit is', async () => {
        const { calls, adapter } = platform();
        await adapter.readFilesAtCommit({ ...repo, paths, maxBytes: 1024 });
        await adapter.readFilesAtCommit({ ...repo, paths, maxBytes: 1024 });
        expect(await adapter.readFileAtCommit({ ...repo, path: 'src/m5.ts', maxBytes: 1024 })).toBe('batch src/m5.ts');
        expect(calls).toEqual({ rest: 0, batch: 1 });
        await adapter.readFilesAtCommit({ ...repo, sha: 'b'.repeat(40), paths, maxBytes: 1024 });
        expect(calls.batch).toBe(2);
        // Another organization never reads another's cached file.
        await adapter.readFilesAtCommit({ ...repo, organizationId: 'other', paths, maxBytes: 1024 });
        expect(calls.batch).toBe(3);
    });

    it('does not keep a read of a branch name (it moves), and a cached file too big for a smaller bound is asked again', async () => {
        const { calls, adapter } = platform({ batch: false });
        await adapter.readFileAtCommit({ ...repo, sha: 'main', path: 'a.ts', maxBytes: 1024 });
        await adapter.readFileAtCommit({ ...repo, sha: 'main', path: 'a.ts', maxBytes: 1024 });
        expect(calls.rest).toBe(2);
        await adapter.readFileAtCommit({ ...repo, path: 'b.ts', maxBytes: 1024 });
        await adapter.readFileAtCommit({ ...repo, path: 'b.ts', maxBytes: 1 });
        expect(calls.rest).toBe(4);
    });

    it('reads a path the batch did not settle (binary, truncated, too big) one by one, and a platform with no batch read the same', async () => {
        const { calls, adapter } = platform({ unsettled: ['src/m7.ts'] });
        const out = (await adapter.readFilesAtCommit({ ...repo, paths: paths.slice(0, 10), maxBytes: 1024 })) as Map<string, string | null>;
        expect(out.get('src/m7.ts')).toBe('rest src/m7.ts');
        expect(calls).toEqual({ rest: 1, batch: 1 });
        const none = platform({ batch: false });
        await none.adapter.readFilesAtCommit({ ...repo, paths: paths.slice(0, 10), maxBytes: 1024 });
        expect(none.calls.rest).toBe(10);
    });

    it('says unsupported_platform when the platform reads no file at a commit', async () => {
        const adapter = new CodeManagementRuntimeGitAdapter({ getFilesContentAtRef: async () => undefined, getFileContentAtRef: async () => undefined } as any);
        expect(await adapter.readFilesAtCommit({ ...repo, paths: ['a.ts'], maxBytes: 1024 })).toBe('unsupported_platform');
    });
});

describe('CodeManagementRuntimeGitAdapter.isCommandByIdentity', () => {
    const input = (identity: { id?: string; login?: string }) => ({
        organizationId: 'org',
        teamId: 'team',
        repositoryId: 'repo-1',
        repositoryName: 'acme/shop',
        prNumber: 7,
        commentId: '901',
        identity,
    });
    const reading = (stored: unknown) => {
        const readComment = jest.fn(async () => stored);
        return { readComment, adapter: new CodeManagementRuntimeGitAdapter({ readComment } as any) };
    };

    it('reads the comment back by its id, on the PR the event names', async () => {
        const { readComment, adapter } = reading({ login: 'maria', authorId: '42', body: '@kody proof', pullRequestNumber: 7 });
        expect(await adapter.isCommandByIdentity(input({ id: '42', login: 'maria' }))).toBe(true);
        expect(readComment).toHaveBeenCalledWith(
            expect.objectContaining({ commentId: '901', pullRequestNumber: 7, repository: expect.objectContaining({ id: 'repo-1', name: 'shop', owner: 'acme' }) }),
        );
    });

    it('tells the author by id where both name one, and by login otherwise', async () => {
        // A login can be a display name another user takes: the id decides.
        expect(await reading({ login: 'maria', authorId: '99', body: '@kody proof', pullRequestNumber: 7 }).adapter.isCommandByIdentity(input({ id: '42', login: 'maria' }))).toBe(false);
        expect(await reading({ login: 'Maria', body: '@kody proof', pullRequestNumber: 7 }).adapter.isCommandByIdentity(input({ id: '42', login: 'maria' }))).toBe(true);
        expect(await reading({ login: 'mallory', body: '@kody proof', pullRequestNumber: 7 }).adapter.isCommandByIdentity(input({ login: 'maria' }))).toBe(false);
        // Bitbucket Cloud uuids come with or without braces.
        expect(await reading({ login: 'x', authorId: '{ABC-1}', body: '@kody proof', pullRequestNumber: 7 }).adapter.isCommandByIdentity(input({ id: 'abc-1' }))).toBe(true);
    });

    it('denies a comment that is not a Runtime command, on another PR, or not there', async () => {
        expect(await reading({ login: 'maria', authorId: '42', body: 'LGTM', pullRequestNumber: 7 }).adapter.isCommandByIdentity(input({ id: '42' }))).toBe(false);
        expect(await reading({ login: 'maria', authorId: '42', body: '@kody proof', pullRequestNumber: 8 }).adapter.isCommandByIdentity(input({ id: '42' }))).toBe(false);
        expect(await reading(null).adapter.isCommandByIdentity(input({ id: '42' }))).toBe(false);
    });

    it('is unknown when the platform cannot say', async () => {
        expect(await reading(undefined).adapter.isCommandByIdentity(input({ id: '42' }))).toBeUndefined();
    });
});
