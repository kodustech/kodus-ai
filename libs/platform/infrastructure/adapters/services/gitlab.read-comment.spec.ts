import { GitlabService } from './gitlab.service';

const organizationAndTeamData = { organizationId: 'org-1', teamId: 'team-1' };
const params = {
    organizationAndTeamData,
    repository: { id: '77', name: 'ledger' },
    commentId: '501',
    pullRequestNumber: 12,
};

/** The service without its constructor, with a GitLab client whose MergeRequestNotes.show is `show`. */
const build = (show: jest.Mock) => {
    const service = Object.create(GitlabService.prototype) as any;
    const values = {
        logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn() },
        getAuthDetails: jest.fn().mockResolvedValue({ accessToken: 't' }),
        instanceGitlabApi: jest.fn(() => ({ MergeRequestNotes: { show } })),
    };
    for (const [key, value] of Object.entries(values)) {
        Object.defineProperty(service, key, { value, writable: true });
    }
    return service as GitlabService;
};

describe('GitlabService.readComment', () => {
    it('maps a merge request note to the stored comment', async () => {
        const show = jest.fn().mockResolvedValue({
            id: 501,
            noteable_type: 'MergeRequest',
            noteable_iid: 12,
            body: '@kody proof',
            author: { id: 9001, username: 'dev' },
        });

        expect(await build(show).readComment(params as any)).toEqual({
            login: 'dev',
            authorId: '9001',
            body: '@kody proof',
            pullRequestNumber: 12,
        });
        expect(show).toHaveBeenCalledWith('77', 12, 501);
    });

    it('is null for a note that is not on a merge request', async () => {
        const show = jest.fn().mockResolvedValue({
            id: 501,
            noteable_type: 'Issue',
            noteable_iid: 12,
            body: 'x',
            author: { id: 1, username: 'dev' },
        });

        expect(await build(show).readComment(params as any)).toBeNull();
    });

    it('is null when GitLab answers 404', async () => {
        const show = jest
            .fn()
            .mockRejectedValue(
                Object.assign(new Error('Not Found'), {
                    cause: { response: { status: 404 } },
                }),
            );

        expect(await build(show).readComment(params as any)).toBeNull();
    });

    it('is undefined, never null, when the read fails otherwise', async () => {
        const show = jest
            .fn()
            .mockRejectedValue(
                Object.assign(new Error('boom'), {
                    cause: { response: { status: 500 } },
                }),
            );

        expect(await build(show).readComment(params as any)).toBeUndefined();
    });
});
