import { IntegrationConfigKey } from '@libs/core/domain/enums/Integration-config-key.enum';
import { PlatformType } from '@libs/core/domain/enums/platform-type.enum';
import { OrganizationAndTeamData } from '@libs/core/infrastructure/config/types/general/organizationAndTeamData';

import { IIntegrationConfigRepository } from './integration-config.repository.contracts';
import { IntegrationConfigEntity } from '../entities/integration-config.entity';

export const INTEGRATION_CONFIG_SERVICE_TOKEN = Symbol(
    'IntegrationConfigService',
);

export interface IIntegrationConfigService extends IIntegrationConfigRepository {
    createOrUpdateConfig(
        integrationConfigKey: IntegrationConfigKey,
        payload: any,
        integrationId: any,
        organizationAndTeamData: OrganizationAndTeamData,
        type?: 'replace' | 'append',
    ): Promise<IntegrationConfigEntity>;
    findIntegrationConfigFormatted<T>(
        configKey: IntegrationConfigKey,
        organizationAndTeamData: OrganizationAndTeamData,
    ): Promise<T>;
    savePrivateChannel(params: any): Promise<void>;
    repositoryIdsHookedByOtherConnections(params: {
        integrationId: string;
        platform: string;
        host?: string | null;
        repositoryIds: Array<string | number>;
    }): Promise<Set<string>>;
    repositoryIdsListedByOtherConnections(
        organizationId: string,
        integrationId: string,
        ownServer?: { platform: PlatformType; host?: string | null },
    ): Promise<Set<string>>;
}
