import { Inject, Injectable } from '@nestjs/common';

import { IUseCase } from '@libs/core/domain/interfaces/use-case.interface';
import { createLogger } from '@libs/core/log/logger';
import { environment } from '@libs/ee/configs/environment';
import { SSOProtocol } from '@libs/ee/sso/domain/interfaces/ssoConfig.interface';
import {
    ISSOConfigService,
    SSO_CONFIG_SERVICE_TOKEN,
} from '../domain/contracts/ssoConfig.service.contract';

const NO_SSO = { active: false, organizationId: null };

@Injectable()
export class SSOCheckUseCase implements IUseCase {
    private readonly logger = createLogger(SSOCheckUseCase.name);

    constructor(
        @Inject(SSO_CONFIG_SERVICE_TOKEN)
        private readonly ssoConfigService: ISSOConfigService,
    ) {}

    async execute(domain: string) {
        const filter = {
            protocol: SSOProtocol.SAML,
            domains: [domain],
            // A switched-off configuration must not hide an active one.
            active: true,
        };

        if (environment.API_CLOUD_MODE) {
            return this.resolveSingleOwner(domain, filter);
        }

        const ssoConfig = await this.ssoConfigService.findOne(filter);

        // Only an active configuration is offered for sign-in.
        if (!ssoConfig || !ssoConfig.active) {
            return NO_SSO;
        }

        return {
            active: ssoConfig.active,
            organizationId: ssoConfig.toJson().organization.uuid,
        };
    }

    private async resolveSingleOwner(
        domain: string,
        filter: Parameters<ISSOConfigService['find']>[0],
    ) {
        const activeConfigs = (await this.ssoConfigService.find(filter)) || [];

        const organizationIds = [
            ...new Set(
                activeConfigs
                    .filter((config) => config.active)
                    .map((config) => config.toJson().organization?.uuid)
                    .filter(Boolean),
            ),
        ];

        if (organizationIds.length === 0) {
            return NO_SSO;
        }

        // Picking one of several owners would depend on row order.
        if (organizationIds.length > 1) {
            this.logger.warn({
                message: 'SSO domain held by more than one organization',
                context: SSOCheckUseCase.name,
                metadata: { domain, organizationIds },
            });
            return NO_SSO;
        }

        return { active: true, organizationId: organizationIds[0] };
    }
}
