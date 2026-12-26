import { BitbucketDataCenterService } from './bitbucket-data-center.service';

const params = {
    organizationAndTeamData: { organizationId: 'org-1', teamId: 'team-1' },
    repository: { id: 'repo-1', name: 'api' },
    prNumber: 7,
    commentId: 2,
};

const serviceWithComment = (comment: Record<string, unknown>) => {
    const service = Object.create(
        BitbucketDataCenterService.prototype,
    ) as BitbucketDataCenterService;
    const get = jest.fn().mockResolvedValue({ data: comment });
    const put = jest.fn().mockResolvedValue({
        data: { id: params.commentId },
    });
    for (const [key, value] of Object.entries({
        logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn() },
        getAuthDetails: jest.fn().mockResolvedValue({ username: 'kody' }),
        getRepoConfig: jest
            .fn()
            .mockResolvedValue({ workspaceId: 'PRJ', name: 'api' }),
        getAxiosInstance: () => ({ get, put }),
    })) {
        Object.defineProperty(service, key, { value, writable: true });
    }
    return { service, put };
};

describe('BitbucketDataCenterService.markReviewCommentAsResolved', () => {
    it('sets threadResolved so the pull request UI shows the comment resolved', async () => {
        const { service, put } = serviceWithComment({
            id: 2,
            state: 'OPEN',
            threadResolved: false,
            version: 3,
        });

        await service.markReviewCommentAsResolved(params);

        expect(put).toHaveBeenCalledWith(
            '/projects/PRJ/repos/api/pull-requests/7/comments/2',
            { state: 'RESOLVED', threadResolved: true, version: 3 },
        );
    });

    it('keeps the state-only update on a server that does not report threadResolved', async () => {
        const { service, put } = serviceWithComment({
            id: 2,
            state: 'OPEN',
            version: 3,
        });

        await service.markReviewCommentAsResolved(params);

        expect(put).toHaveBeenCalledWith(
            '/projects/PRJ/repos/api/pull-requests/7/comments/2',
            { state: 'RESOLVED', version: 3 },
        );
    });
});
