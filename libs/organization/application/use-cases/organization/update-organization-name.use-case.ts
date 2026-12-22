import {
    BadRequestException,
    Inject,
    Injectable,
    InternalServerErrorException,
} from '@nestjs/common';
import { REQUEST } from '@nestjs/core';

import { IUseCase } from '@libs/core/domain/interfaces/use-case.interface';
import { createLogger } from '@libs/core/log/logger';
import {
    IOrganizationService,
    ORGANIZATION_SERVICE_TOKEN,
} from '@libs/organization/domain/organization/contracts/organization.service.contract';
import {
    normalizeOrganizationName,
    ORGANIZATION_NAME_MESSAGES,
    organizationNameProblem,
} from '@libs/organization/domain/organization/organization-name';
import { TelemetryService } from '@libs/telemetry/application/services/telemetry.service';

/**
 * Renames the requester's organization from General settings. Unlike the
 * setup flow's update-infos, it applies the rename rule and fails loudly.
 */
@Injectable()
export class UpdateOrganizationNameUseCase implements IUseCase {
    private readonly logger = createLogger(UpdateOrganizationNameUseCase.name);

    constructor(
        @Inject(ORGANIZATION_SERVICE_TOKEN)
        private readonly organizationService: IOrganizationService,

        @Inject(REQUEST)
        private readonly request: Request & {
            user: { organization: { uuid: string }; uuid: string };
        },

        private readonly telemetry: TelemetryService,
    ) {}

    public async execute(payload: { name: string }): Promise<{ name: string }> {
        const problem = organizationNameProblem(payload?.name);
        if (problem) {
            throw new BadRequestException(ORGANIZATION_NAME_MESSAGES[problem]);
        }

        const organizationId = this.request.user.organization.uuid;
        const name = normalizeOrganizationName(payload.name);

        const organization = await this.organizationService.update(
            { uuid: organizationId },
            { name },
        );

        // The repository answers a failed or empty update with undefined.
        if (!organization?.uuid) {
            this.logger.error({
                message: 'Organization rename was not saved',
                context: UpdateOrganizationNameUseCase.name,
                metadata: { organizationId, userId: this.request.user.uuid },
            });
            throw new InternalServerErrorException(
                'Could not rename the organization. Please try again.',
            );
        }

        this.logger.log({
            message: 'Organization renamed',
            context: UpdateOrganizationNameUseCase.name,
            metadata: { organizationId, userId: this.request.user.uuid },
        });

        void this.telemetry.organizationUpdated({
            organizationId: organization.uuid,
            name: organization.name,
            tenantName: organization.tenantName,
        });

        return { name };
    }
}
