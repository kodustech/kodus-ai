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

const reviewThread = (
    id: string,
    isResolved: boolean,
    resolvedBy: { login: string; databaseId: number } | null,
) => ({
    id,
    isResolved,
    isOutdated: false,
    resolvedBy,
    comments: {
        nodes: [
            {
                id: `PRRC_${id}`,
                fullDatabaseId: '1001',
                body: 'Consider a guard here.\n\n<!-- kody-codereview -->',
            },
        ],
    },
});

const page = (nodes: unknown[]) => ({
    repository: {
        pullRequest: {
            reviewThreads: {
                nodes,
                pageInfo: { hasNextPage: false, endCursor: null },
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

describe('GithubService.getPullRequestReviewThreads', () => {
    it('says who resolved a thread, by the id the members list gives and the login', async () => {
        const graphql = jest.fn().mockResolvedValue(
            page([
                reviewThread('PRRT_a', true, {
                    login: 'ana-dev',
                    databaseId: 501,
                }),
            ]),
        );

        const [thread] =
            await build(graphql).getPullRequestReviewThreads(params);

        expect(thread).toMatchObject({
            threadId: 'PRRT_a',
            isResolved: true,
            resolvedBy: { id: 501, handle: 'ana-dev' },
        });
        expect(graphql.mock.calls[0][0]).toMatch(
            /resolvedBy\s*{\s*login\s+databaseId\s*}/,
        );
    });

    it('names nobody when the thread is open or GitHub hides the resolver', async () => {
        const graphql = jest
            .fn()
            .mockResolvedValue(
                page([
                    reviewThread('PRRT_open', false, null),
                    reviewThread('PRRT_by_app', true, null),
                ]),
            );

        const threads =
            await build(graphql).getPullRequestReviewThreads(params);

        expect(threads).toHaveLength(2);
        for (const thread of threads ?? []) {
            expect(thread.resolvedBy).toBeUndefined();
        }
        expect(threads?.[1]?.isResolved).toBe(true);
    });
});
