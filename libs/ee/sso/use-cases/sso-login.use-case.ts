import { randomBytes } from 'crypto';
import { EMAIL_PROOF } from '@libs/identity/domain/user/email-proof';

import { Inject, Injectable, UnauthorizedException } from '@nestjs/common';

import { createLogger } from '@libs/core/log/logger';
import { AuthProvider } from '@libs/core/domain/enums/auth-provider.enum';
import { STATUS } from '@libs/core/infrastructure/config/types/database/status.type';
import { IUseCase } from '@libs/core/domain/interfaces/use-case.interface';
import { SignUpUseCase } from '@libs/identity/application/use-cases/auth/signup.use-case';
import {
    AUTH_SERVICE_TOKEN,
    IAuthService,
} from '@libs/identity/domain/auth/contracts/auth.service.contracts';
import {
    IUsersService,
    USER_SERVICE_TOKEN,
} from '@libs/identity/domain/user/contracts/user.service.contract';
import { statusCanSignIn } from '@libs/identity/domain/user/user-status-access';
import { TelemetryService } from '@libs/telemetry/application/services/telemetry.service';
import { environment } from '@libs/ee/configs/environment';
import { SSOProtocol } from '@libs/ee/sso/domain/interfaces/ssoConfig.interface';
import { isPublicEmailDomain } from '@libs/ee/sso/utils/sso-domain-rules.util';
import {
    ISSOConfigService,
    SSO_CONFIG_SERVICE_TOKEN,
} from '../domain/contracts/ssoConfig.service.contract';
import {
    SSOLoginRejectedError,
    SSOLoginRejection,
} from '../utils/sso-error.util';

// A successful SSO assertion is proof the IdP owns the email, so any
// pre-existing account that never finished email confirmation can be
// safely promoted. Without this, the JWT keeps status=pending and the
// web middleware redirects to /confirm-email after a valid SSO login.
const UNCONFIRMED_STATUSES: readonly STATUS[] = [
    STATUS.PENDING,
    STATUS.PENDING_EMAIL,
];

@Injectable()
export class SSOLoginUseCase implements IUseCase {
    private readonly logger = createLogger(SSOLoginUseCase.name);

    constructor(
        @Inject(AUTH_SERVICE_TOKEN)
        private readonly authService: IAuthService,
        private readonly signUpUseCase: SignUpUseCase,
        @Inject(USER_SERVICE_TOKEN)
        private readonly usersService: IUsersService,
        private readonly telemetry: TelemetryService,
        @Inject(SSO_CONFIG_SERVICE_TOKEN)
        private readonly ssoConfigService: ISSOConfigService,
    ) {}

    private async domainHeldElsewhere(
        domain: string,
        organizationId: string,
    ): Promise<boolean> {
        const activeConfigs =
            (await this.ssoConfigService.find({
                protocol: SSOProtocol.SAML,
                domains: [domain],
                active: true,
            })) || [];
        return activeConfigs.some(
            (config) =>
                config.active && config.organization?.uuid !== organizationId,
        );
    }

    async execute(profile: any, organizationId: string) {
        try {
            const { email, firstName, lastName } = profile;

            // The organization's IdP signs in only addresses on the
            // domains this organization configured, and only accounts that
            // already belong to it.
            const ssoConfig = await this.ssoConfigService.findOne({
                protocol: SSOProtocol.SAML,
                organization: { uuid: organizationId },
            });
            if (!ssoConfig?.active) {
                throw new UnauthorizedException('SSO config not found');
            }

            const emailDomain = String(email || '')
                .split('@')
                .pop()
                ?.trim()
                .toLowerCase();
            const allowedDomains = (ssoConfig.domains || []).map((d) =>
                String(d).trim().toLowerCase(),
            );
            if (!emailDomain || !allowedDomains.includes(emailDomain)) {
                throw new SSOLoginRejectedError(
                    SSOLoginRejection.EMAIL_DOMAIN_NOT_ALLOWED,
                    'SSO email domain is not configured for this organization',
                );
            }

            // Cloud: the domain rules a configuration is saved under hold at
            // sign-in too, so one saved before them signs in nobody on a
            // public mailbox domain or on a domain another organization's
            // active SSO also holds.
            if (
                environment.API_CLOUD_MODE &&
                ((await this.domainHeldElsewhere(
                    emailDomain,
                    organizationId,
                )) ||
                    isPublicEmailDomain(emailDomain))
            ) {
                throw new SSOLoginRejectedError(
                    SSOLoginRejection.EMAIL_DOMAIN_NOT_ALLOWED,
                    'SSO email domain is not allowed for this organization',
                );
            }

            let user = await this.authService.validateUser({ email });

            if (user && user.organization?.uuid !== organizationId) {
                throw new SSOLoginRejectedError(
                    SSOLoginRejection.ACCOUNT_OTHER_ORGANIZATION,
                    'SSO account belongs to another organization',
                );
            }

            // A switched-off account is refused before anything about it
            // changes.
            if (user && !statusCanSignIn(user.status)) {
                throw user.status === STATUS.REMOVED
                    ? new SSOLoginRejectedError(
                          SSOLoginRejection.ACCOUNT_REMOVED,
                          'SSO account was removed',
                      )
                    : new SSOLoginRejectedError(
                          SSOLoginRejection.ACCOUNT_INACTIVE,
                          'SSO account is inactive',
                      );
            }

            if (!user) {
                user = await this.signUpUseCase.execute(
                    {
                        email,
                        name:
                            `${firstName || ''} ${lastName || ''}`.trim() ||
                            email,
                        password: randomBytes(32)
                            .toString('base64')
                            .slice(0, 32),
                    },
                    { preVerified: true, organizationId },
                );
            } else if (
                UNCONFIRMED_STATUSES.includes(user.status as STATUS) ||
                !user.emailVerifiedAt
            ) {
                // First proof of an account created with a password: whoever
                // set that password never proved the address, so it is
                // replaced and the account's sessions end.
                const firstProof = !user.emailVerifiedAt;
                await this.usersService.update(
                    { uuid: user.uuid },
                    {
                        status: UNCONFIRMED_STATUSES.includes(
                            user.status as STATUS,
                        )
                            ? STATUS.ACTIVE
                            : user.status,
                        emailVerifiedAt: user.emailVerifiedAt ?? new Date(),
                        emailVerifiedBy:
                            user.emailVerifiedBy ?? EMAIL_PROOF.SSO,
                        ...(firstProof && {
                            password: await this.authService.hashPassword(
                                randomBytes(32).toString('base64'),
                                10,
                            ),
                        }),
                    },
                );
                if (firstProof) {
                    await this.authService.revokeSessions(user.uuid);
                }
                // Re-fetch so the freshly persisted ACTIVE status flows
                // into the issued token. `UserEntity` exposes `status` as a
                // read-only getter and relations (organization) as
                // non-enumerable, so it can be neither mutated nor spread.
                user = await this.authService.validateUser({ email });
            }

            const { accessToken, refreshToken } = await this.authService.login(
                user,
                AuthProvider.SSO,
            );

            void this.telemetry.userLoggedIn({
                userId: user.uuid,
                organizationId: user.organization?.uuid ?? organizationId,
                method: 'sso',
            });

            return {
                accessToken,
                refreshToken,
            };
        } catch (error) {
            this.logger.error({
                message: 'SSO login failed',
                error,
                context: SSOLoginUseCase.name,
                metadata: {
                    profile,
                    organizationId,
                },
                serviceName: SSOLoginUseCase.name,
            });
            throw error;
        }
    }
}
