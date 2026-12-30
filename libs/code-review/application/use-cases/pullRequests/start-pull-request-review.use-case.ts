import {
    BadGatewayException,
    ConflictException,
    Inject,
    Injectable,
    NotFoundException,
} from '@nestjs/common';

import { PlatformType } from '@libs/core/domain/enums/platform-type.enum';
import { PullRequestState } from '@libs/core/domain/enums/pullRequestState.enum';
import { IUseCase } from '@libs/core/domain/interfaces/use-case.interface';
import type { GitlabAuthDetail } from '@libs/integrations/domain/authIntegrations/types/gitlab-auth-detail.type';
import {
    IIntegrationConfigService,
    INTEGRATION_CONFIG_SERVICE_TOKEN,
} from '@libs/integrations/domain/integrationConfigs/contracts/integration-config.service.contracts';
import {
    IIntegrationService,
    INTEGRATION_SERVICE_TOKEN,
} from '@libs/integrations/domain/integrations/contracts/integration.service.contracts';
import {
    selectedRepositoriesOf,
    selectedRepositoryById,
} from '@libs/integrations/domain/integrations/utils/selected-repositories';
import { CodeManagementService } from '@libs/platform/infrastructure/adapters/services/codeManagement.service';

export interface StartPullRequestReviewParams {
    organizationId: string;
    teamId: string;
    repositoryId: string;
    prNumber: number;
}

/**
 * Asks for a review of a pull request from outside its Git host, with the
 * comment a developer would write there. The host's webhook then starts it, so
 * every rule of a commanded review holds on every platform, and the pull
 * request shows it was asked for.
 */
@Injectable()
export class StartPullRequestReviewUseCase implements IUseCase {
    constructor(
        private readonly codeManagementService: CodeManagementService,
        @Inject(INTEGRATION_CONFIG_SERVICE_TOKEN)
        private readonly integrationConfigService: IIntegrationConfigService,
        @Inject(INTEGRATION_SERVICE_TOKEN)
        private readonly integrationService: IIntegrationService,
    ) {}

    async execute(
        params: StartPullRequestReviewParams,
    ): Promise<{ requested: true }> {
        const { organizationId, teamId, repositoryId, prNumber } = params;

        const selected = selectedRepositoryById(
            await selectedRepositoriesOf(this.integrationConfigService, {
                organizationId,
                teamId,
            }),
            repositoryId,
        );
        if (!selected) {
            throw new NotFoundException(
                'The repository is not selected for reviews in this workspace',
            );
        }

        const organizationAndTeamData = {
            organizationId,
            teamId,
            integrationId: selected.integrationId,
        };
        const repository = {
            id: String(selected.repository.id),
            name: selected.repository.name,
        };

        const pullRequest = await this.codeManagementService.getPullRequest({
            organizationAndTeamData,
            repository,
            prNumber,
        });
        if (!pullRequest) {
            throw new NotFoundException('Pull request not found');
        }
        if (
            pullRequest.state === PullRequestState.CLOSED ||
            pullRequest.state === PullRequestState.MERGED
        ) {
            throw new ConflictException('The pull request is not open');
        }

        const comment =
            await this.codeManagementService.createSingleIssueComment({
                organizationAndTeamData,
                repository,
                prNumber,
                body: `@${await this.botName(organizationAndTeamData)} start-review`,
            });
        if (!comment) {
            throw new BadGatewayException(
                'The Git host did not accept the comment that starts the review',
            );
        }
        return { requested: true };
    }

    /** A GitLab connection can answer to a name of its own. */
    private async botName(organizationAndTeamData: {
        organizationId: string;
        teamId: string;
        integrationId: string;
    }): Promise<string> {
        const connection = await this.integrationService.findById(
            organizationAndTeamData.integrationId,
        );
        if (connection?.platform !== PlatformType.GITLAB) return 'kody';
        const auth =
            await this.integrationService.getPlatformAuthDetails<GitlabAuthDetail>(
                organizationAndTeamData,
                PlatformType.GITLAB,
            );
        return auth?.botUsername || 'kody';
    }
}
