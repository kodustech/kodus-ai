import { BadRequestException, Inject, Injectable } from '@nestjs/common';
import { REQUEST } from '@nestjs/core';

import type { PullRequestBusinessLogic } from '@libs/agents/business-validation/runs/pull-request-view';
import { BusinessLogicInsightsService } from '@libs/agents/business-validation/runs/insights.service';
import { IUseCase } from '@libs/core/domain/interfaces/use-case.interface';
import { UserRequest } from '@libs/core/infrastructure/config/types/http/user-request.type';

/**
 * A pull request's current Business Logic result, for its page in Kodus
 * (#2763). The route checks the caller may read the PR's repository.
 */
@Injectable()
export class GetPullRequestBusinessLogicUseCase implements IUseCase {
    constructor(
        private readonly insights: BusinessLogicInsightsService,
        @Inject(REQUEST)
        private readonly request: UserRequest,
    ) {}

    async execute(query: {
        repositoryId?: string;
        prNumber?: string;
    }): Promise<{ result: PullRequestBusinessLogic | null }> {
        const organizationId = this.request?.user?.organization?.uuid;
        if (!organizationId) {
            throw new BadRequestException('Organization not found');
        }
        const pullRequestNumber = Number(query.prNumber);
        if (!query.repositoryId || !Number.isInteger(pullRequestNumber)) {
            throw new BadRequestException(
                'repositoryId and prNumber are required',
            );
        }
        const result = await this.insights.pullRequest({
            organizationId,
            repositoryId: query.repositoryId,
            pullRequestNumber,
        });
        // A PR Business Logic never ran on: nothing to show.
        return { result: result ?? null };
    }
}
