import { AzureReposService } from './azureRepos.service';

const organizationAndTeamData = { organizationId: 'org-1', teamId: 'team-1' };
const base = {
    organizationAndTeamData,
    repository: { id: 'repo-1', name: 'ledger' },
    pullRequestNumber: 31,
};

const comment = (id: number, extra: Record<string, unknown> = {}) => ({
    id,
    content: `comment ${id}`,
    author: { id: `author-${id}`, uniqueName: `dev${id}@example.test` },
    ...extra,
});

/** The service without its constructor, over the threads `getPullRequestComments` answers. */
const build = (getPullRequestComments: jest.Mock) => {
    const service = Object.create(AzureReposService.prototype) as any;
    const values = {
        logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn() },
        getAuthDetails: jest
            .fn()
            .mockResolvedValue({ orgName: 'acme', token: 't' }),
        getProjectIdFromRepository: jest.fn().mockResolvedValue('proj-1'),
        azureReposRequestHelper: { getPullRequestComments },
    };
    for (const [key, value] of Object.entries(values)) {
        Object.defineProperty(service, key, { value, writable: true });
    }
    return service as AzureReposService;
};

const threads = [
    { id: 11, comments: [comment(3, { content: 'in thread 11' })] },
    { id: 12, comments: [comment(1), comment(3)] },
];

describe('AzureReposService.readComment', () => {
    it('maps the comment found by thread and comment id', async () => {
        const get = jest.fn().mockResolvedValue(threads);

        expect(
            await build(get).readComment({
                ...base,
                threadId: 12,
                commentId: 3,
            } as any),
        ).toEqual({
            login: 'dev3@example.test',
            authorId: 'author-3',
            body: 'comment 3',
            pullRequestNumber: 31,
        });
        expect(get).toHaveBeenCalledWith({
            orgName: 'acme',
            token: 't',
            projectId: 'proj-1',
            repositoryId: 'repo-1',
            prId: 31,
        });
    });

    it('decodes the Runtime id: 12000003 is thread 12, comment 3', async () => {
        const get = jest.fn().mockResolvedValue(threads);

        expect(
            await build(get).readComment({
                ...base,
                commentId: 12_000_003,
            } as any),
        ).toMatchObject({ body: 'comment 3', authorId: 'author-3' });
    });

    it('does not take the same comment id from another thread', async () => {
        const get = jest
            .fn()
            .mockResolvedValue([{ id: 11, comments: [comment(3)] }]);

        expect(
            await build(get).readComment({
                ...base,
                threadId: 12,
                commentId: 3,
            } as any),
        ).toBeNull();
        expect(
            await build(get).readComment({
                ...base,
                commentId: 12_000_003,
            } as any),
        ).toBeNull();
    });

    it('is null for a deleted comment', async () => {
        const get = jest
            .fn()
            .mockResolvedValue([
                { id: 12, comments: [comment(3, { isDeleted: true })] },
            ]);

        expect(
            await build(get).readComment({
                ...base,
                threadId: 12,
                commentId: 3,
            } as any),
        ).toBeNull();
    });

    it('is null when Azure answers 404', async () => {
        const get = jest
            .fn()
            .mockRejectedValue({ response: { status: 404 }, message: 'nf' });

        expect(
            await build(get).readComment({
                ...base,
                threadId: 12,
                commentId: 3,
            } as any),
        ).toBeNull();
    });

    it('is undefined, never null, when the read fails otherwise', async () => {
        const get = jest
            .fn()
            .mockRejectedValue({ response: { status: 500 }, message: 'x' });

        expect(
            await build(get).readComment({
                ...base,
                threadId: 12,
                commentId: 3,
            } as any),
        ).toBeUndefined();
    });
});
