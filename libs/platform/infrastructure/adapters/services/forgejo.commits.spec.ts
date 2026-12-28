const repoGetPullRequestCommits = jest.fn();

jest.mock('@llamaduck/forgejo-ts', () => ({
    ...jest.requireActual('@llamaduck/forgejo-ts'),
    repoGetPullRequestCommits: (...args: unknown[]) =>
        repoGetPullRequestCommits(...args),
}));

import { ForgejoService } from './forgejo.service';

const organizationAndTeamData = { organizationId: 'org-1', teamId: 'team-1' };

/**
 * The Forgejo client answers an HTTP error instead of throwing it, so a
 * refused credential used to read as a PR with no commits.
 */
describe('ForgejoService.getCommitsForPullRequestForCodeReview', () => {
    // What the client hands back for an HTTP error: the axios error itself.
    const httpError = (status: number) =>
        Object.assign(new Error(`Request failed with status code ${status}`), {
            response: { status },
            error: {},
        });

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
    const read = (service: ForgejoService) =>
        service.getCommitsForPullRequestForCodeReview({
            organizationAndTeamData,
            repository: { name: 'acme/widget' },
            prNumber: 7,
        });

    beforeEach(() => {
        repoGetPullRequestCommits.mockReset();
    });

    it('maps the PR commits', async () => {
        repoGetPullRequestCommits.mockResolvedValue({
            data: [
                {
                    sha: 'sha-1',
                    commit: {
                        message: 'first',
                        author: { date: '2026-01-01' },
                    },
                    parents: [{ sha: 'sha-0' }],
                },
            ],
        });
        const { service } = makeService();

        const commits = await read(service);

        expect(commits?.map((c) => c.sha)).toEqual(['sha-1']);
    });

    it.each([401, 403])(
        'rejects with the status when Forgejo refuses the credential (%s), not "no commits"',
        async (status) => {
            repoGetPullRequestCommits.mockResolvedValue(httpError(status));
            const { service } = makeService();

            await expect(read(service)).rejects.toMatchObject({
                status,
                response: { status },
            });
        },
    );

    it('rejects a 429', async () => {
        repoGetPullRequestCommits.mockResolvedValue(httpError(429));
        const { service } = makeService();

        await expect(read(service)).rejects.toMatchObject({ status: 429 });
    });

    it('rejects a dropped connection', async () => {
        repoGetPullRequestCommits.mockResolvedValue(
            Object.assign(new Error('read ECONNRESET'), {
                code: 'ECONNRESET',
                error: {},
            }),
        );
        const { service } = makeService();

        const error = await read(service).then(
            () => undefined,
            (e: Error & { code?: string }) => e,
        );
        expect(error).toBeInstanceOf(Error);
        expect(error?.message).toBe('read ECONNRESET');
        expect(error?.code).toBe('ECONNRESET');
    });

    it('still returns null for a 404', async () => {
        repoGetPullRequestCommits.mockResolvedValue(httpError(404));
        const { service } = makeService();

        await expect(read(service)).resolves.toBeNull();
    });

    it('logs the failure with the organization it belongs to', async () => {
        repoGetPullRequestCommits.mockResolvedValue(httpError(401));
        const { service, logger } = makeService();

        await read(service).catch(() => undefined);

        expect(logger.error).toHaveBeenCalledWith(
            expect.objectContaining({
                metadata: expect.objectContaining({
                    organizationAndTeamData,
                    repository: 'acme/widget',
                    prNumber: 7,
                }),
            }),
        );
    });
});
