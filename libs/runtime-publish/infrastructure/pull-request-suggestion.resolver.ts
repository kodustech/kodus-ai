import type { IPullRequestsRepository } from '@libs/platformData/domain/pullRequests/contracts/pullRequests.repository';

import type { SuggestionResolver } from '../domain/runtime-publish.ports';

/**
 * The review comment of a suggestion, read through the product's pull requests
 * repository (the review itself is product data in the product's store, not a
 * Runtime store), scoped to the stored org, repo and PR. Only a suggestion Kody
 * delivered as a comment has an id to reply to.
 */
export class PullRequestSuggestionResolver implements SuggestionResolver {
    constructor(private readonly pullRequests: Pick<IPullRequestsRepository, 'findSuggestionCommentId'>) {}

    async resolve(input: Parameters<SuggestionResolver['resolve']>[0]) {
        const commentId = await this.pullRequests.findSuggestionCommentId({
            organizationId: input.organizationAndTeamData.organizationId,
            repositoryId: input.repositoryId,
            prNumber: input.prNumber,
            suggestionId: input.suggestionId,
        });
        return commentId === null ? null : { commentId };
    }
}
