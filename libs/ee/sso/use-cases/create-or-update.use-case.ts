import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import { BadRequestException } from '@nestjs/common';

import { createLogger } from '@libs/core/log/logger';
import {
    IUsersService,
    USER_SERVICE_TOKEN,
} from '@libs/identity/domain/user/contracts/user.service.contract';
import { environment } from '@libs/ee/configs/environment';
import { TelemetryService } from '@libs/telemetry/application/services/telemetry.service';
import {
    ISSOConfigService,
    SSO_CONFIG_SERVICE_TOKEN,
} from '../domain/contracts/ssoConfig.service.contract';
import {
    SSOConnectionTestStatus,
    SSODomainVerificationRecord,
    SSOProtocol,
    SSOProtocolConfigMap,
} from '../domain/interfaces/ssoConfig.interface';
import { SSODomainVerificationService } from '../services/sso-domain-verification.service';
import { SSOTestSessionService } from '../services/sso-test-session.service';
import {
    assertSSODomainsAllowed,
    assertSSODomainsNotClaimed,
    assertSSODomainsNotUsedElsewhere,
} from '../utils/sso-domain-rules.util';
import {
    buildSSOConfigFingerprint,
    normalizeDomains,
} from '../utils/sso-fingerprint.util';

@Injectable()
export class CreateOrUpdateSSOConfigUseCase {
    private readonly logger = createLogger(CreateOrUpdateSSOConfigUseCase.name);

    constructor(
        @Inject(SSO_CONFIG_SERVICE_TOKEN)
        private readonly ssoConfigService: ISSOConfigService,
        private readonly ssoTestSessionService: SSOTestSessionService,
        private readonly ssoDomainVerificationService: SSODomainVerificationService,
        private readonly telemetry: TelemetryService,
        @Inject(USER_SERVICE_TOKEN)
        private readonly usersService: IUsersService,
    ) {}

    async execute(params: {
        organizationId: string;
        uuid?: string;
        protocol?: SSOProtocol;
        providerConfig?: SSOProtocolConfigMap[SSOProtocol];
        active?: boolean;
        domains?: string[];
        testSessionId?: string;
        userId?: string;
        userEmail?: string;
    }) {
        const {
            organizationId,
            uuid,
            protocol,
            providerConfig,
            active,
            domains,
            testSessionId,
            userId,
            userEmail,
        } = params;

        const currentUserDomain = String(userEmail || '')
            .split('@')
            .pop()
            ?.trim()
            .toLowerCase();

        const resolveVerifiedDomains = async (params: {
            organizationId: string;
            domains: string[];
            persistedRecords?: SSODomainVerificationRecord[];
            /** Keep only the persisted records proven through DNS. */
            dnsRecordsOnly?: boolean;
        }): Promise<SSODomainVerificationRecord[]> => {
            const persistedByDomain = new Map(
                (params.persistedRecords || [])
                    .filter(
                        (record) =>
                            !params.dnsRecordsOnly || record.method === 'dns',
                    )
                    .map((record) => [record.domain, record]),
            );

            const resolvedRecords: SSODomainVerificationRecord[] = [];

            for (const domain of params.domains) {
                const persisted = persistedByDomain.get(domain);

                if (persisted) {
                    resolvedRecords.push(persisted);
                    continue;
                }

                // Self-hosted trusts its own accounts. On cloud the admin's
                // own domain goes through the same DNS verification as any
                // other domain.
                if (
                    !environment.API_CLOUD_MODE &&
                    currentUserDomain &&
                    domain === currentUserDomain
                ) {
                    resolvedRecords.push({
                        domain,
                        verifiedAt: new Date(),
                        verifiedByEmail: String(userEmail).toLowerCase(),
                    });
                    continue;
                }

                let cached =
                    await this.ssoDomainVerificationService.getDomainVerificationStatus(
                        {
                            organizationId: params.organizationId,
                            domain,
                        },
                    );

                // Cloud: the check may have run on another replica, or before
                // a restart. The record in the domain's DNS is the proof, so
                // it is read again here.
                if (!cached && environment.API_CLOUD_MODE) {
                    const check =
                        await this.ssoDomainVerificationService.checkDomainVerification(
                            {
                                organizationId: params.organizationId,
                                domain,
                                requestedBy: userEmail,
                            },
                        );
                    if (check.verified) {
                        cached = {
                            domain,
                            verifiedAt: check.verifiedAt,
                            verifiedByEmail: userEmail
                                ? String(userEmail).toLowerCase()
                                : undefined,
                            method: 'dns',
                        };
                    }
                }

                if (!cached) {
                    throw new BadRequestException({
                        message: `Domain ${domain} must be verified before enabling SSO.`,
                        code: 'SSO_DOMAIN_VERIFICATION_REQUIRED',
                        details: {
                            domain,
                        },
                    });
                }

                resolvedRecords.push(cached);
            }

            return resolvedRecords;
        };

        const assertDomainRules = async (domainsToCheck: string[]) => {
            if (!environment.API_CLOUD_MODE || !domainsToCheck.length) {
                return;
            }

            assertSSODomainsAllowed(domainsToCheck);
            await assertSSODomainsNotClaimed(
                this.ssoConfigService,
                organizationId,
                domainsToCheck,
            );
        };

        // Self-hosted: only domains that start to sign people in are checked,
        // so a configuration already on can still be edited.
        const assertSelfHostedDomainRules = async (
            domainsToCheck: string[],
        ) => {
            if (environment.API_CLOUD_MODE || !domainsToCheck.length) {
                return;
            }

            await assertSSODomainsNotClaimed(
                this.ssoConfigService,
                organizationId,
                domainsToCheck,
            );
            await assertSSODomainsNotUsedElsewhere(
                this.usersService,
                organizationId,
                domainsToCheck,
            );
        };

        if (uuid) {
            const ssoConfig = await this.ssoConfigService.findOne({
                uuid,
                organization: {
                    uuid: organizationId,
                },
            });

            if (!ssoConfig) {
                this.logger.error({
                    message: 'SSOConfig not found',
                    context: CreateOrUpdateSSOConfigUseCase.name,
                    metadata: { uuid, organizationId },
                });
                throw new NotFoundException('SSO config not found');
            }

            const targetProtocol = protocol || ssoConfig.protocol;
            const targetProviderConfig =
                providerConfig || ssoConfig.providerConfig;
            const targetDomains = normalizeDomains(
                domains || ssoConfig.domains,
            );
            const targetActive = active ?? ssoConfig.active;
            const targetFingerprint = buildSSOConfigFingerprint({
                protocol: targetProtocol,
                providerConfig: targetProviderConfig,
                domains: targetDomains,
            });

            // Switching off or re-saving an inactive config with the domains
            // it already had stays possible; anything that adds a domain or
            // turns the config on goes through the rules.
            const persistedDomains = new Set(
                normalizeDomains(ssoConfig.domains || []),
            );
            await assertDomainRules(
                targetActive
                    ? targetDomains
                    : targetDomains.filter(
                          (domain) => !persistedDomains.has(domain),
                      ),
            );

            if (targetActive) {
                await assertSelfHostedDomainRules(
                    ssoConfig.active
                        ? targetDomains.filter(
                              (domain) => !persistedDomains.has(domain),
                          )
                        : targetDomains,
                );
            }

            let nextConnectionTest = ssoConfig.connectionTest;
            const persistedDomainVerificationRecords =
                ssoConfig.domainVerification?.verifiedDomains || [];
            let nextDomainVerification = ssoConfig.domainVerification;

            if (targetActive) {
                // On cloud, turning an inactive config on proves its domains
                // through DNS again: a domain proven another way earlier is
                // read from its TXT record now.
                const verifiedDomains = await resolveVerifiedDomains({
                    organizationId,
                    domains: targetDomains,
                    persistedRecords: persistedDomainVerificationRecords,
                    dnsRecordsOnly:
                        environment.API_CLOUD_MODE && !ssoConfig.active,
                });
                nextDomainVerification = {
                    verifiedDomains,
                };

                if (testSessionId) {
                    const testSession =
                        await this.ssoTestSessionService.getSession(
                            testSessionId,
                        );

                    if (
                        !testSession ||
                        testSession.organizationId !== organizationId ||
                        testSession.configFingerprint !== targetFingerprint ||
                        testSession.status !== 'success'
                    ) {
                        throw new BadRequestException({
                            message:
                                'Run a successful SSO connection test before enabling SSO.',
                            code: 'SSO_TEST_REQUIRED',
                        });
                    }

                    nextConnectionTest = {
                        ...this.ssoTestSessionService.toConnectionTestMetadata(
                            testSession,
                        ),
                        testedBy: testSession.createdBy || userId,
                    };
                }

                const hasValidPersistedTest =
                    nextConnectionTest?.status ===
                        SSOConnectionTestStatus.SUCCESS &&
                    nextConnectionTest?.configFingerprint === targetFingerprint;

                if (!hasValidPersistedTest) {
                    throw new BadRequestException({
                        message:
                            'Run a successful SSO connection test before enabling SSO.',
                        code: 'SSO_TEST_REQUIRED',
                    });
                }
            }

            if (!targetActive) {
                const targetDomainsSet = new Set(targetDomains);

                nextDomainVerification = {
                    verifiedDomains: persistedDomainVerificationRecords.filter(
                        (record) => targetDomainsSet.has(record.domain),
                    ),
                };
            }

            if (
                nextConnectionTest?.configFingerprint &&
                nextConnectionTest.configFingerprint !== targetFingerprint
            ) {
                nextConnectionTest = undefined;
            }

            const updated = await this.ssoConfigService.update(ssoConfig.uuid, {
                protocol: targetProtocol,
                providerConfig: targetProviderConfig,
                active: targetActive,
                domains: targetDomains,
                connectionTest: nextConnectionTest,
                domainVerification: nextDomainVerification,
            });

            this.logger.log({
                message: 'SSO config updated successfully',
                context: CreateOrUpdateSSOConfigUseCase.name,
                metadata: { uuid: updated.uuid, organizationId },
            });

            void this.telemetry.ssoConfigured({
                organizationId,
                actorUserId: userId,
                protocol: targetProtocol,
                active: targetActive,
                domainCount: targetDomains.length,
            });

            return updated.toJson();
        }

        if (!protocol || !providerConfig || !domains) {
            this.logger.error({
                message: 'Missing required fields for SSO config creation',
                context: CreateOrUpdateSSOConfigUseCase.name,
                metadata: { protocol, providerConfig, domains },
            });
            throw new BadRequestException('Missing required fields');
        }

        const normalizedDomains = normalizeDomains(domains);
        const targetActive = active ?? true;
        const targetFingerprint = buildSSOConfigFingerprint({
            protocol,
            providerConfig,
            domains: normalizedDomains,
        });

        await assertDomainRules(normalizedDomains);
        if (targetActive) {
            await assertSelfHostedDomainRules(normalizedDomains);
        }

        let connectionTest;
        let domainVerification;

        if (targetActive) {
            const verifiedDomains = await resolveVerifiedDomains({
                organizationId,
                domains: normalizedDomains,
            });
            domainVerification = {
                verifiedDomains,
            };

            if (!testSessionId) {
                throw new BadRequestException({
                    message:
                        'Run a successful SSO connection test before enabling SSO.',
                    code: 'SSO_TEST_REQUIRED',
                });
            }

            const testSession =
                await this.ssoTestSessionService.getSession(testSessionId);

            if (
                !testSession ||
                testSession.organizationId !== organizationId ||
                testSession.configFingerprint !== targetFingerprint ||
                testSession.status !== 'success'
            ) {
                throw new BadRequestException({
                    message:
                        'Run a successful SSO connection test before enabling SSO.',
                    code: 'SSO_TEST_REQUIRED',
                });
            }

            connectionTest = {
                ...this.ssoTestSessionService.toConnectionTestMetadata(
                    testSession,
                ),
                testedBy: testSession.createdBy || userId,
            };
        }

        const created = await this.ssoConfigService.create({
            protocol,
            providerConfig,
            active: targetActive,
            organization: {
                uuid: organizationId,
            },
            domains: normalizedDomains,
            connectionTest,
            domainVerification,
        });

        this.logger.log({
            message: 'SSO config created successfully',
            context: CreateOrUpdateSSOConfigUseCase.name,
            metadata: { uuid: created.uuid, organizationId },
        });

        void this.telemetry.ssoConfigured({
            organizationId,
            actorUserId: userId,
            protocol,
            active: targetActive,
            domainCount: normalizedDomains.length,
        });

        return created.toJson();
    }
}
