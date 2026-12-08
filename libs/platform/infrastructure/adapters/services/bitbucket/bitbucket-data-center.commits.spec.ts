jest.mock(
    '../../../../../ee/configs/environment/environment',
    () => ({ environment: {} }),
    { virtual: true },
);

import { BitbucketDataCenterService } from './bitbucket-data-center.service';

const organizationAndTeamData = { organizationId: 'org-1', teamId: 'team-1' };

const makeService = (get: jest.Mock) => {
    const service = new BitbucketDataCenterService(
        {} as any,
        {} as any,
        {} as any,
        { get: jest.fn() } as any,
    );
    jest.spyOn(service as any, 'getAuthDetails').mockResolvedValue({});
    jest.spyOn(service as any, 'getRepoConfig').mockResolvedValue({
        id: 'r1',
        name: 'api',
        workspaceId: 'PRJ',
    });
    jest.spyOn(service as any, 'getAxiosInstance').mockReturnValue({ get });
    const logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };
    (service as any).logger = logger;
    return { service, logger };
};

const read = (service: BitbucketDataCenterService) =>
    service.getCommitsForPullRequestForCodeReview({
        organizationAndTeamData,
        repository: { id: 'r1', name: 'api' },
        prNumber: 7,
    });

const httpError = (status: number) =>
    Object.assign(new Error(`Request failed with status code ${status}`), {
        isAxiosError: true,
        config: {},
        request: {},
        response: { status, headers: {} },
    });

describe('BitbucketDataCenterService.getCommitsForPullRequestForCodeReview', () => {
    it('maps the PR commits', async () => {
        const get = jest.fn().mockResolvedValue({
            data: {
                values: [
                    {
                        id: 'sha-1',
                        message: 'first',
                        authorTimestamp: 1_700_000_000_000,
                        author: { name: 'dev', emailAddress: 'dev@x.test' },
                        parents: [{ id: 'sha-0' }],
                    },
                ],
            },
        });
        const { service } = makeService(get);

        const commits = await read(service);

        const at = new Date(1_700_000_000_000).toISOString();
        expect(commits).toEqual([
            {
                sha: 'sha-1',
                message: 'first',
                created_at: at,
                author: {
                    id: 'dev@x.test',
                    username: 'dev',
                    name: 'dev',
                    email: 'dev@x.test',
                    date: at,
                },
                parents: [{ sha: 'sha-0' }],
            },
        ]);
    });

    it.each([401, 403])(
        'rethrows when the server refuses the credential (%s), not "no commits"',
        async (status) => {
            const refusal = httpError(status);
            const { service } = makeService(
                jest.fn().mockRejectedValue(refusal),
            );

            await expect(read(service)).rejects.toBe(refusal);
        },
    );

    it('rethrows a 429', async () => {
        const limited = httpError(429);
        const { service } = makeService(jest.fn().mockRejectedValue(limited));

        await expect(read(service)).rejects.toBe(limited);
    });

    it('rethrows a dropped connection', async () => {
        const dropped = Object.assign(new Error('socket hang up'), {
            code: 'ECONNRESET',
        });
        const { service } = makeService(jest.fn().mockRejectedValue(dropped));

        await expect(read(service)).rejects.toBe(dropped);
    });

    it('still returns null for a 404', async () => {
        const { service } = makeService(
            jest.fn().mockRejectedValue(httpError(404)),
        );

        await expect(read(service)).resolves.toBeNull();
    });

    it('logs the failure with the organization it belongs to', async () => {
        const { service, logger } = makeService(
            jest.fn().mockRejectedValue(httpError(401)),
        );

        await read(service).catch(() => undefined);

        expect(logger.error).toHaveBeenCalledWith(
            expect.objectContaining({
                metadata: expect.objectContaining({
                    organizationAndTeamData,
                    repositoryId: 'r1',
                    prNumber: 7,
                }),
            }),
        );
    });
});
