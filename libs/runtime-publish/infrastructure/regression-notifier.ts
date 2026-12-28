import { createLogger } from '@libs/core/log/logger';
import type { NotificationService } from '@libs/notifications/application/notification.service';
import type { PrAuthorRecipientResolver } from '@libs/notifications/application/pr-author-recipient.resolver';
import { NotificationEvent } from '@libs/notifications/domain/catalog/events';
import type { IPullRequestsRepository } from '@libs/platformData/domain/pullRequests/contracts/pullRequests.repository';

import type { RegressionNoticePort } from '../domain/runtime-publish.ports';

/**
 * A regression as a product notification. The pull request's title, address
 * and author come from the product's record of it; without one the notice
 * still goes, by its number.
 */
export class RegressionNotifier implements RegressionNoticePort {
    private readonly logger = createLogger(RegressionNotifier.name);

    constructor(
        private readonly notifications: Pick<NotificationService, 'emit'>,
        private readonly authors: Pick<PrAuthorRecipientResolver, 'resolve'>,
        private readonly pullRequests: Pick<IPullRequestsRepository, 'findByNumberAndRepositoryId'>,
    ) {}

    async tell({ runId, organizationAndTeamData, repository, prNumber }: Parameters<RegressionNoticePort['tell']>[0]): Promise<void> {
        const { organizationId, teamId } = organizationAndTeamData;
        try {
            const pullRequest = await this.pullRequests.findByNumberAndRepositoryId(prNumber, repository.id, organizationAndTeamData, { title: 1, url: 1, user: 1 });
            const author = await this.authors.resolve({ id: pullRequest?.user?.id, email: pullRequest?.user?.email, login: pullRequest?.user?.username }, organizationId);
            await this.notifications.emit({
                event: NotificationEvent.PROOF_REGRESSION,
                payload: {
                    runId,
                    prNumber,
                    prTitle: pullRequest?.title,
                    prUrl: pullRequest?.url ?? '',
                    repoName: repository.name,
                    repositoryId: repository.id,
                },
                organizationId,
                teamId,
                recipients: author ?? undefined,
            });
        } catch (error) {
            this.logger.warn({
                message: 'Runtime regression published, but its notification could not be sent',
                context: RegressionNotifier.name,
                error,
                metadata: { runId, organizationId, repositoryId: repository.id, prNumber },
            });
        }
    }
}
