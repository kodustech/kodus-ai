import { Inject } from '@nestjs/common';
import { REQUEST } from '@nestjs/core';
import { Request } from 'express';

import { IntegrationCategory } from '@libs/core/domain/enums/integration-category.enum';
import { IUseCase } from '@libs/core/domain/interfaces/use-case.interface';
import {
    toIntegrationCategory,
    toPlatformType,
} from '@libs/common/utils/enum-utils';
import {
    IIntegrationService,
    INTEGRATION_SERVICE_TOKEN,
} from '@libs/integrations/domain/integrations/contracts/integration.service.contracts';

export class CheckHasIntegrationByPlatformUseCase implements IUseCase {
    constructor(
        @Inject(INTEGRATION_SERVICE_TOKEN)
        private readonly integrationService: IIntegrationService,

        @Inject(REQUEST)
        private readonly request: Request & {
            user: { organization: { uuid: string } };
        },
    ) {}
    /** `visibleConnectionIds`: the Git connections the caller is granted; null for all. */
    public async execute(
        params: any,
        visibleConnectionIds: ReadonlySet<string> | null = null,
    ): Promise<any> {
        const organizationAndTeamData = {
            organizationId: this.request.user.organization.uuid,
        };

        const platformType = toPlatformType(params.platform);
        const integrationCategory = toIntegrationCategory(params.category);

        const filter = {
            organization: { uuid: organizationAndTeamData.organizationId },
            status: true,
            platform: platformType,
            integrationCategory: integrationCategory,
        };

        if (visibleConnectionIds) {
            const found = (await this.integrationService.find(filter)) ?? [];
            return found.some(
                (integration) =>
                    integration.integrationCategory !==
                        IntegrationCategory.CODE_MANAGEMENT ||
                    visibleConnectionIds.has(integration.uuid),
            );
        }

        return !!(await this.integrationService.findOne(filter));
    }
}
