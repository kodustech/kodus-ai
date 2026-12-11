import { BitbucketDataCenterService } from './bitbucket-data-center.service';

const params = {
    organizationAndTeamData: { organizationId: 'org-1', teamId: 'team-1' },
    repository: { id: 'repo-1', name: 'api' },
    prNumber: 7,
};

const commented = (comment: Record<string, unknown>) => ({
    action: 'COMMENTED',
    comment: {
        text: `comment ${comment.id}`,
        severity: 'NORMAL',
        createdDate: 1_765_000_000_000,
        updatedDate: 1_765_000_000_000,
        author: { name: 'kody', displayName: 'Kody' },
        ...comment,
    },
});

const serviceWith = (values: unknown[]) => {
    const service = Object.create(
        BitbucketDataCenterService.prototype,
    ) as BitbucketDataCenterService;
    const get = jest.fn().mockResolvedValue({ data: { values } });
    for (const [key, value] of Object.entries({
        logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn() },
        getAuthDetails: jest.fn().mockResolvedValue({ username: 'kody' }),
        getRepoConfig: jest
            .fn()
            .mockResolvedValue({ workspaceId: 'PRJ', name: 'api' }),
        getAxiosInstance: () => ({ get }),
    })) {
        Object.defineProperty(service, key, { value, writable: true });
    }
    return service;
};

describe('BitbucketDataCenterService.getPullRequestReviewComments thread status', () => {
    // As Bitbucket Data Center 9.4 reports them: the "Resolve" button on a
    // comment sets `threadResolved` and leaves `state` OPEN; `state` RESOLVED
    // is what Kody writes when it resolves its own comment.
    it.each([
        ['resolved by a person', { state: 'OPEN', threadResolved: true }, true],
        [
            'resolved by Kody',
            { state: 'RESOLVED', threadResolved: false },
            true,
        ],
        [
            'resolved on a server without threadResolved',
            { state: 'RESOLVED' },
            true,
        ],
        ['open', { state: 'OPEN', threadResolved: false }, false],
        ['open on a server without threadResolved', { state: 'OPEN' }, false],
    ])('reads a comment %s as resolved: %s', async (_, flags, resolved) => {
        const service = serviceWith([commented({ id: 1, ...flags })]);

        const [comment] = await service.getPullRequestReviewComments(params);

        expect(comment).toMatchObject({ id: 1, isResolved: resolved });
    });
});
