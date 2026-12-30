import { AzureReposService } from './azureRepos.service';

jest.mock('@libs/mcp-server/services/mcp-manager.service', () => ({
    MCPManagerService: jest.fn(),
}));

const params = {
    organizationAndTeamData: { organizationId: 'org-1', teamId: 'team-1' },
    repository: { id: 'repo-1', name: 'api' },
    prNumber: 7,
};

const comment = (id: number, extra: Record<string, unknown> = {}) => ({
    id,
    content: `comment ${id}`,
    commentType: 'text',
    ...extra,
});
const fileContext = { filePath: '/src/a.ts' };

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

describe('AzureReposService.getAnsweredReviewThreads', () => {
    it('keys answered file threads by thread id and skips PR-level, system and deleted replies, even under a deleted root', async () => {
        const threads = [
            {
                id: 100,
                threadContext: fileContext,
                comments: [comment(1), comment(2)],
            },
            { id: 101, threadContext: fileContext, comments: [comment(1)] },
            {
                id: 102,
                threadContext: fileContext,
                comments: [comment(1), comment(2, { commentType: 'system' })],
            },
            {
                id: 103,
                threadContext: fileContext,
                comments: [comment(1), comment(2, { isDeleted: true })],
            },
            {
                id: 105,
                threadContext: fileContext,
                comments: [comment(1, { isDeleted: true }), comment(2)],
            },
            {
                id: 104,
                threadContext: null,
                comments: [comment(1), comment(2)],
            },
        ];
        await expect(
            serviceWith(threads).getAnsweredReviewThreads(params),
        ).resolves.toEqual(
            new Map([
                ['100', []],
                ['105', []],
            ]),
        );
    });

    // The members list gives Azure people by Graph descriptor, not by the
    // identity GUID the comment's `id` carries.
    it('names who replied by descriptor and unique name, leaving Kody out', async () => {
        const answered = await serviceWith([
            {
                id: 100,
                threadContext: fileContext,
                comments: [
                    comment(1, { author: kody, commentType: 'codeChange' }),
                    comment(2, {
                        author: ana,
                        content: 'This is intentional.',
                    }),
                    comment(3, {
                        author: kody,
                        content: 'Understood. <!-- kody-codereview -->',
                    }),
                ],
            },
        ]).getAnsweredReviewThreads(params);

        expect(answered?.get('100')).toEqual([
            {
                id: 'aad.YW5h',
                handle: 'ana@acme.example',
                aliases: ['22222222-2222-6222-8222-222222222222'],
            },
        ]);
    });

    it('keeps a replier Azure names by identity GUID alone', async () => {
        const answered = await serviceWith([
            {
                id: 100,
                threadContext: fileContext,
                comments: [
                    comment(1, { author: kody, commentType: 'codeChange' }),
                    comment(2, {
                        author: { id: '22222222-2222-6222-8222-222222222222' },
                    }),
                ],
            },
        ]).getAnsweredReviewThreads(params);

        expect(answered?.get('100')).toEqual([
            { aliases: ['22222222-2222-6222-8222-222222222222'] },
        ]);
    });
});
