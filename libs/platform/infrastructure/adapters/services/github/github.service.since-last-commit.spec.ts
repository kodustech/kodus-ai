jest.mock(
    '../../../../../ee/configs/environment/environment',
    () => ({ environment: {} }),
    { virtual: true },
);

import { ConfigService } from '@nestjs/config';

import { GithubService } from './github.service';

/**
 * #2268: compare lists at most 300 files and cannot page them, so after the
 * base branch is merged into the PR the PR's own files can be cut off.
 */
describe('GithubService.getChangedFilesSinceLastCommit', () => {
    const file = (filename: string) => ({
        filename,
        status: 'modified',
        additions: 1,
        deletions: 1,
        changes: 2,
        patch: '@@ -1 +1 @@\n-a\n+b',
    });

    const makeService = (
        compareFiles: ReturnType<typeof file>[],
        prFiles: Array<{ filename: string; patch?: string }> = [
            { filename: 'zz/own.ts' },
        ],
        reviewedFiles: Array<{ filename: string; patch?: string }> = [],
    ) => {
        const service = new GithubService(
            { findOne: jest.fn() } as any,
            {} as any,
            { createOrUpdateConfig: jest.fn() } as any,
            {
                getFromCache: jest.fn().mockResolvedValue(null),
                addToCache: jest.fn(),
            } as any,
            { get: jest.fn() } as unknown as ConfigService,
        );
        const listCommits = jest.fn();
        const listFiles = jest.fn();
        const paginate = jest.fn(async (endpoint: jest.Mock) =>
            endpoint === listCommits
                ? [
                      {
                          sha: 'reviewed-sha',
                          commit: { author: { date: '2026-01-01' } },
                      },
                      {
                          sha: 'head-sha',
                          commit: { author: { date: '2026-01-02' } },
                      },
                  ]
                : prFiles,
        );
        const compareCommitsWithBasehead = jest.fn(
            async ({ basehead }: { basehead: string }) => ({
                data: {
                    files: basehead.startsWith('main...')
                        ? reviewedFiles
                        : compareFiles,
                },
            }),
        );
        const get = jest
            .fn()
            .mockResolvedValue({ data: { base: { ref: 'main' } } });
        jest.spyOn(service as any, 'getGithubAuthDetails').mockResolvedValue({
            org: 'acme',
        });
        jest.spyOn(service as any, 'instanceOctokit').mockResolvedValue({
            paginate,
            pulls: { listCommits, listFiles, get },
            repos: { compareCommitsWithBasehead },
        });
        const logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };
        (service as any).logger = logger;
        return { service, logger, compareCommitsWithBasehead, get };
    };

    const read = (
        service: GithubService,
        keepRemovedFiles?: boolean,
        includeAllCompareHunks?: boolean,
    ) =>
        service.getChangedFilesSinceLastCommit({
            organizationAndTeamData: { organizationId: 'org-1', teamId: 't' },
            repository: { id: '1', name: 'repo' },
            prNumber: 7,
            lastCommit: { sha: 'reviewed-sha' },
            ...(keepRemovedFiles ? { keepRemovedFiles } : {}),
            ...(includeAllCompareHunks ? { includeAllCompareHunks } : {}),
        });

    it('keeps the compare files that belong to the PR', async () => {
        const { service, compareCommitsWithBasehead } = makeService([
            file('merged/a.ts'),
            file('zz/own.ts'),
        ]);

        const files = await read(service);

        // From the last reviewed commit to the PR head, not the base branch.
        expect(compareCommitsWithBasehead).toHaveBeenCalledWith({
            owner: 'acme',
            repo: 'repo',
            basehead: 'reviewed-sha...head-sha',
        });

        expect(files.map((f: { filename: string }) => f.filename)).toEqual([
            'zz/own.ts',
        ]);
    });

    it('returns [] when no compare file belongs to the PR', async () => {
        const { service } = makeService([file('merged/a.ts')]);

        await expect(read(service)).resolves.toEqual([]);
    });

    it('returns null when compare hits its 300-file cap', async () => {
        const merged = Array.from({ length: 300 }, (_, i) =>
            file(`merged/f${i}.ts`),
        );
        const { service, logger } = makeService(merged);

        await expect(read(service)).resolves.toBeNull();
        expect(logger.warn).toHaveBeenCalledWith(
            expect.objectContaining({
                metadata: expect.objectContaining({
                    reason: 'compare_file_cap',
                }),
            }),
        );
    });

    // A file the PR added and a later push deleted: the PR's file list no
    // longer names it, but the diff since the review shows it removed.
    describe('a file deleted since the review that the PR no longer lists', () => {
        const gone = { ...file('src/new-in-pr.ts'), status: 'removed' };

        it('is kept, as removed, when the caller asks for removed files', async () => {
            const { service } = makeService([gone, file('zz/own.ts')]);

            const files = await read(service, true);

            expect(
                files.map((f: { filename: string; status: string }) => [
                    f.filename,
                    f.status,
                ]),
            ).toEqual([
                ['src/new-in-pr.ts', 'removed'],
                ['zz/own.ts', 'modified'],
            ]);
        });

        it('is left out otherwise, with the other files of a merge', async () => {
            const { service } = makeService([
                gone,
                file('merged/a.ts'),
                file('zz/own.ts'),
            ]);

            const files = await read(service);

            expect(files.map((f: { filename: string }) => f.filename)).toEqual([
                'zz/own.ts',
            ]);
        });

        it('keeps only removed files outside the PR, not the other files of a merge', async () => {
            const { service } = makeService([gone, file('merged/a.ts')]);

            const files = await read(service, true);

            expect(files.map((f: { filename: string }) => f.filename)).toEqual([
                'src/new-in-pr.ts',
            ]);
        });
    });

    // A merge of the base branch sits in the A...head range, so the compare
    // patch also carries the base branch's hunks. Only the PR's own lines can
    // receive a line comment; GitHub answers 422 for the others (#2838).
    describe('a compare patch that also carries merged-in hunks', () => {
        const owned =
            '@@ -1,2 +1,3 @@\n context\n+added by the pull request\n context';
        const merged =
            '@@ -460,3 +460,7 @@\n context\n+came in with the merge\n context';

        it('keeps the hunks the pull request owns', async () => {
            const { service } = makeService(
                [{ ...file('zz/own.ts'), patch: `${owned}\n${merged}` }],
                [{ filename: 'zz/own.ts', patch: owned }],
            );

            const files = await read(service);

            expect(files[0].patch).toBe(owned);
        });

        it('drops a file whose change came only from the merge', async () => {
            const { service } = makeService(
                [{ ...file('zz/own.ts'), patch: merged }],
                [{ filename: 'zz/own.ts', patch: owned }],
            );

            await expect(read(service)).resolves.toEqual([]);
        });

        // The base branch changed a line inside the context of the PR's hunk:
        // the PR diff shows it unchanged, so it is not reviewed as a change.
        it('reads a merged-in line inside a PR hunk as context', async () => {
            const pr =
                '@@ -1,3 +1,4 @@\n a\n+added by the pull request\n b\n c';
            const compare =
                '@@ -1,3 +1,4 @@\n a\n+added by the pull request\n-old b\n+b\n c';
            const { service } = makeService(
                [{ ...file('zz/own.ts'), patch: compare }],
                [{ filename: 'zz/own.ts', patch: pr }],
            );

            const files = await read(service);

            expect(files[0].patch).toBe(
                '@@ -1,3 +1,4 @@\n a\n+added by the pull request\n b\n c',
            );
        });

        // The push reworks a line the PR had added at the reviewed commit:
        // the PR diff no longer deletes it, the PR diff at that commit adds it.
        it('keeps a reworked PR line, read from the PR patch at the reviewed commit', async () => {
            const compare = '@@ -1,3 +1,3 @@\n a\n-X\n+Y\n b';
            const { service, compareCommitsWithBasehead } = makeService(
                [{ ...file('zz/own.ts'), patch: compare }],
                [
                    {
                        filename: 'zz/own.ts',
                        patch: '@@ -1,3 +1,3 @@\n a\n-line\n+Y\n b',
                    },
                ],
                [
                    {
                        filename: 'zz/own.ts',
                        patch: '@@ -1,3 +1,3 @@\n a\n-line\n+X\n b',
                    },
                ],
            );

            const files = await read(service);

            expect(compareCommitsWithBasehead).toHaveBeenCalledWith({
                owner: 'acme',
                repo: 'repo',
                basehead: 'main...reviewed-sha',
            });
            expect(files[0].patch).toBe(compare);
        });

        it('rethrows a rate limit while reading the PR patch at the reviewed commit', async () => {
            const { service, get } = makeService(
                [
                    {
                        ...file('zz/own.ts'),
                        patch: '@@ -1,3 +1,3 @@\n a\n-X\n+Y\n b',
                    },
                ],
                [
                    {
                        filename: 'zz/own.ts',
                        patch: '@@ -1,3 +1,3 @@\n a\n-line\n+Y\n b',
                    },
                ],
            );
            const rateLimited = Object.assign(new Error('rate limited'), {
                status: 429,
            });
            get.mockRejectedValue(rateLimited);

            await expect(read(service)).rejects.toBe(rateLimited);
        });

        it('drops the reworked line when the PR patch at the reviewed commit cannot be read', async () => {
            const { service, get, logger } = makeService(
                [
                    {
                        ...file('zz/own.ts'),
                        patch: '@@ -1,3 +1,3 @@\n a\n-X\n+Y\n b',
                    },
                ],
                [
                    {
                        filename: 'zz/own.ts',
                        patch: '@@ -1,3 +1,3 @@\n a\n-line\n+Y\n b',
                    },
                ],
            );
            get.mockRejectedValue(new Error('boom'));

            const files = await read(service);

            expect(files[0].patch).toBe('@@ -1,2 +1,3 @@\n a\n+Y\n b');
            expect(logger.warn).toHaveBeenCalledWith(
                expect.objectContaining({
                    metadata: expect.objectContaining({
                        organizationId: 'org-1',
                        teamId: 't',
                    }),
                }),
            );
        });

        // A revert of a reviewed change back to base is no longer in the PR
        // diff, but the implementation check has to see it (#2838).
        it('keeps a hunk outside the PR diff when the caller tracks reverts', async () => {
            const { service } = makeService(
                [{ ...file('zz/own.ts'), patch: merged }],
                [{ filename: 'zz/own.ts', patch: owned }],
            );

            const files = await read(service, false, true);

            expect(files).toHaveLength(1);
            expect(files[0].patch).toBe(merged);
        });
    });
});
