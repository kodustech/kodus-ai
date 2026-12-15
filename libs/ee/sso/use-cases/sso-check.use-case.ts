import { Inject, Injectable } from '@nestjs/common';

import { IUseCase } from '@libs/core/domain/interfaces/use-case.interface';
import { SSOProtocol } from '@libs/ee/sso/domain/interfaces/ssoConfig.interface';
import {
    ISSOConfigService,
    SSO_CONFIG_SERVICE_TOKEN,
} from '../domain/contracts/ssoConfig.service.contract';

@Injectable()
export class SSOCheckUseCase implements IUseCase {
    constructor(
        @Inject(SSO_CONFIG_SERVICE_TOKEN)
        private readonly ssoConfigService: ISSOConfigService,
    ) {}

    async execute(domain: string) {
        const ssoConfig = await this.ssoConfigService.findOne({
            protocol: SSOProtocol.SAML,
            domains: [domain],
            // A switched-off configuration must not hide an active one.
            active: true,
        });

        // Only an active configuration is offered for sign-in.
        if (!ssoConfig || !ssoConfig.active) {
            return {
                active: false,
                organizationId: null,
            };
        }

        return {
            active: ssoConfig.active,
            organizationId: ssoConfig.toJson().organization.uuid,
        };
    }
}
