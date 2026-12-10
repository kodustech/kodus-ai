import { PullRequestsRepository } from '@libs/platformData/infrastructure/adapters/repositories/pullRequests.repository';

import { PullRequestSuggestionResolver } from './pull-request-suggestion.resolver';

const input = (suggestionId: string) => ({
    organizationAndTeamData: { organizationId: 'org-a', teamId: 'team-a' },
    repositoryId: 'repo-1',
    prNumber: 42,
    suggestionId,
});

/** The product's pull requests repository over a fake `pullRequests` collection: the raw collection stays inside it. */
const repositoryOver = (findOne: jest.Mock) =>
    new PullRequestsRepository({ db: { collection: (name: string) => (name === 'pullRequests' ? { findOne } : undefined) } } as any);

describe('PullRequestSuggestionResolver', () => {
    it('finds the review comment of a delivered suggestion, scoped to org, repo and PR', async () => {
        const findOne = jest.fn().mockResolvedValue({
            files: [{ suggestions: [{ id: 'other', comment: { id: 1 } }] }, { suggestions: [{ id: 'sug-1', comment: { id: 777 } }] }],
        });
        const resolver = new PullRequestSuggestionResolver(repositoryOver(findOne));
        expect(await resolver.resolve(input('sug-1'))).toEqual({ commentId: 777 });
        expect(findOne.mock.calls[0][0]).toEqual({
            'number': 42,
            'organizationId': 'org-a',
            'repository.id': 'repo-1',
            'files.suggestions.id': 'sug-1',
        });
    });

    it('is null for an unknown PR, an unknown suggestion or one never posted as a comment', async () => {
        const none = new PullRequestSuggestionResolver(repositoryOver(jest.fn().mockResolvedValue(null)));
        expect(await none.resolve(input('sug-1'))).toBeNull();
        const notPosted = new PullRequestSuggestionResolver(repositoryOver(jest.fn().mockResolvedValue({ files: [{ suggestions: [{ id: 'sug-1' }] }] })));
        expect(await notPosted.resolve(input('sug-1'))).toBeNull();
        const unsafe = new PullRequestSuggestionResolver(repositoryOver(jest.fn().mockResolvedValue({ files: [{ suggestions: [{ id: 'sug-1', comment: { id: 2 ** 60 } }] }] })));
        expect(await unsafe.resolve(input('sug-1'))).toBeNull();
    });

    it('reads through the repository contract, never a raw collection', async () => {
        const findSuggestionCommentId = jest.fn().mockResolvedValue(9);
        const resolver = new PullRequestSuggestionResolver({ findSuggestionCommentId });
        expect(await resolver.resolve(input('sug-2'))).toEqual({ commentId: 9 });
        expect(findSuggestionCommentId).toHaveBeenCalledWith({ organizationId: 'org-a', repositoryId: 'repo-1', prNumber: 42, suggestionId: 'sug-2' });
    });
});
