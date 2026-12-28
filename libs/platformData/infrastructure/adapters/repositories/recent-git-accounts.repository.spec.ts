import { PullRequestsRepository } from './pullRequests.repository';

const commit = (id: number | undefined, username: string, email: string) => ({
    author: { id, username, email },
});

it('reads the emails of an account from what its provider confirmed', async () => {
    const pages = [
        [
            {
                provider: 'GITHUB',
                user: { id: '1', username: 'ana-dev', email: null },
                commits: [
                    commit(1, 'ana-dev', 'Ana@acme.test'),
                    commit(undefined, undefined, 'nobody@acme.test'),
                ],
            },
        ],
        [
            {
                provider: 'BITBUCKET',
                user: { id: '{b-2}', username: 'bob', email: 'bob@acme.test' },
                // Whoever wrote the commit chose this email.
                commits: [commit(3, 'eve', 'ana@acme.test')],
            },
        ],
    ];
    const query: any = {};
    for (const step of ['sort', 'limit', 'maxTimeMS', 'lean']) {
        query[step] = () => query;
    }
    query.exec = async () => pages.shift();
    const find = jest.fn((_filter: object) => query);
    const repository = Object.assign(
        Object.create(PullRequestsRepository.prototype),
        { pullRequestsModel: { find } },
    ) as PullRequestsRepository;

    expect(await repository.findRecentGitAccounts('org-1')).toEqual([
        { id: '1', name: 'ana-dev', emails: ['ana@acme.test'] },
        { id: 'b-2', name: 'bob', emails: ['bob@acme.test'] },
    ]);
    for (const [filter] of find.mock.calls) {
        expect(filter).toMatchObject({ organizationId: 'org-1' });
    }
});
