import { BitbucketCloudService } from './bitbucket-cloud.service';

jest.mock('@libs/mcp-server/services/mcp-manager.service', () => ({
    MCPManagerService: jest.fn(),
}));

const params = {
    organizationAndTeamData: { organizationId: 'org-1', teamId: 'team-1' },
    repository: { id: 'repo-1', name: 'api' },
    prNumber: 7,
};

// As listComments returns a user.
const account = (n: number, nickname: string) => ({
    display_name: nickname,
    uuid: `{0f0e0d0c-0000-4000-8000-00000000000${n}}`,
    nickname,
    account_id: `712020:0000000${n}`,
    type: 'user',
    links: {},
});
const kody = account(1, 'kody-bot');
const ana = account(2, 'ana.example');

const comment = (id: number, extra: Record<string, unknown> = {}) => ({
    id,
    type: 'pullrequest_comment',
    content: {
        type: 'rendered',
        raw: '`kody|code-review` finding',
        markup: 'markdown',
        html: '',
    },
    user: kody,
    deleted: false,
    pending: false,
    inline: { from: null, to: 12, path: 'src/a.ts' },
    created_on: `2026-10-01T00:00:${String(id).padStart(2, '0')}.000000+00:00`,
    updated_on: `2026-10-01T00:00:${String(id).padStart(2, '0')}.000000+00:00`,
    ...extra,
});

const build = (comments: unknown[]) => {
    const listComments = jest.fn().mockResolvedValue({});
    const service = Object.create(
        BitbucketCloudService.prototype,
    ) as BitbucketCloudService;
    Object.assign(service, {
        logger: { warn: jest.fn(), error: jest.fn(), log: jest.fn() },
        getAuthDetails: jest.fn().mockResolvedValue({}),
        getWorkspaceFromRepository: jest.fn().mockResolvedValue('ws'),
        instanceBitbucketApi: () => ({ pullrequests: { listComments } }),
        getPaginatedResults: jest.fn().mockResolvedValue(comments),
    });
    return { service, listComments };
};

describe('BitbucketCloudService.getPullRequestReviewComments resolution', () => {
    it('names who resolved the comment by the braceless uuid the members list uses', async () => {
        const { service } = build([
            comment(1, {
                resolution: {
                    type: 'comment_resolution',
                    user: ana,
                    created_on: '2026-10-02T00:00:00.000000+00:00',
                },
            }),
        ]);

        const [read] = await service.getPullRequestReviewComments(params);

        expect(read).toMatchObject({
            id: 1,
            isResolved: true,
            resolvedBy: {
                id: '0f0e0d0c-0000-4000-8000-000000000002',
                handle: 'ana.example',
            },
        });
    });

    it.each([
        ['open', {}, false],
        [
            'resolved with no resolver given',
            { resolution: { type: 'comment_resolution' } },
            true,
        ],
    ])('names nobody on a comment %s', async (_, extra, resolved) => {
        const { service } = build([comment(1, extra)]);

        const [read] = await service.getPullRequestReviewComments(params);

        expect(read.isResolved).toBe(resolved);
        expect(read.resolvedBy).toBeUndefined();
    });

    it("asks for the resolver's user, with every field path well formed", async () => {
        const { service, listComments } = build([]);

        await service.getPullRequestReviewComments(params);

        const fields: string[] =
            listComments.mock.calls[0][0].fields.split(',');
        expect(fields).toEqual(
            expect.arrayContaining([
                '+values.resolution.type',
                '+values.resolution.user',
            ]),
        );
        for (const field of fields) {
            expect(field).toMatch(/^[+-]?[a-z_]+(\.[a-z_]+)*$/);
        }
    });
});
