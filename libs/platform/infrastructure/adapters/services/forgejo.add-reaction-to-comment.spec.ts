const issuePostCommentReaction = jest.fn();

jest.mock('@llamaduck/forgejo-ts', () => ({
    ...jest.requireActual('@llamaduck/forgejo-ts'),
    issuePostCommentReaction: (...args: unknown[]) =>
        issuePostCommentReaction(...args),
}));

import { ForgejoService } from './forgejo.service';

describe('ForgejoService — addReactionToComment', () => {
    const base = {
        organizationAndTeamData: { organizationId: 'org-1', teamId: 'team-1' },
        prNumber: 3,
        commentId: 41,
        reaction: 'eyes' as never,
    };

    beforeEach(() =>
        issuePostCommentReaction.mockReset().mockResolvedValue({ data: {} }),
    );

    const makeService = () => {
        const service = Object.create(
            ForgejoService.prototype,
        ) as ForgejoService;
        const logger = { warn: jest.fn(), error: jest.fn(), log: jest.fn() };
        Object.defineProperty(service, 'logger', { value: logger });
        jest.spyOn(
            service as unknown as { getAuthDetails: () => Promise<unknown> },
            'getAuthDetails',
        ).mockResolvedValue({ host: 'https://git.test' });
        jest.spyOn(service, 'createForgejoClient').mockReturnValue({} as never);
        return { service, logger };
    };

    it.each([
        ['owner and bare name (the Runtime)', { id: '9', owner: 'acme', name: 'shop' }],
        ['full name in name (the chat)', { id: '9', name: 'acme/shop' }],
    ])('reacts on %s', async (_, repository) => {
        const { service, logger } = makeService();

        await service.addReactionToComment({ ...base, repository });

        expect(issuePostCommentReaction).toHaveBeenCalledWith(
            expect.objectContaining({
                path: { owner: 'acme', repo: 'shop', id: 41 },
                body: { content: 'eyes' },
            }),
        );
        expect(logger.error).not.toHaveBeenCalled();
    });
});
