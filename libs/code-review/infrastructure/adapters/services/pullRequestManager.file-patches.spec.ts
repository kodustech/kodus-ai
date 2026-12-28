import { PullRequestHandlerService } from './pullRequestManager.service';

describe('PullRequestHandlerService.getFilePatchesBetweenCommits', () => {
    const files: Record<string, Record<string, string | null>> = {
        'reviewed-sha': {
            'app/a.rb': 'x = a / b\n',
            'app/gone.rb': 'old\n',
            'app/same.rb': 'same\n',
        },
        'head-sha': {
            'app/a.rb': 'x = b ? a / b : 0\n',
            'app/gone.rb': null,
            'app/same.rb': 'same\n',
        },
    };
    const make = (read: jest.Mock) => {
        const service = new PullRequestHandlerService(
            { getFileContentAtRef: read } as any,
            {} as any,
        );
        (service as any).logger = { warn: jest.fn() };
        return service;
    };
    const params = (filenames: string[]) => ({
        organizationAndTeamData: { organizationId: 'org', teamId: 'team' },
        repository: { id: 'r1', name: 'repo' },
        filenames,
        fromSha: 'reviewed-sha',
        toSha: 'head-sha',
    });

    it('diffs each file as read at both commits, naming the ones the head deleted', async () => {
        const read = jest.fn(async ({ path, ref }) => files[ref][path]);

        const result = await make(read).getFilePatchesBetweenCommits(
            params(['app/a.rb', 'app/gone.rb', 'app/same.rb']),
        );

        expect(result).toEqual({
            files: [
                {
                    filename: 'app/a.rb',
                    patch: '@@ -1,1 +1,1 @@\n-x = a / b\n+x = b ? a / b : 0',
                },
            ],
            removed: ['app/gone.rb'],
            unreadable: [],
        });
        expect(read).toHaveBeenCalledWith(
            expect.objectContaining({ path: 'app/a.rb', ref: 'reviewed-sha' }),
        );
    });

    it('is undefined when the platform cannot read a file at a commit', async () => {
        const read = jest.fn().mockResolvedValue(undefined);

        await expect(
            make(read).getFilePatchesBetweenCommits(params(['app/a.rb'])),
        ).resolves.toBeUndefined();
    });

    it('leaves out a file it could not read, keeping the others', async () => {
        const read = jest.fn(async ({ path, ref }) => {
            if (path === 'app/huge.json') throw new Error('too big');
            return files[ref][path];
        });

        const result = await make(read).getFilePatchesBetweenCommits(
            params(['app/a.rb', 'app/huge.json']),
        );

        expect(result?.files.map((f) => f.filename)).toEqual(['app/a.rb']);
        expect(result?.unreadable).toEqual(['app/huge.json']);
    });

    it('leaves a file unmeasured once the push has spent its diff time', async () => {
        const read = jest.fn(async ({ path, ref }) => files[ref][path]);
        const service = make(read);
        (service as any).PATCH_BUDGET_MS = 0;

        const result = await service.getFilePatchesBetweenCommits(
            params(['app/a.rb', 'app/same.rb']),
        );

        expect(result).toEqual({
            files: [],
            removed: [],
            unreadable: ['app/a.rb', 'app/same.rb'],
        });
    });

    it('names a file absent at both commits as unreadable', async () => {
        const read = jest.fn(async ({ path, ref }) =>
            path === 'app/elsewhere.rb' ? null : files[ref][path],
        );

        const result = await make(read).getFilePatchesBetweenCommits(
            params(['app/a.rb', 'app/elsewhere.rb']),
        );

        expect(result?.unreadable).toEqual(['app/elsewhere.rb']);
        expect(result?.removed).toEqual([]);
    });

    it('passes the repository full name, which names its owner', async () => {
        const read = jest.fn(async ({ path, ref }) => files[ref][path]);

        await make(read).getFilePatchesBetweenCommits({
            ...params(['app/a.rb']),
            repository: { id: 'r1', name: 'repo', fullName: 'acme/repo' },
        });

        expect(read.mock.calls[0][0].repository).toEqual({
            id: 'r1',
            name: 'repo',
            fullName: 'acme/repo',
        });
    });

    it('reads nothing when both commits are the same', async () => {
        const read = jest.fn();

        await make(read).getFilePatchesBetweenCommits({
            ...params(['app/a.rb']),
            toSha: 'reviewed-sha',
        });

        expect(read).not.toHaveBeenCalled();
    });
});
