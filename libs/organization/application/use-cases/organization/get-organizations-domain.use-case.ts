import { OrganizationParametersKey } from '@libs/core/domain/enums';
import { IUseCase } from '@libs/core/domain/interfaces/use-case.interface';
import { createLogger } from '@libs/core/log/logger';
import {
    IOrganizationService,
    ORGANIZATION_SERVICE_TOKEN,
} from '@libs/organization/domain/organization/contracts/organization.service.contract';
import { IOrganization } from '@libs/organization/domain/organization/interfaces/organization.interface';
import {
    IOrganizationParametersService,
    ORGANIZATION_PARAMETERS_SERVICE_TOKEN,
} from '@libs/organization/domain/organizationParameters/contracts/organizationParameters.service.contract';
import { OrganizationParametersAutoJoinConfig } from '@libs/organization/domain/organizationParameters/types/organizationParameters.types';
import { Inject, Injectable } from '@nestjs/common';
import { IUser } from '@libs/identity/domain/user/interfaces/user.interface';
import { extractEmailDomain } from '@libs/identity/domain/email-address';
import { isPublicEmailDomain } from '@libs/ee/sso/utils/sso-domain-rules.util';
import { isInviteOnlyInstance } from '@libs/identity/domain/user/account-admission';
import { isEmailDeliveryConfigured } from '@libs/notifications/infrastructure/adapters/email-providers/email-delivery';

@Injectable()
export class GetOrganizationsByDomainUseCase implements IUseCase {
    private readonly logger = createLogger(
        GetOrganizationsByDomainUseCase.name,
    );
    constructor(
        @Inject(ORGANIZATION_SERVICE_TOKEN)
        private readonly organizationService: IOrganizationService,

        @Inject(ORGANIZATION_PARAMETERS_SERVICE_TOKEN)
        private readonly organizationParametersService: IOrganizationParametersService,
    ) {}

    /**
     * The result carries each organization's owner email, so a requester may
     * only look up the domain of their own email (the one the web asks for on
     * choose-workspace), never enumerate arbitrary domains.
     *
     * Nothing is joinable on an invite-only instance, nor for an account that
     * never proved its email on an install that cannot send one (it could not
     * finish the join).
     */
    public async execute(
        domain: string,
        requester:
            Partial<Pick<IUser, 'email' | 'emailVerifiedAt'>> | undefined,
    ): Promise<Partial<IOrganization>[]> {
        const requesterEmail = requester?.email;
        if (
            isInviteOnlyInstance() ||
            (!requester?.emailVerifiedAt && !isEmailDeliveryConfigured())
        ) {
            return [];
        }

        try {
            if (!domain) {
                this.logger.warn({
                    message: 'Domain is required to fetch organizations',
                    context: GetOrganizationsByDomainUseCase.name,
                });
                return [];
            }

            const requesterDomain = extractEmailDomain(requesterEmail);
            if (!requesterDomain || domain.toLowerCase() !== requesterDomain) {
                return [];
            }

            // No organization owns a shared mailbox provider's domain, even
            // one that saved it before such domains were refused.
            if (isPublicEmailDomain(requesterDomain)) {
                return [];
            }

            const autoJoinOrgs =
                await this.organizationParametersService.findByKeyAndValue({
                    configKey: OrganizationParametersKey.AUTO_JOIN_CONFIG,
                    configValue: { enabled: true },
                    fuzzy: true,
                });

            if (!autoJoinOrgs || autoJoinOrgs.length === 0) {
                this.logger.warn({
                    message: 'No organizations found with auto-join enabled',
                    context: GetOrganizationsByDomainUseCase.name,
                    metadata: { domain },
                    serviceName: GetOrganizationsByDomainUseCase.name,
                });
                return [];
            }

            const lowercaseDomain = domain.toLowerCase();
            const matchingDomains = autoJoinOrgs.filter((org) => {
                const config =
                    org.configValue as OrganizationParametersAutoJoinConfig;
                return (
                    Array.isArray(config?.domains) &&
                    config.domains.some(
                        (d) =>
                            typeof d === 'string' &&
                            d.trim().toLowerCase() === lowercaseDomain,
                    )
                );
            });

            if (!matchingDomains || matchingDomains.length === 0) {
                this.logger.warn({
                    message: 'No organizations match the provided domain',
                    context: GetOrganizationsByDomainUseCase.name,
                    metadata: { domain },
                    serviceName: GetOrganizationsByDomainUseCase.name,
                });
                return [];
            }

            const organizationUuids = matchingDomains.map(
                (org) => org.organization.uuid,
            );

            const organizationsPromises = organizationUuids.map(
                async (uuid) =>
                    await this.organizationService.findOne({ uuid }),
            );

            const organizations = (
                await Promise.all(organizationsPromises)
            ).filter(Boolean);

            if (!organizations || organizations.length === 0) {
                this.logger.warn({
                    message: 'No organizations found for the provided domain',
                    context: GetOrganizationsByDomainUseCase.name,
                    metadata: { domain },
                    serviceName: GetOrganizationsByDomainUseCase.name,
                });
                return [];
            }

            this.logger.debug({
                message: 'Organizations fetched successfully by domain',
                context: GetOrganizationsByDomainUseCase.name,
                metadata: { domain, count: organizations.length },
                serviceName: GetOrganizationsByDomainUseCase.name,
            });

            // Only what the choose-workspace screen shows.
            return organizations.map((org) => ({
                uuid: org.uuid,
                name: org.name,
            }));
        } catch (error) {
            this.logger.error({
                message: 'Error fetching organizations by domain',
                error,
                context: GetOrganizationsByDomainUseCase.name,
                metadata: { domain },
                serviceName: GetOrganizationsByDomainUseCase.name,
            });
            throw error;
        }
    }
}
