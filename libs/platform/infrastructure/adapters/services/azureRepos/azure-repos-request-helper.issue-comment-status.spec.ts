import { AzureReposRequestHelper } from './azure-repos-request-helper';

describe('AzureReposRequestHelper.createIssueComment — thread status', () => {
    let helper: AzureReposRequestHelper;
    let post: jest.Mock;

    beforeEach(() => {
        helper = new AzureReposRequestHelper();
        post = jest
            .fn()
            .mockResolvedValue({ data: { id: 7, comments: [{ id: 1 }] } });
        jest.spyOn(helper as any, 'azureRequest').mockResolvedValue({ post });
    });

    const base = {
        orgName: 'org',
        token: 'token',
        projectId: 'project',
        repositoryId: 'repo',
        prId: 42,
        comment: 'note',
    };

    it('opens a status note closed, so it holds no comment-resolution policy', async () => {
        await helper.createIssueComment({ ...base, resolved: true });

        expect(post).toHaveBeenCalledWith(
            expect.stringContaining('/pullRequests/42/threads'),
            expect.objectContaining({ status: 'closed' }),
        );
    });

    it('keeps any other comment active', async () => {
        await helper.createIssueComment(base);

        expect(post).toHaveBeenCalledWith(
            expect.any(String),
            expect.objectContaining({ status: 'active' }),
        );
    });
});
