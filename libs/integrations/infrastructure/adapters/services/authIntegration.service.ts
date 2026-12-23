import { Inject, Injectable } from '@nestjs/common';

import { PlatformType } from '@libs/core/domain/enums/platform-type.enum';
import { OrganizationAndTeamData } from '@libs/core/infrastructure/config/types/general/organizationAndTeamData';
import {
    AUTH_INTEGRATION_REPOSITORY_TOKEN,
    IAuthIntegrationRepository,
} from '@libs/integrations/domain/authIntegrations/contracts/auth-integration.repository.contracts';
import { IAuthIntegrationService } from '@libs/integrations/domain/authIntegrations/contracts/auth-integration.service.contracts';
import { AuthIntegrationEntity } from '@libs/integrations/domain/authIntegrations/entities/auth-integration.entity';
import { IAuthIntegration } from '@libs/integrations/domain/authIntegrations/interfaces/auth-integration.interface';

@Injectable()
export class AuthIntegrationService implements IAuthIntegrationService {
    constructor(
        @Inject(AUTH_INTEGRATION_REPOSITORY_TOKEN)
        private readonly authIntegrationRepository: IAuthIntegrationRepository,
    ) {}

    getIntegrationUuidByAuthDetails(
        authDetails: Record<string, unknown>,
        platformType: PlatformType,
    ): Promise<string> {
        return this.authIntegrationRepository.getIntegrationUuidByAuthDetails(
            authDetails,
            platformType,
        );
    }

    findOne(
        filter?: Partial<IAuthIntegration>,
    ): Promise<AuthIntegrationEntity> {
        return this.authIntegrationRepository.findOne(filter);
    }

    find(filter?: Partial<IAuthIntegration>): Promise<AuthIntegrationEntity[]> {
        return this.authIntegrationRepository.find(filter);
    }

    findById(uuid: string): Promise<AuthIntegrationEntity> {
        return this.authIntegrationRepository.findById(uuid);
    }

    create(
        authIntegrationData: IAuthIntegration,
    ): Promise<AuthIntegrationEntity> {
        return this.authIntegrationRepository.create(authIntegrationData);
    }

    update(
        filter: Partial<IAuthIntegration>,
        data: Partial<IAuthIntegration>,
    ): Promise<AuthIntegrationEntity> {
        return this.authIntegrationRepository.update(filter, data);
    }

    delete(uuid: string): Promise<void> {
        return this.authIntegrationRepository.delete(uuid);
    }

    markWebhooksSigned(integrationId: string): Promise<void> {
        return this.authIntegrationRepository.markWebhooksSigned(integrationId);
    }

    claimWebhookUpgrade(
        integrationId: string,
        retryAfterMs: number,
    ): Promise<boolean> {
        return this.authIntegrationRepository.claimWebhookUpgrade(
            integrationId,
            retryAfterMs,
        );
    }

    async getPlatformAuthDetails(
        organizationAndTeamData: OrganizationAndTeamData,
    ): Promise<any> {
        try {
            return await this.findOne({
                organization: { uuid: organizationAndTeamData.organizationId },
                team: { uuid: organizationAndTeamData.teamId },
            });
        } catch (error) {
            console.log('platformkeys', error);
        }
    }
}
