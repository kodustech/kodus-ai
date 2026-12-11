import { BitbucketCloudService } from './bitbucket-cloud.service';

describe('BitbucketCloudService — createReviewComment anchor', () => {
    const post = async (lineComment: Record<string, unknown>) => {
        const createComment = jest.fn().mockResolvedValue({ data: { id: 1 } });
        const service = Object.create(
            BitbucketCloudService.prototype,
        ) as BitbucketCloudService;

        Object.defineProperty(service, 'logger', {
            value: { warn: jest.fn(), error: jest.fn(), log: jest.fn() },
        });

        const internals = service as unknown as Record<string, jest.Mock>;
        internals.getAuthDetails = jest.fn().mockResolvedValue({});
        internals.getWorkspaceFromRepository = jest
            .fn()
            .mockResolvedValue('ws');
        internals.formatBodyForBitbucket = jest.fn().mockReturnValue('body');
        internals.instanceBitbucketApi = jest
            .fn()
            .mockReturnValue({ pullrequests: { createComment } });

        await service.createReviewComment({
            organizationAndTeamData: { organizationId: 'o', teamId: 't' },
            repository: { id: 'r' },
            prNumber: 5,
            lineComment,
            commit: { sha: 'head' },
            language: 'en-US',
        });

        return createComment.mock.calls[0][0]._body.inline;
    };

    it('anchors a ranged comment on the last line of the range', async () => {
        const inline = await post({ path: 'a.ts', start_line: 26, line: 27 });

        expect(inline).toEqual({ path: 'a.ts', to: 27 });
    });

    it('keeps a single-line comment on its line', async () => {
        const inline = await post({ path: 'a.ts', line: 25 });

        expect(inline).toEqual({ path: 'a.ts', to: 25 });
    });
});
