import { GitlabService } from './gitlab.service';

const params = {
    organizationAndTeamData: { organizationId: 'org-1', teamId: 'team-1' },
    repository: { id: 'repo-1', name: 'acme/api' },
    prNumber: 7,
};

const user = (id: number, username: string) => ({
    id,
    username,
    name: username,
    state: 'active',
    locked: false,
    avatar_url: `https://gitlab.example/uploads/${username}.png`,
    web_url: `https://gitlab.example/${username}`,
    public_email: null,
});

const kody = user(501, 'kody-bot');
const ana = user(502, 'ana.dev');
const carla = user(503, 'carla.lead');

// Shaped like GET /projects/:id/merge_requests/:iid/discussions.
const note = (id: number, extra: Record<string, unknown> = {}) => ({
    id,
    type: 'DiffNote',
    body: `note ${id}`,
    author: kody,
    created_at: '2026-12-01T10:00:00.000Z',
    updated_at: '2026-12-01T10:00:00.000Z',
    system: false,
    noteable_type: 'MergeRequest',
    resolvable: true,
    resolved: false,
    resolved_by: null,
    resolved_at: null,
    ...extra,
});

const resolvedBy = (person: ReturnType<typeof user>) => ({
    resolved: true,
    resolved_by: person,
    resolved_at: '2026-12-02T10:00:00.000Z',
});

function build(discussions: unknown[]) {
    const service = Object.create(GitlabService.prototype) as GitlabService;
    Object.assign(service, {
        logger: { warn: jest.fn(), error: jest.fn(), log: jest.fn() },
        getAuthDetails: jest.fn().mockResolvedValue({}),
        instanceGitlabApi: () => ({
            MergeRequestDiscussions: {
                all: jest.fn().mockResolvedValue(discussions),
            },
        }),
    });
    return service;
}

describe('GitlabService.getPullRequestReviewComments resolver', () => {
    it('reads who resolved the discussion from its first note', async () => {
        const [comment] = await build([
            {
                id: 'd-1',
                individual_note: false,
                notes: [
                    note(1, resolvedBy(carla)),
                    note(2, { author: ana, ...resolvedBy(carla) }),
                ],
            },
        ]).getPullRequestReviewComments(params);

        expect(comment).toMatchObject({
            id: 1,
            threadId: 'd-1',
            isResolved: true,
            resolvedBy: { id: 503, handle: 'carla.lead' },
        });
    });

    it('falls back to another note of the discussion that names the resolver', async () => {
        const [comment] = await build([
            {
                id: 'd-1',
                individual_note: false,
                notes: [
                    note(1, { resolved: true }),
                    note(2, { author: ana, ...resolvedBy(ana) }),
                ],
            },
        ]).getPullRequestReviewComments(params);

        expect(comment.resolvedBy).toEqual({ id: 502, handle: 'ana.dev' });
    });

    it('names nobody for an open discussion, even with a resolved reply', async () => {
        const [comment] = await build([
            {
                id: 'd-1',
                individual_note: false,
                notes: [note(1), note(2, { author: ana, ...resolvedBy(ana) })],
            },
        ]).getPullRequestReviewComments(params);

        expect(comment).toMatchObject({ isResolved: false, resolvedBy: null });
    });

    it.each([['503'], [503], [{}]])(
        'ignores a resolver that names no user: %p',
        async (resolver) => {
            const [comment] = await build([
                {
                    id: 'd-1',
                    individual_note: false,
                    notes: [note(1, { resolved: true, resolved_by: resolver })],
                },
            ]).getPullRequestReviewComments(params);

            expect(comment.resolvedBy).toBeNull();
        },
    );
});
