import { BitbucketDataCenterService } from './bitbucket-data-center.service';

const params = {
    organizationAndTeamData: { organizationId: 'org-1', teamId: 'team-1' },
    repository: { id: 'repo-1', name: 'api' },
    prNumber: 7,
};

const commented = (id: number, text: string) => ({
    action: 'COMMENTED',
    comment: {
        id,
        text,
        severity: 'NORMAL',
        createdDate: 1_765_000_000_000 + id,
        updatedDate: 1_765_000_000_000 + id,
        author: { name: 'kody', displayName: 'Kody' },
    },
});

const serviceWithPages = (pages: { data: unknown }[]) => {
    const service = Object.create(
        BitbucketDataCenterService.prototype,
    ) as BitbucketDataCenterService;
    const logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };
    const get = jest.fn();
    for (const page of pages) get.mockResolvedValueOnce(page);
    for (const [key, value] of Object.entries({
        logger,
        getAuthDetails: jest.fn().mockResolvedValue({ username: 'kody' }),
        getRepoConfig: jest
            .fn()
            .mockResolvedValue({ workspaceId: 'PRJ', name: 'api' }),
        getAxiosInstance: () => ({ get }),
    })) {
        Object.defineProperty(service, key, { value, writable: true });
    }
    return { service, get, logger };
};

describe('BitbucketDataCenterService.getPullRequestReviewComments pages', () => {
    it('follows nextPageStart so a finding on a later page is read', async () => {
        const { service, get, logger } = serviceWithPages([
            {
                data: {
                    values: [commented(1, 'first page comment')],
                    isLastPage: false,
                    nextPageStart: 500,
                },
            },
            {
                data: {
                    values: [commented(2, 'finding past the first page')],
                    isLastPage: true,
                },
            },
        ]);

        const comments = await service.getPullRequestReviewComments(params);

        expect(comments?.map((comment) => comment.id).sort()).toEqual([1, 2]);
        expect(get).toHaveBeenCalledTimes(2);
        expect(get.mock.calls[1][1].params).toMatchObject({
            start: 500,
        });
        expect(logger.warn).not.toHaveBeenCalled();
    });

    it('returns the comments it read and warns when the last page is not reached', async () => {
        const { service, logger } = serviceWithPages([
            { data: { values: [commented(1, 'only page')] } },
        ]);

        const comments = await service.getPullRequestReviewComments(params);

        expect(comments?.map((comment) => comment.id)).toEqual([1]);
        expect(logger.warn).toHaveBeenCalledWith(
            expect.objectContaining({
                metadata: expect.objectContaining({
                    organizationId: 'org-1',
                }),
            }),
        );
    });
});
