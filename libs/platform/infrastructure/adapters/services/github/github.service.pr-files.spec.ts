import githubRenameAndModeOnly from './__fixtures__/pr-files-rename-and-mode-only.json';
import { GithubService } from './github.service';

function setup() {
    const stored = new Map<string, any>();
    const cache = {
        getFromCache: jest.fn(async (key) => stored.get(key)),
        addToCache: jest.fn(async (key, value) => {
            stored.set(key, value);
        }),
    };
    const service = new GithubService(
        {} as any,
        {} as any,
        {} as any,
        cache as any,
        { get: () => undefined } as any,
    );
    const pulls = { listFiles: jest.fn(), get: jest.fn() };
    const octokit = { rest: { pulls }, pulls, paginate: jest.fn() };
    jest.spyOn(service as any, 'getGithubAuthDetails').mockResolvedValue({
        org: 'acme',
    });
    jest.spyOn(service as any, 'instanceOctokit').mockResolvedValue(octokit);
    const input = {
        organizationAndTeamData: { organizationId: 'org', teamId: 'team' },
        repository: { id: 'repo', name: 'api' },
        prNumber: 1,
        headSha: 'head',
        baseSha: 'base',
    };
    return { service, cache, stored, octokit, input };
}

it('requests full pages and retains files beyond the first hundred', async () => {
    const { service, octokit, input } = setup();
    const files = Array.from({ length: 101 }, (_, n) => ({
        filename: `src/file-${n}.ts`,
    }));
    octokit.paginate.mockResolvedValue(files);
    const result = await service.getFilesByPullRequestId(input);
    expect(octokit.paginate).toHaveBeenCalledWith(
        octokit.rest.pulls.listFiles,
        expect.objectContaining({ per_page: 100, pull_number: input.prNumber }),
    );
    expect(result?.map((f) => f.filename)).toEqual(files.map((f) => f.filename));
});

it('never reuses a head-only diff after the PR target changes', async () => {
    const { service, octokit, input } = setup();
    octokit.paginate
        .mockResolvedValueOnce([{ filename: 'old.ts' }])
        .mockResolvedValue([{ filename: 'sensitive/new.ts' }]);
    expect((await service.getFilesByPullRequestId(input))[0].filename).toBe(
        'old.ts',
    );
    expect(
        (
            await service.getFilesByPullRequestId({
                ...input,
                baseSha: 'retargeted',
            })
        )[0].filename,
    ).toBe('sensitive/new.ts');
    expect(
        (
            await service.getFilesByPullRequestId({
                ...input,
                baseSha: 'retargeted',
            })
        )[0].filename,
    ).toBe('sensitive/new.ts');
    expect(octokit.paginate).toHaveBeenCalledTimes(2);
});

it.each(['headSha', 'baseSha'])(
    'bypasses cache without the full ref identity (%s missing)',
    async (field) => {
        const { service, octokit, input, cache } = setup();
        delete input[field];
        octokit.paginate.mockResolvedValue([{ filename: 'a.ts' }]);
        await service.getFilesByPullRequestId(input);
        await service.getFilesByPullRequestId(input);
        expect(cache.getFromCache).not.toHaveBeenCalled();
        expect(cache.addToCache).not.toHaveBeenCalled();
        expect(octokit.paginate).toHaveBeenCalledTimes(2);
    },
);

it('exposes the actual full PR count from the normalized GitHub response', async () => {
    const { service, octokit, input } = setup();
    octokit.rest.pulls.get.mockResolvedValue({
        data: {
            number: 1,
            title: 'Change',
            body: '',
            changed_files: 2,
            head: { sha: 'head' },
            base: { sha: 'base' },
        },
    });
    expect(await service.getPullRequest(input)).toMatchObject({
        changedFilesCount: 2,
        head: { sha: 'head' },
        base: { sha: 'base' },
    });
});

it('keeps the link GitHub gives for each changed file', async () => {
    const { service, octokit, input } = setup();
    octokit.paginate.mockResolvedValue([
        {
            filename: 'docs/guide.md',
            status: 'modified',
            blob_url: 'https://github.com/acme/api/blob/head/docs/guide.md',
        },
    ]);

    const [file] = await service.getFilesByPullRequestId(input);

    expect(file.blob_url).toBe(
        'https://github.com/acme/api/blob/head/docs/guide.md',
    );
});

// #2671 QA round 3: GitHub sends a mode-only change as `modified` with no
// patch and 0 changes (the files response of the QA PR, verbatim). It and the
// pure rename beside it have no hunk; only a diff withheld for size, which
// still counts its lines, keeps an absent patch.
it('sends an empty patch for a file GitHub lists with no changed line', async () => {
    const { service, octokit, input } = setup();
    octokit.paginate.mockResolvedValue([
        ...githubRenameAndModeOnly,
        {
            filename: 'src/big.ts',
            status: 'modified',
            additions: 4000,
            deletions: 10,
            changes: 4010,
        },
        {
            filename: 'src/user.ts',
            status: 'modified',
            changes: 1,
            patch: '@@ -1 +1 @@\n-a\n+b',
        },
    ]);

    const files = await service.getFilesByPullRequestId(input);

    expect(files.map((f) => [f.filename, f.status, f.patch])).toEqual([
        ['qa2671/Telemetry/SessionTelemetryClient.cs', 'renamed', ''],
        ['qa2671/deploy-kiosk.sh', 'modified', ''],
        ['src/big.ts', 'modified', undefined],
        ['src/user.ts', 'modified', '@@ -1 +1 @@\n-a\n+b'],
    ]);
});
