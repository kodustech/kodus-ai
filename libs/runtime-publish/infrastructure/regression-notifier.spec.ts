import { RegressionNotifier } from './regression-notifier';

const regression = { runId: 'run-1', organizationAndTeamData: { organizationId: 'org-a', teamId: 'team-a' }, repository: { id: 'repo-1', name: 'widgets' }, prNumber: 42 };

function setup(pullRequest: object | null) {
    const emit = jest.fn();
    const notifier = new RegressionNotifier(
        { emit },
        { resolve: jest.fn(async ({ login }) => (login === 'ana' ? { kind: 'user' as const, userId: 'user-1' } : null)) },
        { findByNumberAndRepositoryId: jest.fn(async () => pullRequest) } as any,
    );
    return { emit, notifier };
}

describe('RegressionNotifier', () => {
    it('tells the author and the team, with the pull request the product knows', async () => {
        const { emit, notifier } = setup({ title: 'Free shipping', url: 'https://github.test/pr/42', user: { username: 'ana' } });
        await notifier.tell(regression);
        expect(emit).toHaveBeenCalledWith({
            event: 'proof.regression',
            payload: { runId: 'run-1', prNumber: 42, prTitle: 'Free shipping', prUrl: 'https://github.test/pr/42', repoName: 'widgets', repositoryId: 'repo-1' },
            organizationId: 'org-a',
            teamId: 'team-a',
            recipients: { kind: 'user', userId: 'user-1' },
        });
    });

    it('goes by its number when the product has no record of it, and never fails the publication', async () => {
        const { emit, notifier } = setup(null);
        emit.mockRejectedValue(new Error('outbox down'));
        await expect(notifier.tell(regression)).resolves.toBeUndefined();
        expect(emit.mock.calls[0][0]).toMatchObject({ payload: { prNumber: 42, prUrl: '' }, recipients: undefined });
    });
});
