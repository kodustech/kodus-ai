const issueGetComment = jest.fn();
const repoListPullReviews = jest.fn();
const repoGetPullReviewComments = jest.fn();

jest.mock('@llamaduck/forgejo-ts', () => ({
    ...jest.requireActual('@llamaduck/forgejo-ts'),
    issueGetComment: (...args: unknown[]) => issueGetComment(...args),
    repoListPullReviews: (...args: unknown[]) => repoListPullReviews(...args),
    repoGetPullReviewComments: (...args: unknown[]) =>
        repoGetPullReviewComments(...args),
}));

import { ForgejoService } from './forgejo.service';

const ok = (data: unknown) => ({ data, response: { status: 200 } });
const failed = (status: number) => ({
    error: { message: 'failed' },
    response: { status, headers: {} },
});

describe('ForgejoService.readComment', () => {
    const params = {
        organizationAndTeamData: { organizationId: 'org-1', teamId: 'team-1' },
        repository: { id: '9', name: 'acme/ledger' },
        commentId: '700',
        pullRequestNumber: 4,
    };

    beforeEach(() => {
        issueGetComment.mockReset();
        repoListPullReviews.mockReset();
        repoGetPullReviewComments.mockReset();
    });

    const makeService = () => {
        const service = Object.create(
            ForgejoService.prototype,
        ) as ForgejoService;
        Object.defineProperty(service, 'logger', {
            value: { warn: jest.fn(), error: jest.fn(), log: jest.fn() },
        });
        jest.spyOn(
            service as unknown as { getAuthDetails: () => Promise<unknown> },
            'getAuthDetails',
        ).mockResolvedValue({ host: 'https://git.test' });
        jest.spyOn(service, 'createForgejoClient').mockReturnValue({} as never);
        return service;
    };

    const inlineFound = () => {
        repoListPullReviews.mockResolvedValue(ok([{ id: 50 }]));
        repoGetPullReviewComments.mockResolvedValue(
            ok([
                { id: 699, body: 'other', user: { id: 2, login: 'x' } },
                { id: 700, body: 'inline', user: { id: 3, login: 'rev' } },
            ]),
        );
    };

    it('maps a conversation comment, the PR number from its pull_request_url', async () => {
        issueGetComment.mockResolvedValue(
            ok({
                id: 700,
                body: '@kody proof',
                user: { id: 15, login: 'dev' },
                pull_request_url: 'https://git.test/acme/ledger/pulls/23',
                issue_url: 'https://git.test/acme/ledger/issues/99',
            }),
        );

        expect(await makeService().readComment(params as any)).toEqual({
            login: 'dev',
            authorId: '15',
            body: '@kody proof',
            pullRequestNumber: 23,
        });
        expect(issueGetComment).toHaveBeenCalledWith(
            expect.objectContaining({
                path: { owner: 'acme', repo: 'ledger', id: 700 },
            }),
        );
        expect(repoListPullReviews).not.toHaveBeenCalled();
    });

    it('takes the PR number from issue_url when there is no pull_request_url', async () => {
        issueGetComment.mockResolvedValue(
            ok({
                id: 700,
                body: 'b',
                user: { id: 15, login: 'dev' },
                issue_url: 'https://git.test/acme/ledger/issues/23',
            }),
        );

        expect(await makeService().readComment(params as any)).toMatchObject({
            pullRequestNumber: 23,
        });
    });

    it.each([204, 404])(
        'on a %s from the issue endpoint, finds the inline comment among the PR reviews',
        async (status) => {
            issueGetComment.mockResolvedValue({
                data: undefined,
                response: { status, headers: {} },
            });
            inlineFound();

            expect(await makeService().readComment(params as any)).toEqual({
                login: 'rev',
                authorId: '3',
                body: 'inline',
                pullRequestNumber: 4,
            });
            expect(repoGetPullReviewComments).toHaveBeenCalledWith(
                expect.objectContaining({
                    path: { owner: 'acme', repo: 'ledger', index: 4, id: 50 },
                }),
            );
        },
    );

    it('is null when neither the issue endpoint nor any review has it', async () => {
        issueGetComment.mockResolvedValue(failed(404));
        repoListPullReviews.mockResolvedValue(ok([{ id: 50 }]));
        repoGetPullReviewComments.mockResolvedValue(
            ok([{ id: 1, body: 'x', user: { id: 1, login: 'x' } }]),
        );

        expect(await makeService().readComment(params as any)).toBeNull();
    });

    it('is undefined, never null, when the issue endpoint fails', async () => {
        issueGetComment.mockResolvedValue(failed(500));

        expect(await makeService().readComment(params as any)).toBeUndefined();
        expect(repoListPullReviews).not.toHaveBeenCalled();
    });

    it('is undefined, never null, when the review listing fails', async () => {
        issueGetComment.mockResolvedValue(failed(404));
        repoListPullReviews.mockResolvedValue(failed(502));

        expect(await makeService().readComment(params as any)).toBeUndefined();
    });

    it('is undefined, never null, when a review comment listing fails', async () => {
        issueGetComment.mockResolvedValue(failed(404));
        repoListPullReviews.mockResolvedValue(ok([{ id: 50 }]));
        repoGetPullReviewComments.mockResolvedValue(failed(403));

        expect(await makeService().readComment(params as any)).toBeUndefined();
    });
});
