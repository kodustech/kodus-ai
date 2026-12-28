import { GithubService } from './github.service';

const organizationAndTeamData = { organizationId: 'org-1', teamId: 'team-1' };
const params = {
    organizationAndTeamData,
    repository: { id: '1', name: 'ledger', owner: 'acme' },
    commentId: '900',
    pullRequestNumber: 8,
};
const notFound = () => Object.assign(new Error('Not Found'), { status: 404 });

const conversation = {
    data: {
        id: 900,
        body: 'on the conversation',
        user: { id: 4242, login: 'dev' },
        issue_url: 'https://api.github.com/repos/acme/ledger/issues/8',
    },
};
const onDiff = {
    data: {
        id: 900,
        body: 'on the diff',
        user: { id: 77, login: 'rev' },
        pull_request_url: 'https://api.github.com/repos/acme/ledger/pulls/8',
    },
};

/** The service without its constructor, over a fake Octokit. */
const build = (getComment: jest.Mock, getReviewComment: jest.Mock) => {
    const service = Object.create(GithubService.prototype) as any;
    const octokit = {
        rest: { issues: { getComment }, pulls: { getReviewComment } },
    };
    const values = {
        logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn() },
        getGithubAuthDetails: jest.fn().mockResolvedValue({}),
        instanceOctokit: jest.fn().mockResolvedValue(octokit),
    };
    for (const [key, value] of Object.entries(values)) {
        Object.defineProperty(service, key, { value, writable: true });
    }
    return service as GithubService;
};

const request = { owner: 'acme', repo: 'ledger', comment_id: 900 };

describe('GithubService.readComment', () => {
    it('onDiff true reads the review comment only', async () => {
        const getComment = jest.fn();
        const getReviewComment = jest.fn().mockResolvedValue(onDiff);

        expect(
            await build(getComment, getReviewComment).readComment({
                ...params,
                onDiff: true,
            } as any),
        ).toEqual({
            login: 'rev',
            authorId: '77',
            body: 'on the diff',
            pullRequestNumber: 8,
        });
        expect(getReviewComment).toHaveBeenCalledWith(request);
        expect(getComment).not.toHaveBeenCalled();
    });

    it('onDiff false reads the issue comment only, and a 404 is null', async () => {
        const getComment = jest.fn().mockRejectedValue(notFound());
        const getReviewComment = jest.fn().mockResolvedValue(onDiff);

        expect(
            await build(getComment, getReviewComment).readComment({
                ...params,
                onDiff: false,
            } as any),
        ).toBeNull();
        expect(getComment).toHaveBeenCalledWith(request);
        expect(getReviewComment).not.toHaveBeenCalled();
    });

    it('onDiff false maps the conversation comment', async () => {
        const getComment = jest.fn().mockResolvedValue(conversation);

        expect(
            await build(getComment, jest.fn()).readComment({
                ...params,
                onDiff: false,
            } as any),
        ).toEqual({
            login: 'dev',
            authorId: '4242',
            body: 'on the conversation',
            pullRequestNumber: 8,
        });
    });

    it('onDiff undefined reads the conversation first', async () => {
        const getComment = jest.fn().mockResolvedValue(conversation);
        const getReviewComment = jest.fn();

        expect(
            await build(getComment, getReviewComment).readComment(
                params as any,
            ),
        ).toMatchObject({ body: 'on the conversation', authorId: '4242' });
        expect(getReviewComment).not.toHaveBeenCalled();
    });

    it('onDiff undefined falls back to the review comment on a 404', async () => {
        const getComment = jest.fn().mockRejectedValue(notFound());
        const getReviewComment = jest.fn().mockResolvedValue(onDiff);

        expect(
            await build(getComment, getReviewComment).readComment(
                params as any,
            ),
        ).toEqual({
            login: 'rev',
            authorId: '77',
            body: 'on the diff',
            pullRequestNumber: 8,
        });
        expect(getReviewComment).toHaveBeenCalledWith(request);
    });

    it('onDiff undefined is null when both reads answer 404', async () => {
        const getComment = jest.fn().mockRejectedValue(notFound());
        const getReviewComment = jest.fn().mockRejectedValue(notFound());

        expect(
            await build(getComment, getReviewComment).readComment(
                params as any,
            ),
        ).toBeNull();
    });

    it('onDiff undefined does not fall back on a non-404 failure: undefined', async () => {
        const getComment = jest
            .fn()
            .mockRejectedValue(Object.assign(new Error('x'), { status: 502 }));
        const getReviewComment = jest.fn();

        expect(
            await build(getComment, getReviewComment).readComment(
                params as any,
            ),
        ).toBeUndefined();
        expect(getReviewComment).not.toHaveBeenCalled();
    });
});
