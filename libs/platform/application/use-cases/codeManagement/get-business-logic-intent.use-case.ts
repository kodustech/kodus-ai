import { Inject, Injectable } from '@nestjs/common';
import { REQUEST } from '@nestjs/core';

import {
    type IntentCockpit,
    summarizeIntent,
} from '@libs/agents/business-validation/runs/insights';
import { BusinessLogicInsightsService } from '@libs/agents/business-validation/runs/insights.service';
import { IUseCase } from '@libs/core/domain/interfaces/use-case.interface';
import { UserRequest } from '@libs/core/infrastructure/config/types/http/user-request.type';
import { AuthorizationService } from '@libs/identity/infrastructure/adapters/services/permissions/authorization.service';

import {
    type CockpitQuery,
    cockpitScope,
} from './business-logic-cockpit-query';

/**
 * The Cockpit's "Delivered as asked" numbers over a period, within the
 * repositories the caller may read (UC-42).
 */
@Injectable()
export class GetBusinessLogicIntentUseCase implements IUseCase {
    constructor(
        private readonly insights: BusinessLogicInsightsService,
        private readonly authorization: AuthorizationService,
        @Inject(REQUEST)
        private readonly request: UserRequest,
    ) {}

    async execute(
        query: CockpitQuery,
    ): Promise<IntentCockpit & { previousMetRate?: number }> {
        const scope = await cockpitScope(
            this.authorization,
            this.request,
            query,
        );
        if (!scope) {
            return summarizeIntent([]);
        }
        const { organizationId, ...range } = scope;
        return this.insights.intent(organizationId, range);
    }
}
