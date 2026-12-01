import { BadRequestException, Inject, Injectable } from '@nestjs/common';
import { REQUEST } from '@nestjs/core';

import {
    type IntentPullRequest,
    parseIntentBucket,
} from '@libs/agents/business-validation/runs/intent-pull-requests';
import { BusinessLogicInsightsService } from '@libs/agents/business-validation/runs/insights.service';
import { IUseCase } from '@libs/core/domain/interfaces/use-case.interface';
import { UserRequest } from '@libs/core/infrastructure/config/types/http/user-request.type';
import {
    Action,
    ResourceType,
} from '@libs/identity/domain/permissions/enums/permissions.enum';
import { AuthorizationService } from '@libs/identity/infrastructure/adapters/services/permissions/authorization.service';

export interface IntentPullRequestsQuery {
    startDate?: string;
    endDate?: string;
    teamId?: string;
    /** The Cockpit's repository picker: `owner/name`. */
    repository?: string;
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
    ): Promise<IntentPullRequest[]> {
        const organizationId = this.request?.user?.organization?.uuid;
        if (!organizationId) {
            throw new BadRequestException('Organization not found');
        }
        const bucket = parseIntentBucket(query.bucket);
        if (!bucket) {
            throw new BadRequestException(
                'bucket must be one of the Cockpit numbers',
            );
        }
        const start = new Date(query.startDate ?? '');
        const end = new Date(query.endDate ?? '');
        if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) {
            throw new BadRequestException(
                'startDate and endDate must be dates',
            );
        }
        // The end date names a whole day.
        end.setUTCHours(23, 59, 59, 999);

        // All repositories for an org-wide role, its own for a repository admin.
        const readable = await this.authorization.getRepositoryScope({
            user: this.request.user,
            action: Action.Read,
            resource: ResourceType.Cockpit,
        });
        if (readable !== null && !readable.length) {
            return [];
        }
        return this.insights.intentPullRequests(
            organizationId,
            {
                startDate: start,
                endDate: end,
                teamId: query.teamId,
                ...(readable ? { repositoryIds: readable } : {}),
                ...(query.repository?.trim()
                    ? { repositoryName: query.repository.trim() }
                    : {}),
            },
            bucket,
        );
    }
}
