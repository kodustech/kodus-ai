import { GitlabService } from './gitlab.service';

const params = {
    organizationAndTeamData: { organizationId: 'org-1', teamId: 'team-1' },
    repository: { id: 'repo-1', name: 'acme/api' },
    prNumber: 7,
};

const note = (id: number, extra: Record<string, unknown> = {}) => ({
    id,
    body: `note ${id}`,
    ...extra,
});

function build(all: jest.Mock) {
    const service = Object.create(GitlabService.prototype) as GitlabService;
    Object.assign(service, {
        logger: { warn: jest.fn(), error: jest.fn(), log: jest.fn() },
        getAuthDetails: jest.fn().mockResolvedValue({}),
        instanceGitlabApi: () => ({ MergeRequestDiscussions: { all } }),
    });
    return service;
}

describe('GitlabService.getAnsweredReviewThreads', () => {
    it('keys an answered discussion by its first note id and its discussion id', async () => {
        const all = jest.fn().mockResolvedValue([
            { id: 'd-answered', notes: [note(1), note(2)] },
            { id: 'd-silent', notes: [note(3)] },
        ]);

        await expect(
            build(all).getAnsweredReviewThreads(params),
        ).resolves.toEqual(
            new Map([
                ['1', []],
                ['d-answered', []],
            ]),
        );
        expect(all).toHaveBeenCalledWith('repo-1', 7, expect.any(Object));
    });

    it('does not count system notes as replies', async () => {
        const all = jest
            .fn()
            .mockResolvedValue([
                { id: 'd-1', notes: [note(1), note(2, { system: true })] },
            ]);

        await expect(
            build(all).getAnsweredReviewThreads(params),
        ).resolves.toEqual(new Map());
    });

    it('names who replied by user id and username, leaving Kody out', async () => {
        const all = jest.fn().mockResolvedValue([
            {
                id: 'd-1',
                notes: [
                    note(1, { author: { id: 501, username: 'kody-bot' } }),
                    note(2, {
                        body: 'This is intentional.',
                        author: { id: 502, username: 'ana.dev', name: 'Ana' },
                    }),
                    note(3, {
                        body: 'Understood. <!-- kody-codereview -->',
                        author: { id: 501, username: 'kody-bot' },
                    }),
                    note(4, {
                        system: true,
                        author: { id: 503, username: 'bruno.ops' },
                    }),
                ],
            },
        ]);

        const answered = await build(all).getAnsweredReviewThreads(params);

        expect(answered?.get('1')).toEqual([{ id: 502, handle: 'ana.dev' }]);
        expect(answered?.get('d-1')).toEqual([{ id: 502, handle: 'ana.dev' }]);
    });

    it('returns null when GitLab cannot be read', async () => {
        const service = build(jest.fn().mockRejectedValue(new Error('500')));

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
