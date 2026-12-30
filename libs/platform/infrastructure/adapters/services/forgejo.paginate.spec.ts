const repoGetPullRequestFiles = jest.fn();
const repoDownloadPullDiffOrPatch = jest.fn();

jest.mock('@llamaduck/forgejo-ts', () => ({
    ...jest.requireActual('@llamaduck/forgejo-ts'),
    repoGetPullRequestFiles: (...args: unknown[]) =>
        repoGetPullRequestFiles(...args),
    repoDownloadPullDiffOrPatch: (...args: unknown[]) =>
        repoDownloadPullDiffOrPatch(...args),
}));

import { ForgejoService } from './forgejo.service';

/**
 * Forgejo returns `null` for an empty page when the total item count is an
 * exact multiple of `limit` (50), which the generated client deserializes as
 * `{}`. `paginate` must treat non-array page responses as end-of-list instead
 * of throwing `TypeError: items is not iterable`.
 */
describe('ForgejoService.paginate non-array page guard', () => {
    const makeService = () => {
        const service = Object.create(
            ForgejoService.prototype,
        ) as ForgejoService;
        const logger = { warn: jest.fn(), error: jest.fn(), log: jest.fn() };
        Object.defineProperty(service, 'logger', { value: logger });
        jest.spyOn(
            service as unknown as { getAuthDetails: () => Promise<unknown> },
            'getAuthDetails',
        ).mockResolvedValue({ host: 'https://git.test' });
        jest.spyOn(service, 'createForgejoClient').mockReturnValue({} as never);
        return { service, logger };
    };

    beforeEach(() => {
        repoGetPullRequestFiles.mockReset();
        repoDownloadPullDiffOrPatch.mockReset();
        repoDownloadPullDiffOrPatch.mockResolvedValue({ data: '' });
    });

    it('stops pagination cleanly when page 2 returns an empty object {}', async () => {
        const page1Files = Array.from({ length: 50 }, (_, idx) => ({
            filename: `src/file-${idx}.ts`,
            status: 'modified',
        }));
        repoGetPullRequestFiles
            .mockResolvedValueOnce({ data: page1Files })
            .mockResolvedValueOnce({ data: {} });

        const { service, logger } = makeService();

        const files = await service.getFilesByPullRequestId({
            organizationAndTeamData: { organizationId: 'org-1', teamId: 't' },
            repository: { name: 'acme/widget' },
            prNumber: 8225,
        });

        expect(repoGetPullRequestFiles).toHaveBeenCalledTimes(2);
        expect(files).toHaveLength(50);
        expect(files?.[0]?.filename).toBe('src/file-0.ts');
        expect(files?.[49]?.filename).toBe('src/file-49.ts');
        expect(logger.error).not.toHaveBeenCalled();
    });
});
