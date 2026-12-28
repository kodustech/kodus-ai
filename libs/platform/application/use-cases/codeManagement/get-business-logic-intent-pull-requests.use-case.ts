import { BadRequestException, Inject, Injectable } from '@nestjs/common';
import { REQUEST } from '@nestjs/core';

import {
    type IntentPullRequest,
    parseIntentBucket,
} from '@libs/agents/business-validation/runs/intent-pull-requests';
import { BusinessLogicInsightsService } from '@libs/agents/business-validation/runs/insights.service';
import { IUseCase } from '@libs/core/domain/interfaces/use-case.interface';
import { UserRequest } from '@libs/core/infrastructure/config/types/http/user-request.type';
import { AuthorizationService } from '@libs/identity/infrastructure/adapters/services/permissions/authorization.service';

import {
    type CockpitQuery,
    cockpitScope,
} from './business-logic-cockpit-query';

export interface IntentPullRequestsQuery extends CockpitQuery {
    /** Which number: `gaps_open`, `couldnt_read`, `topic:validation`, `author:Codex`… */
    bucket?: string;
}

/**
 * The pull requests behind one of the Cockpit's "Delivered as asked" numbers,
 * within the repositories the caller may read (UC-42).
 */
@Injectable()
export class GetBusinessLogicIntentPullRequestsUseCase implements IUseCase {
    constructor(
        private readonly insights: BusinessLogicInsightsService,
        private readonly authorization: AuthorizationService,
        @Inject(REQUEST)
        private readonly request: UserRequest,
    ) {}

    async execute(
        query: IntentPullRequestsQuery,
    ): Promise<{ pullRequests: IntentPullRequest[]; total: number }> {
        const bucket = parseIntentBucket(query.bucket);
        if (!bucket) {
            throw new BadRequestException(
                'bucket must be one of the Cockpit numbers',
            );
        }
        const scope = await cockpitScope(
            this.authorization,
            this.request,
            query,
        );
        if (!scope) {
            return { pullRequests: [], total: 0 };
        }
        const { organizationId, ...range } = scope;
        return this.insights.intentPullRequests(organizationId, range, bucket);
    }
}
