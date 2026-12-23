import { AuthMode } from '@libs/platform/domain/platformIntegrations/enums/codeManagement/authMode.enum';

import { GithubService } from './github.service';

jest.mock('@libs/mcp-server/services/mcp-manager.service', () => ({
    MCPManagerService: jest.fn(),
}));

const params = {
    organizationAndTeamData: { organizationId: 'org-1', teamId: 'team-1' },
    repository: { id: '42', name: 'api' },
    prNumber: 7,
};

const thread = (fullDatabaseId: string | null, totalCount: number) => ({
    comments: {
        totalCount,
        nodes: fullDatabaseId ? [{ fullDatabaseId }] : [],
    },
});

// GitHub's Actor: `databaseId` only comes back for the types the query spreads.
type Author = { login: string; databaseId?: number } | null;

const comment = (fullDatabaseId: string, body: string, author: Author) => ({
    fullDatabaseId,
    body,
    author,
});

const threadWith = (...nodes: ReturnType<typeof comment>[]) => ({
    comments: { totalCount: nodes.length, nodes },
});

const kodyBot: Author = { login: 'kodus-test-app', databaseId: 9001 };
const KODY_ROOT = 'Consider a guard here.\n\n<!-- kody-codereview -->';

const page = (nodes: unknown[], endCursor: string | null) => ({
    repository: {
        pullRequest: {
            reviewThreads: {
                nodes,
                pageInfo: { hasNextPage: !!endCursor, endCursor },
            },
        },
    },
});

function build(graphql: jest.Mock) {
    const service = Object.create(GithubService.prototype) as GithubService;
    Object.assign(service, {
        logger: { warn: jest.fn(), error: jest.fn(), log: jest.fn() },
        getGithubAuthDetails: jest.fn().mockResolvedValue({
            authMode: AuthMode.OAUTH,
            org: 'acme',
        }),
        instanceGraphQL: jest.fn().mockResolvedValue(graphql),
    });
    return service;
}

describe('GithubService.getAnsweredReviewThreads', () => {
    it("keys answered threads by the root's REST id, across pages", async () => {
        const graphql = jest
            .fn()
            .mockResolvedValueOnce(
                page([thread('1001', 2), thread('1002', 1)], 'c1'),
            )
            .mockResolvedValueOnce(page([thread('1003', 5)], null));

        await expect(
            build(graphql).getAnsweredReviewThreads(params),
        ).resolves.toEqual(
            new Map([
                ['1001', []],
                ['1003', []],
            ]),
        );
        expect(graphql).toHaveBeenCalledTimes(2);
        expect(graphql.mock.calls[1][1]).toMatchObject({
            owner: 'acme',
            name: 'api',
            number: 7,
            cursor: 'c1',
        });
    });

    it('asks only for the root id and the count unless authors are wanted', async () => {
        const graphql = jest
            .fn()
            .mockResolvedValue(page([thread('1001', 2)], null));

        await build(graphql).getAnsweredReviewThreads({
            ...params,
            withReplyAuthors: false,
        });

        const query: string = graphql.mock.calls[0][0];
        expect(query).toContain('comments(first: 1)');
        expect(query).not.toContain('author');
        expect(query).not.toContain('body');
    });

    it('names who replied, by the id the members list gives and the login', async () => {
        const graphql = jest.fn().mockResolvedValue(
            page(
                [
                    threadWith(
                        comment('1001', KODY_ROOT, kodyBot),
                        comment('1101', 'This is on purpose.', {
                            login: 'ana-dev',
                            databaseId: 501,
                        }),
                        comment(
                            '1102',
                            'Understood, keeping it.\n\n<!-- kody-codereview -->',
                            kodyBot,
                        ),
                        // A deleted account replies as the ghost: no author.
                        comment('1103', 'agreed', null),
                    ),
                    threadWith(comment('1002', KODY_ROOT, kodyBot)),
                ],
                null,
            ),
        );

        const answered = await build(graphql).getAnsweredReviewThreads({
            ...params,
            withReplyAuthors: true,
        });

        expect(answered).toEqual(
            new Map([['1001', [{ id: 501, handle: 'ana-dev' }]]]),
        );
        const query: string = graphql.mock.calls[0][0];
        expect(query).toContain('author');
        expect(query).toContain('... on User { databaseId }');
        expect(query).toContain('... on Bot { databaseId }');
    });

    it('keeps an author whose type carries no id, by login', async () => {
        const graphql = jest.fn().mockResolvedValue(
            page(
                [
                    threadWith(
                        comment('1001', KODY_ROOT, kodyBot),
                        comment('1101', 'imported reply', {
                            login: 'old-mannequin',
                        }),
                    ),
                ],
                null,
            ),
        );

        const answered = await build(graphql).getAnsweredReviewThreads({
            ...params,
            withReplyAuthors: true,
        });

        expect(answered?.get('1001')).toEqual([
            { id: undefined, handle: 'old-mannequin' },
        ]);
    });

    it('stops when a page reports more without a cursor', async () => {
        const graphql = jest.fn().mockResolvedValue({
            repository: {
                pullRequest: {
                    reviewThreads: {
                        nodes: [thread('1001', 2)],
                        pageInfo: { hasNextPage: true, endCursor: null },
                    },
                },
            },
        });

        await expect(
            build(graphql).getAnsweredReviewThreads(params),
        ).resolves.toEqual(new Map([['1001', []]]));
        expect(graphql).toHaveBeenCalledTimes(1);
    });

    it('matches a numeric suggestion.comment.id once stringified', async () => {
        const graphql = jest
            .fn()
            .mockResolvedValue(page([thread('2147483648123', 2)], null));

        const answered = await build(graphql).getAnsweredReviewThreads(params);

        expect(answered?.has(String(2147483648123))).toBe(true);
    });

    it('returns null when GitHub cannot be read', async () => {
        const service = build(jest.fn().mockRejectedValue(new Error('502')));

        await expect(
            service.getAnsweredReviewThreads(params),
        ).resolves.toBeNull();
        expect((service as any).logger.warn).toHaveBeenCalledWith(
            expect.objectContaining({
                metadata: expect.objectContaining({
                    organizationId: 'org-1',
                    teamId: 'team-1',
                }),
            }),
        );
    });
});
