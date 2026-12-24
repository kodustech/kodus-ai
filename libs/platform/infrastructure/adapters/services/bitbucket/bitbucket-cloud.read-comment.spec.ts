import { BitbucketCloudService } from './bitbucket-cloud.service';

const organizationAndTeamData = { organizationId: 'org-1', teamId: 'team-1' };
const params = {
    organizationAndTeamData,
    repository: { id: '{repo-uuid}', name: 'ledger' },
    commentId: '300',
    pullRequestNumber: 7,
};

/** The service without its constructor, with a client whose pullrequests.getComment is `getComment`. */
const build = (getComment: jest.Mock) => {
    const service = Object.create(BitbucketCloudService.prototype) as any;
    const values = {
        logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn() },
        getAuthDetails: jest.fn().mockResolvedValue({ appPassword: 'p' }),
        getWorkspaceFromRepository: jest.fn().mockResolvedValue('{ws-uuid}'),
        instanceBitbucketApi: jest.fn(() => ({
            pullrequests: { getComment },
        })),
    };
    for (const [key, value] of Object.entries(values)) {
        Object.defineProperty(service, key, { value, writable: true });
    }
    return service as BitbucketCloudService;
};

describe('BitbucketCloudService.readComment', () => {
    it('maps a pull request comment, the author uuid without braces', async () => {
        const getComment = jest.fn().mockResolvedValue({
            data: {
                id: 300,
                content: { raw: '@kody proof' },
                user: {
                    nickname: 'dev',
                    uuid: '{0b2c7a1e-1111-2222-3333-444455556666}',
                },
                pullrequest: { id: 7 },
            },
        });

        expect(await build(getComment).readComment(params as any)).toEqual({
            login: 'dev',
            authorId: '0b2c7a1e-1111-2222-3333-444455556666',
            body: '@kody proof',
            pullRequestNumber: 7,
        });
        expect(getComment).toHaveBeenCalledWith({
            comment_id: 300,
            pull_request_id: 7,
            repo_slug: '{repo-uuid}',
            workspace: '{ws-uuid}',
        });
    });

    it('is null for a deleted comment', async () => {
        const getComment = jest.fn().mockResolvedValue({
            data: { id: 300, deleted: true, user: { uuid: '{u}' } },
        });

        expect(await build(getComment).readComment(params as any)).toBeNull();
    });

    it('is null when Bitbucket answers 404', async () => {
        const getComment = jest
            .fn()
            .mockRejectedValue(Object.assign(new Error('nf'), { status: 404 }));

        expect(await build(getComment).readComment(params as any)).toBeNull();
    });

    it('is undefined, never null, when the read fails otherwise', async () => {
        const getComment = jest
            .fn()
            .mockRejectedValue(Object.assign(new Error('x'), { status: 503 }));

        expect(
            await build(getComment).readComment(params as any),
        ).toBeUndefined();
    });
});
