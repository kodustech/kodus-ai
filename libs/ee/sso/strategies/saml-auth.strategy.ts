import {
    Inject,
    Injectable,
    Logger,
    UnauthorizedException,
} from '@nestjs/common';
import { PassportStrategy } from '@nestjs/passport';
import { Request } from 'express';
import { MultiSamlStrategy } from '@node-saml/passport-saml';
import { isUUID } from 'class-validator';

import {
    SSOConnectionTestSessionStatus,
    SSOProtocol,
    SSOProtocolConfigMap,
} from '@libs/ee/sso/domain/interfaces/ssoConfig.interface';
import {
    ISSOConfigService,
    SSO_CONFIG_SERVICE_TOKEN,
} from '../domain/contracts/ssoConfig.service.contract';
import { SamlAssertionLedgerService } from '../services/saml-assertion-ledger.service';
import { SSOTestSessionService } from '../services/sso-test-session.service';
import { buildApiUrl } from '../utils/api-url.util';
import { samlAssertionUse } from '../utils/saml-assertion-use';

@Injectable()
export class SamlStrategy extends PassportStrategy(MultiSamlStrategy, 'saml') {
    constructor(
        @Inject(SSO_CONFIG_SERVICE_TOKEN)
        private readonly ssoConfigService: ISSOConfigService,
        private readonly ssoTestSessionService: SSOTestSessionService,
        private readonly assertionLedger: SamlAssertionLedgerService,
    ) {
        // Boot-time heads-up. The strategy is always instantiated
        // (the SSO module is unconditionally loaded), but API_URL is
        // only consumed when an actual SSO login fires. Warning
        // (not throwing) keeps installs that don't use SSO working;
        // buildApiUrl() is the hard gate when SSO is actually
        // attempted.
        if (!process.env.API_URL) {
            Logger.warn(
                'API_URL is not set. SAML SSO callbacks will fail until ' +
                    'this is configured. Required if any organization on ' +
                    'this instance uses SSO.',
                SamlStrategy.name,
            );
        }
        super(
            {
                passReqToCallback: true,
                getSamlOptions: async (req, done) => {
                    try {
                        const organizationId = req?.params
                            ?.organizationId as string;
                        const relayState =
                            req?.body?.RelayState || req?.query?.RelayState;

                        // The id comes from the URL and the guard runs before
                        // any pipe, so it is checked here.
                        if (!organizationId || !isUUID(organizationId)) {
                            return done(
                                new Error('No Organization ID provided'),
                            );
                        }

                        if (relayState) {
                            const testSession =
                                await this.ssoTestSessionService.getSession(
                                    relayState,
                                );

                            if (
                                testSession &&
                                testSession.organizationId === organizationId &&
                                testSession.protocol === SSOProtocol.SAML &&
                                testSession.status ===
                                    SSOConnectionTestSessionStatus.PENDING
                            ) {
                                const samlConfig =
                                    testSession.providerConfig as SSOProtocolConfigMap[SSOProtocol.SAML];

                                return done(null, {
                                    entryPoint: samlConfig.entryPoint,
                                    idpCert: samlConfig.cert,
                                    idpIssuer: samlConfig.idpIssuer,
                                    issuer:
                                        samlConfig.issuer ||
                                        'kodus-orchestrator',
                                    callbackUrl: buildApiUrl(
                                        `/auth/sso/saml/callback/${organizationId}`,
                                    ),
                                    wantAssertionsSigned: false,
                                    identifierFormat:
                                        samlConfig.identifierFormat || null,
                                    signatureAlgorithm: 'sha256',
                                    disableRequestedAuthnContext: true,
                                });
                            }
                        }

                        const ssoConfig = await this.ssoConfigService.findOne({
                            protocol: SSOProtocol.SAML,
                            organization: {
                                uuid: organizationId,
                            },
                        });

                        // A switched-off configuration must not start or
                        // finish a login; test sessions are handled above.
                        if (!ssoConfig || !ssoConfig.active) {
                            return done(new Error('SSO config not found'));
                        }

                        return done(null, {
                            entryPoint: ssoConfig.providerConfig.entryPoint,
                            idpCert: ssoConfig.providerConfig.cert,
                            idpIssuer: ssoConfig.providerConfig.idpIssuer,
                            issuer:
                                ssoConfig.providerConfig.issuer ||
                                'kodus-orchestrator',
                            callbackUrl: buildApiUrl(
                                `/auth/sso/saml/callback/${organizationId}`,
                            ),
                            wantAssertionsSigned: false,
                            identifierFormat:
                                ssoConfig.providerConfig.identifierFormat ||
                                null,
                            signatureAlgorithm: 'sha256',
                            disableRequestedAuthnContext: true,
                        });
                    } catch (error) {
                        return done(error, null);
                    }
                },
            },
            (
                req: any,
                profile: any,
                done: (err: Error | null, user?: any) => void,
            ) =>
                this.validate(req, profile).then(
                    (user) => done(null, user),
                    (err) => done(err),
                ),
        );
    }

    async validate(req: Request, profile: any) {
        const email: string = profile.email || profile.nameId || profile.nameID;

        if (
            !email ||
            !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email).toLowerCase())
        ) {
            throw new UnauthorizedException('Invalid email in SAML assertion');
        }

        // An assertion signs in once: the same response posted again is refused.
        const use = samlAssertionUse(profile);
        if (!use) {
            throw new UnauthorizedException('SAML assertion has no ID');
        }
        // getSamlOptions already refused an organization id that is not one UUID.
        const organizationId = String(req.params.organizationId);
        if (!(await this.assertionLedger.useOnce(organizationId, use))) {
            throw new UnauthorizedException('SAML assertion was already used');
        }

        return {
            email,
            firstName: profile.firstName || '',
            lastName: profile.lastName || '',
            organizationId: req.params.organizationId,
        };
    }
}
