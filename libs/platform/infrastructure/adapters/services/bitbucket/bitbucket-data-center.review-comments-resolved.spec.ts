import { formatBitbucketPromptReply } from '@libs/common/utils/codeManagement/bitbucket-suggestion-comment';

import { BitbucketDataCenterService } from './bitbucket-data-center.service';

const params = {
    organizationAndTeamData: { organizationId: 'org-1', teamId: 'team-1' },
    repository: { id: 'repo-1', name: 'api' },
    prNumber: 7,
};

const commented = (comment: Record<string, unknown>) => ({
    action: 'COMMENTED',
    commentAction: 'ADDED',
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

describe('BitbucketDataCenterService.getPullRequestReviewComments people', () => {
    // As Data Center returns a user: `name` is the username its member list
    // is keyed by, `slug` its URL form, `id` a number.
    const user = (id: number, name: string) => ({
        name,
        emailAddress: `${name.toLowerCase()}@example.com`,
        id,
        displayName: name,
        active: true,
        slug: name.toLowerCase(),
        type: 'NORMAL',
    });
    const ana = user(102, 'Ana.Example');
    const bruno = user(103, 'Bruno.Example');

    it('names who resolved the thread, by username', async () => {
        const service = serviceWith([
            commented({
                id: 1,
                state: 'OPEN',
                threadResolved: true,
                threadResolvedDate: 1_765_000_100_000,
                threadResolver: ana,
            }),
        ]);

        const [comment] = await service.getPullRequestReviewComments(params);

        expect(comment.resolvedBy).toEqual({
            id: 'Ana.Example',
            handle: 'Ana.Example',
        });
    });

    it.each([
        ['resolved with no resolver given', { threadResolved: true }],
        [
            'open again, with a stale resolver',
            { state: 'OPEN', threadResolved: false, threadResolver: ana },
        ],
    ])('names nobody when the thread is %s', async (_, flags) => {
        const service = serviceWith([commented({ id: 1, ...flags })]);

        const [comment] = await service.getPullRequestReviewComments(params);

        expect(comment.resolvedBy).toBeUndefined();
    });

    it('lists who replied at any depth, leaving Kody out', async () => {
        const service = serviceWith([
            commented({
                id: 1,
                text: '`kody|code-review` finding',
                comments: [
                    {
                        id: 2,
                        text: formatBitbucketPromptReply('fix it'),
                        author: { name: 'kody', displayName: 'Kody' },
                        comments: [{ id: 3, text: 'intentional', author: ana }],
                    },
                    {
                        id: 4,
                        text: '`kody|code-review` Understood.',
                        author: { name: 'kody', displayName: 'Kody' },
                    },
                    { id: 5, text: 'agreed', author: bruno },
                ],
            }),
            commented({ id: 6, text: '`kody|code-review` unanswered' }),
        ]);

        const comments = await service.getPullRequestReviewComments(params);
        const byId = new Map(comments.map((c) => [c.id, c]));

        expect(byId.get(1).replyAuthors).toEqual([
            { id: 'Ana.Example', handle: 'Ana.Example' },
            { id: 'Bruno.Example', handle: 'Bruno.Example' },
        ]);
        expect(byId.get(6).replyAuthors).toEqual([]);
    });
});
