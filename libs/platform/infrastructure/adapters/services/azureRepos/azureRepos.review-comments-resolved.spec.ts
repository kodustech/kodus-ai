import { AzureReposService } from './azureRepos.service';

jest.mock('@libs/mcp-server/services/mcp-manager.service', () => ({
    MCPManagerService: jest.fn(),
}));

const params = {
    organizationAndTeamData: { organizationId: 'org-1', teamId: 'team-1' },
    repository: { id: 'repo-1', name: 'api' },
    prNumber: 7,
};

const serviceWith = (threads: unknown[]) => {
    const service = Object.create(
        AzureReposService.prototype,
    ) as AzureReposService;
    Object.assign(service, {
        logger: { warn: jest.fn(), error: jest.fn(), log: jest.fn() },
        getAuthDetails: jest
            .fn()
            .mockResolvedValue({ orgName: 'o', token: 't' }),
        getProjectIdFromRepository: jest.fn().mockResolvedValue('p'),
        azureReposRequestHelper: {
            getPullRequestComments: jest.fn().mockResolvedValue(threads),
        },
    });
    return service;
};

describe('AzureReposService.getPullRequestReviewComments thread status', () => {
    // A person closes a finding in Azure's own words: fixed, closed, won't fix
    // or by design. Only an active or pending thread is still open.
    it.each([
        ['fixed', true],
        ['closed', true],
        ['wontFix', true],
        ['byDesign', true],
        ['active', false],
        ['pending', false],
        [undefined, false],
    ])('reads a %s thread as resolved: %s', async (status, resolved) => {
        const service = serviceWith([
            {
                id: 100,
                status,
                comments: [{ id: 1, content: 'Kody finding' }],
            },
        ]);

        const [comment] = await service.getPullRequestReviewComments(params);

        expect(comment).toMatchObject({
            threadId: '100',
            isResolved: resolved,
        });
    });
});

// Shaped like the IdentityRef Azure puts on a thread comment.
const identity = (name: string, guid: string, descriptor: string) => ({
    displayName: name,
    url: `https://spsprodeus27.vssps.visualstudio.com/_apis/Identities/${guid}`,
    _links: {
        avatar: {
            href: `https://dev.azure.com/acme/_apis/GraphProfile/MemberAvatars/${descriptor}`,
        },
    },
    id: guid,
    uniqueName: `${name}@acme.example`,
    imageUrl: `https://dev.azure.com/acme/_api/_common/identityImage?id=${guid}`,
    descriptor,
});
const kody = identity(
    'kody',
    '11111111-1111-6111-8111-111111111111',
    'aad.a29keQ',
);
const ana = identity('ana', '22222222-2222-6222-8222-222222222222', 'aad.YW5h');
const bruno = identity(
    'bruno',
    '33333333-3333-6333-8333-333333333333',
    'aad.YnJ1bm8',
);
const system = identity(
    'Microsoft.VisualStudio.Services.TFS',
    '00000002-0000-8888-8000-000000000000',
    's2s.MDAwMDAwMDI',
);

const threadComment = (
    id: number,
    author: unknown,
    extra: Record<string, unknown> = {},
) => ({
    id,
    parentCommentId: id === 1 ? 0 : 1,
    author,
    content: `comment ${id}`,
    publishedDate: `2026-12-0${id}T10:00:00.000Z`,
    lastUpdatedDate: `2026-12-0${id}T10:00:00.000Z`,
    lastContentUpdatedDate: `2026-12-0${id}T10:00:00.000Z`,
    commentType: 'text',
    usersLiked: [],
    ...extra,
});

describe('AzureReposService.getPullRequestReviewComments reply authors', () => {
    // Azure records no resolver, so who replied is what a resolution is judged by.
    it('gives every comment of a thread the people who replied after its first one', async () => {
        const service = serviceWith([
            {
                id: 100,
                status: 'fixed',
                threadContext: { filePath: '/src/a.ts' },
                comments: [
                    threadComment(1, kody, {
                        commentType: 'codeChange',
                        content: 'Finding. <!-- kody-codereview -->',
                    }),
                    threadComment(2, ana, { content: 'This is intentional.' }),
                    threadComment(3, kody, {
                        content: 'Understood. <!-- kody-codereview -->',
                    }),
                    threadComment(4, bruno, {
                        content: '',
                        isDeleted: true,
                    }),
                    threadComment(5, system, {
                        commentType: 'system',
                        content: 'ana changed the status to Fixed',
                    }),
                ],
            },
            {
                id: 101,
                status: 'active',
                threadContext: { filePath: '/src/b.ts' },
                comments: [
                    threadComment(1, kody, { commentType: 'codeChange' }),
                ],
            },
        ]);

        const comments = await service.getPullRequestReviewComments(params);

        const thread100 = comments.filter((c) => c.threadId === '100');
        expect(thread100).toHaveLength(5);
        for (const comment of thread100) {
            expect(comment.replyAuthors).toEqual([
                {
                    id: 'aad.YW5h',
                    handle: 'ana@acme.example',
                    aliases: ['22222222-2222-6222-8222-222222222222'],
                },
            ]);
            expect(comment).not.toHaveProperty('resolvedBy');
        }
        // The approval cron keeps only codeChange comments: the finding itself.
        expect(
            thread100.find(
                (c) =>
                    (c as { commentType?: string }).commentType ===
                    'codeChange',
            ),
        ).toMatchObject({
            id: 1,
            replyAuthors: [
                {
                    id: 'aad.YW5h',
                    handle: 'ana@acme.example',
                    aliases: ['22222222-2222-6222-8222-222222222222'],
                },
            ],
        });
        expect(
            comments.find((c) => c.threadId === '101')?.replyAuthors,
        ).toEqual([]);
    });
});
