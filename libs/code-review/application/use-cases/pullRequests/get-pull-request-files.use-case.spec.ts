import {
    GatewayTimeoutException,
    ServiceUnavailableException,
} from '@nestjs/common';
import { GetPullRequestFilesUseCase } from './get-pull-request-files.use-case';

const params = {
    organizationId: 'org',
    teamId: 'team',
    repositoryId: 'id',
    repositoryName: 'repo',
    prNumber: 1,
};
function setup() {
    const provider = {
        getRepositories: jest.fn(),
        getFilesByPullRequestId: jest.fn(),
    };
    const stored = {
        findByNumberAndRepositoryId: jest
            .fn()
            .mockResolvedValue({ files: [{ path: 'saved', patch: 'diff' }] }),
    };
    const useCase = new GetPullRequestFilesUseCase(
        provider as any,
        stored as any,
    );
    return { provider, stored, useCase };
}
describe('PR diff deadline', () => {
    beforeEach(() => {
        jest.useFakeTimers();
    });
    afterEach(() => {
        jest.useRealTimers();
    });
    it('reads stored data during the live request and prefers live patches', async () => {
        const { provider, stored, useCase } = setup();
        provider.getFilesByPullRequestId.mockResolvedValue([
            { filename: 'live' },
        ]);
        const result = useCase.execute(params);
        expect(stored.findByNumberAndRepositoryId).toHaveBeenCalledTimes(1);
        expect((await result).files[0].filename).toBe('live');
        expect(provider.getRepositories).not.toHaveBeenCalled();
        expect(jest.getTimerCount()).toBe(0);
    });
    it('uses the snapshot once when rate limited', async () => {
        const { provider, useCase } = setup();
        provider.getFilesByPullRequestId.mockRejectedValue({ status: 429 });
        expect((await useCase.execute(params)).files[0].filename).toBe('saved');
        expect(provider.getFilesByPullRequestId).toHaveBeenCalledTimes(1);
    });
    it('does not start a diff after a late repository lookup', async () => {
        const { provider, useCase } = setup();
        provider.getRepositories.mockImplementation(
            () =>
                new Promise((resolve) =>
                    setTimeout(
                        () => resolve([{ id: 'id', name: 'repo' }]),
                        13000,
                    ),
                ),
        );
        const result = useCase.execute({
            ...params,
            repositoryName: undefined,
        });
        await jest.advanceTimersByTimeAsync(12000);
        expect((await result).files[0].filename).toBe('saved');
        await jest.advanceTimersByTimeAsync(1000);
        expect(provider.getFilesByPullRequestId).not.toHaveBeenCalled();
    });
    it('reports a timeout instead of a clean diff without saved patches', async () => {
        const { provider, stored, useCase } = setup();
        provider.getFilesByPullRequestId.mockReturnValue(new Promise(() => {}));
        stored.findByNumberAndRepositoryId.mockResolvedValue(null);
        const check = expect(useCase.execute(params)).rejects.toBeInstanceOf(
            GatewayTimeoutException,
        );
        await jest.advanceTimersByTimeAsync(12000);
        await check;
    });
    it('returns live files when the snapshot times out', async () => {
        const { provider, stored, useCase } = setup();
        provider.getFilesByPullRequestId.mockResolvedValue([
            { filename: 'live' },
        ]);
        stored.findByNumberAndRepositoryId.mockReturnValue(
            new Promise(() => {}),
        );
        const result = useCase.execute(params);
        await jest.advanceTimersByTimeAsync(12000);
        expect((await result).files.map((file) => file.filename)).toEqual([
            'live',
        ]);
        expect((await result).commitsUnavailable).toBe(true);
    });
    it('marks commits unavailable on a snapshot error while preserving live files', async () => {
        const { provider, stored, useCase } = setup();
        provider.getFilesByPullRequestId.mockResolvedValue([
            { filename: 'live' },
        ]);
        stored.findByNumberAndRepositoryId.mockRejectedValue(
            new Error('storage unavailable'),
        );
        const result = await useCase.execute(params);
        expect(result.files.map((file) => file.filename)).toEqual(['live']);
        expect(result.commitsUnavailable).toBe(true);
    });
    it('marks history unavailable even for an empty live diff', async () => {
        const { provider, stored, useCase } = setup();
        provider.getFilesByPullRequestId.mockResolvedValue([]);
        stored.findByNumberAndRepositoryId.mockRejectedValue(
            new Error('offline'),
        );
        await expect(useCase.execute(params)).resolves.toEqual({
            files: [],
            commits: [],
            commitsUnavailable: true,
        });
    });
    it('distinguishes an unavailable diff from a confirmed empty one', async () => {
        const { provider, stored, useCase } = setup();
        stored.findByNumberAndRepositoryId.mockResolvedValue({
            files: [{ path: 'missing' }],
        });
        provider.getFilesByPullRequestId
            .mockRejectedValueOnce({ status: 429 })
            .mockResolvedValueOnce([]);
        await expect(useCase.execute(params)).rejects.toBeInstanceOf(
            ServiceUnavailableException,
        );
        await expect(useCase.execute(params)).resolves.toEqual({
            files: [],
            commits: [],
        });
    });
});
