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
function setup(
    selections: Array<{ connection: string; repositories: object[] }> = [
        { connection: 'conn-1', repositories: [{ id: 'id', name: 'repo' }] },
    ],
) {
    const provider = {
        getRepositories: jest.fn(),
        getFilesByPullRequestId: jest.fn(),
    };
    const selection = {
        findAllOfTeamByConfigKey: jest.fn(async () =>
            selections.map((entry) => ({
                integration: { uuid: entry.connection },
                configValue: entry.repositories,
            })),
        ),
    };
    const stored = {
        findByNumberAndRepositoryId: jest
            .fn()
            .mockResolvedValue({ files: [{ path: 'saved', patch: 'diff' }] }),
    };
    const useCase = new GetPullRequestFilesUseCase(
        provider as any,
        stored as any,
        selection as any,
    );
    return { provider, stored, selection, useCase };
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
        const { provider, selection, useCase } = setup();
        selection.findAllOfTeamByConfigKey.mockImplementation(
            () =>
                new Promise((resolve) =>
                    setTimeout(
                        () =>
                            resolve([
                                {
                                    integration: { uuid: 'conn-1' },
                                    configValue: [{ id: 'id', name: 'repo' }],
                                },
                            ]),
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

describe('the repository a PR diff is read from', () => {
    it('is the one selected with the id, on its connection, whatever name the request carries', async () => {
        const { provider, useCase } = setup([
            { connection: 'conn-1', repositories: [{ id: 'x', name: 'a' }] },
            {
                connection: 'conn-2',
                repositories: [{ id: 'id', name: 'group/repo' }],
            },
        ]);
        provider.getFilesByPullRequestId.mockResolvedValue([
            { filename: 'live' },
        ]);

        await useCase.execute({ ...params, repositoryName: 'another' });

        expect(provider.getFilesByPullRequestId).toHaveBeenCalledTimes(1);
        expect(provider.getFilesByPullRequestId).toHaveBeenCalledWith({
            organizationAndTeamData: {
                organizationId: 'org',
                teamId: 'team',
                integrationId: 'conn-2',
            },
            repository: { id: 'id', name: 'group/repo' },
            prNumber: 1,
        });
        expect(provider.getRepositories).not.toHaveBeenCalled();
    });

    it('is not asked of the provider when the workspace did not select it: the stored snapshot answers', async () => {
        const { provider, useCase } = setup([
            {
                connection: 'conn-1',
                repositories: [{ id: 'selected', name: 'repo' }],
            },
        ]);
        provider.getFilesByPullRequestId.mockResolvedValue([
            { filename: 'live' },
        ]);

        const result = await useCase.execute(params);

        expect(provider.getFilesByPullRequestId).not.toHaveBeenCalled();
        expect(result.files.map((file) => file.filename)).toEqual(['saved']);
    });

    it('answers unavailable for a repository neither selected nor stored', async () => {
        const { provider, stored, useCase } = setup([]);
        stored.findByNumberAndRepositoryId.mockResolvedValue(null);

        await expect(useCase.execute(params)).rejects.toBeInstanceOf(
            ServiceUnavailableException,
        );
        expect(provider.getFilesByPullRequestId).not.toHaveBeenCalled();
    });

    it('is not asked of the provider when two connections select a repository with the id', async () => {
        const { provider, useCase } = setup([
            {
                connection: 'conn-1',
                repositories: [{ id: 'id', name: 'repo' }],
            },
            { connection: 'conn-2', repositories: [{ id: 'id', name: 'api' }] },
        ]);

        const result = await useCase.execute({
            ...params,
            repositoryName: 'api',
        });

        expect(provider.getFilesByPullRequestId).not.toHaveBeenCalled();
        expect(result.files.map((file) => file.filename)).toEqual(['saved']);
    });
});
