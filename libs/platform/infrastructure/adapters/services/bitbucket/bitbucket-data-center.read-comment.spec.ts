import { BitbucketDataCenterService } from './bitbucket-data-center.service';

const organizationAndTeamData = { organizationId: 'org-1', teamId: 'team-1' };
const params = {
    organizationAndTeamData,
    repository: { id: '42', name: 'ledger' },
    commentId: '88',
    pullRequestNumber: 5,
};

/** The service without its constructor: only what a test hands it. */
const build = (get: jest.Mock) => {
    const service = Object.create(BitbucketDataCenterService.prototype) as any;
    const values = {
        logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn() },
        getAuthDetails: jest.fn().mockResolvedValue({ host: 'h' }),
        getRepoConfig: jest
            .fn()
            .mockResolvedValue({ workspaceId: 'PROJ', name: 'ledger' }),
        getAxiosInstance: () => ({ get }),
    };
    for (const [key, value] of Object.entries(values)) {
        Object.defineProperty(service, key, { value, writable: true });
    }
    return service as BitbucketDataCenterService;
};

describe('BitbucketDataCenterService.readComment', () => {
    it('maps a pull request comment: login is the author name, authorId its numeric id', async () => {
        const get = jest.fn().mockResolvedValue({
            data: {
                id: 88,
                text: '@kody proof',
                author: { id: 1234, name: 'dev', slug: 'dev' },
            },
        });

        expect(await build(get).readComment(params as any)).toEqual({
            login: 'dev',
            authorId: '1234',
            body: '@kody proof',
            pullRequestNumber: 5,
        });
        expect(get).toHaveBeenCalledWith(
            '/projects/PROJ/repos/ledger/pull-requests/5/comments/88',
        );
    });

    it('is null when Data Center answers 404', async () => {
        const get = jest
            .fn()
            .mockRejectedValue({ response: { status: 404 }, message: 'nf' });

        expect(await build(get).readComment(params as any)).toBeNull();
    });

    it('is undefined, never null, when the read fails otherwise', async () => {
        const get = jest
            .fn()
            .mockRejectedValue({ response: { status: 500 }, message: 'x' });

        expect(await build(get).readComment(params as any)).toBeUndefined();
    });
});
