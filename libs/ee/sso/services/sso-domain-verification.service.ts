import { createHash, randomUUID } from 'crypto';
import { promises as dnsPromises } from 'dns';

import { createLogger } from '@libs/core/log/logger';
import { NotificationService } from '@libs/notifications/application/notification.service';
import { NotificationEvent } from '@libs/notifications/domain/catalog/events';
import { CacheService } from '@libs/core/cache/cache.service';
import { environment } from '@libs/ee/configs/environment';
import {
    BadRequestException,
    Inject,
    Injectable,
    NotFoundException,
} from '@nestjs/common';

import {
    ISSOConfigService,
    SSO_CONFIG_SERVICE_TOKEN,
} from '../domain/contracts/ssoConfig.service.contract';
import { SSODomainVerificationRecord } from '../domain/interfaces/ssoConfig.interface';
import {
    assertSSODomainsAllowed,
    assertSSODomainsNotClaimed,
} from '../utils/sso-domain-rules.util';
import { normalizeDomains } from '../utils/sso-fingerprint.util';

const DOMAIN_VERIFICATION_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;
const DOMAIN_VERIFICATION_STATUS_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const TOKEN_KEY_PREFIX = 'sso:domain-verification:token';
const STATUS_KEY_PREFIX = 'sso:domain-verification:status';

/** Name under the domain where the TXT record is published. */
export const DNS_VERIFICATION_LABEL = '_kodus-verification';
const DNS_VERIFICATION_VALUE_PREFIX = 'kodus-verification=';
const DNS_LOOKUP_TIMEOUT_MS = 3000;

export type DomainDnsRecord = { type: 'TXT'; name: string; value: string };

export type DomainDnsCheck =
    | { verified: true; domain: string; verifiedAt: Date }
    | {
          verified: false;
          domain: string;
          reason: 'not_found' | 'other_value' | 'lookup_failed';
          record: DomainDnsRecord;
      };

/** Reads the TXT records at a name; each record arrives in chunks. */
export type TxtResolver = (name: string) => Promise<string[][]>;

const defaultTxtResolver: TxtResolver = (name) => {
    const resolver = new dnsPromises.Resolver({
        timeout: DNS_LOOKUP_TIMEOUT_MS,
        tries: 2,
    });
    return resolver.resolveTxt(name);
};

/** DNS answers that mean "no such record", as opposed to "could not ask". */
const NO_RECORD_CODES = new Set(['ENOTFOUND', 'ENODATA', 'NXDOMAIN']);

interface PendingDomainVerificationToken {
    token: string;
    organizationId: string;
    organizationName: string;
    domain: string;
    contactEmail: string;
    requestedBy?: string;
    createdAt: string;
}

@Injectable()
export class SSODomainVerificationService {
    private readonly logger = createLogger(SSODomainVerificationService.name);

    /** Replaced in tests; the default asks the host's resolver. */
    resolveTxt: TxtResolver = defaultTxtResolver;

    constructor(
        private readonly cacheService: CacheService,
        private readonly notificationService: NotificationService,
        @Inject(SSO_CONFIG_SERVICE_TOKEN)
        private readonly ssoConfigService: ISSOConfigService,
    ) {}

    private tokenKey(token: string): string {
        return `${TOKEN_KEY_PREFIX}:${token}`;
    }

    private statusKey(organizationId: string, domain: string): string {
        return `${STATUS_KEY_PREFIX}:${organizationId}:${domain}`;
    }

    /**
     * The TXT record that proves an organization controls a domain on cloud.
     * Derived, not stored: the same organization and domain always get the
     * same value, on every replica and after any restart, so a record the
     * customer published keeps working. It does not need to be secret: only
     * whoever controls the domain's DNS can publish it, and it names one
     * organization.
     */
    dnsRecordFor(organizationId: string, domain: string): DomainDnsRecord {
        const normalizedDomain = this.normalizeDomain(domain);
        const digest = createHash('sha256')
            .update(`kodus-sso-domain:v1:${organizationId}:${normalizedDomain}`)
            .digest('hex');
        return {
            type: 'TXT',
            name: `${DNS_VERIFICATION_LABEL}.${normalizedDomain}`,
            value: `${DNS_VERIFICATION_VALUE_PREFIX}${digest}`,
        };
    }

    /**
     * Cloud: looks the record up in the domain's DNS now. A match records the
     * domain as verified for the organization; anything else says why not.
     * The domain rules are checked first, so a public mailbox domain or one
     * another organization holds is never looked up.
     */
    async checkDomainVerification(params: {
        organizationId: string;
        domain: string;
        requestedBy?: string;
    }): Promise<DomainDnsCheck> {
        const domain = this.normalizeDomain(params.domain);
        if (!domain) {
            throw new BadRequestException('Domain is required');
        }

        assertSSODomainsAllowed([domain]);
        await assertSSODomainsNotClaimed(
            this.ssoConfigService,
            params.organizationId,
            [domain],
        );

        const record = this.dnsRecordFor(params.organizationId, domain);

        let values: string[];
        try {
            values = (await this.resolveTxt(record.name)).map((chunks) =>
                chunks.join(''),
            );
        } catch (error) {
            const code = (error as { code?: string })?.code;
            if (code && NO_RECORD_CODES.has(code)) {
                return { verified: false, domain, reason: 'not_found', record };
            }
            this.logger.warn({
                message: 'SSO domain DNS lookup failed',
                context: SSODomainVerificationService.name,
                metadata: { domain, code },
            });
            return { verified: false, domain, reason: 'lookup_failed', record };
        }

        if (!values.some((value) => value.trim() === record.value)) {
            const ours = values.some((value) =>
                value.trim().startsWith(DNS_VERIFICATION_VALUE_PREFIX),
            );
            return {
                verified: false,
                domain,
                reason: ours ? 'other_value' : 'not_found',
                record,
            };
        }

        const verified: SSODomainVerificationRecord = {
            domain,
            verifiedAt: new Date(),
            verifiedByEmail: params.requestedBy?.trim().toLowerCase(),
            method: 'dns',
        };
        await this.cacheService.addToCache(
            this.statusKey(params.organizationId, domain),
            verified,
            DOMAIN_VERIFICATION_STATUS_TTL_MS,
        );
        return { verified: true, domain, verifiedAt: verified.verifiedAt };
    }

    normalizeDomain(domain: string): string {
        return normalizeDomains([domain])[0];
    }

    private assertDomainContactEmail(
        domain: string,
        contactEmail: string,
        options: { requireDomainMatch?: boolean } = {},
    ): void {
        const { requireDomainMatch = true } = options;
        const normalizedDomain = this.normalizeDomain(domain);
        const normalizedEmail = String(contactEmail || '')
            .trim()
            .toLowerCase();

        if (!normalizedDomain) {
            throw new BadRequestException('Domain is required');
        }

        if (
            !normalizedEmail ||
            !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail)
        ) {
            throw new BadRequestException('A valid contact email is required');
        }

        // Cloud only: prove the requester controls email at the domain by
        // requiring the contact to live at it (we'll actually send a
        // verification link there). In self-hosted there's no email
        // handshake, so the address is just audit metadata — admins
        // legitimately want to use their own work email even when the
        // SSO domain belongs to a different brand they manage.
        if (
            requireDomainMatch &&
            !normalizedEmail.endsWith(`@${normalizedDomain}`)
        ) {
            throw new BadRequestException(
                'The contact email must belong to the domain being verified.',
            );
        }
    }

    async requestDomainVerification(params: {
        organizationId: string;
        organizationName: string;
        domain: string;
        contactEmail: string;
        requestedBy?: string;
    }) {
        const normalizedDomain = this.normalizeDomain(params.domain);
        const normalizedEmail = String(params.contactEmail || '')
            .trim()
            .toLowerCase();

        // Cloud: the proof is a TXT record in the domain's DNS, which only
        // whoever runs the domain can publish. A mailbox at the domain is not
        // enough (any member of the company has one), so no email is sent:
        // the answer is the record to publish, checked by
        // `checkDomainVerification`.
        if (environment.API_CLOUD_MODE) {
            if (!normalizedDomain) {
                throw new BadRequestException('Domain is required');
            }
            assertSSODomainsAllowed([normalizedDomain]);
            await assertSSODomainsNotClaimed(
                this.ssoConfigService,
                params.organizationId,
                [normalizedDomain],
            );
            return {
                domain: normalizedDomain,
                method: 'dns' as const,
                record: this.dnsRecordFor(
                    params.organizationId,
                    normalizedDomain,
                ),
            };
        }

        this.assertDomainContactEmail(normalizedDomain, normalizedEmail, {
            requireDomainMatch: false,
        });

        // Self-hosted skip: in self-hosted mode the deployment is
        // single-tenant and the admin already controls the box (DB,
        // secrets, SSH). Asking them to prove they control email at the
        // domain via an out-of-band Resend/Customer.io handshake adds
        // no real security but blocks SSO setup behind a SaaS email
        // provider they may not want to configure. Mirrors the email-
        // confirmation skip in join-organization.use-case.ts.
        if (!environment.API_CLOUD_MODE) {
            const record: SSODomainVerificationRecord = {
                domain: normalizedDomain,
                verifiedByEmail: normalizedEmail,
                verifiedAt: new Date(),
            };

            await this.cacheService.addToCache(
                this.statusKey(params.organizationId, normalizedDomain),
                record,
                DOMAIN_VERIFICATION_STATUS_TTL_MS,
            );

            this.logger.log({
                message: 'SSO domain auto-verified (self-hosted mode)',
                context: SSODomainVerificationService.name,
                serviceName: SSODomainVerificationService.name,
                metadata: {
                    organizationId: params.organizationId,
                    domain: normalizedDomain,
                    contactEmail: normalizedEmail,
                    requestedBy: params.requestedBy,
                },
            });

            return {
                domain: normalizedDomain,
                contactEmail: normalizedEmail,
                sent: false,
            };
        }

        const token = randomUUID();
        const payload: PendingDomainVerificationToken = {
            token,
            organizationId: params.organizationId,
            organizationName: params.organizationName,
            domain: normalizedDomain,
            contactEmail: normalizedEmail,
            requestedBy: params.requestedBy,
            createdAt: new Date().toISOString(),
        };

        await this.cacheService.addToCache(
            this.tokenKey(token),
            payload,
            DOMAIN_VERIFICATION_TOKEN_TTL_MS,
        );

        await this.notificationService.emit({
            event: NotificationEvent.SSO_DOMAIN_VERIFICATION,
            payload: {
                token,
                email: normalizedEmail,
                organizationName: params.organizationName,
                domain: normalizedDomain,
            },
            organizationId: params.organizationId,
            // The contact email may not yet be a registered user (the
            // whole point of the flow), so address by email and let the
            // dispatcher fall back to email-only delivery if needed.
            recipients: { kind: 'email', email: normalizedEmail },
        });

        return {
            domain: normalizedDomain,
            contactEmail: normalizedEmail,
            sent: true,
        };
    }

    async confirmDomainVerification(
        token: string,
    ): Promise<SSODomainVerificationRecord> {
        // Cloud proves a domain by its DNS only: an emailed link proves an
        // inbox, which any member of the company has.
        if (environment.API_CLOUD_MODE) {
            throw new NotFoundException({
                message: 'Domain verification token not found or expired.',
                code: 'SSO_DOMAIN_VERIFICATION_TOKEN_INVALID',
            });
        }

        const payload =
            await this.cacheService.getFromCache<PendingDomainVerificationToken>(
                this.tokenKey(token),
            );

        if (!payload) {
            throw new NotFoundException({
                message: 'Domain verification token not found or expired.',
                code: 'SSO_DOMAIN_VERIFICATION_TOKEN_INVALID',
            });
        }

        const record: SSODomainVerificationRecord = {
            domain: payload.domain,
            verifiedByEmail: payload.contactEmail,
            verifiedAt: new Date(),
            method: 'email',
        };

        await this.cacheService.addToCache(
            this.statusKey(payload.organizationId, payload.domain),
            record,
            DOMAIN_VERIFICATION_STATUS_TTL_MS,
        );

        await this.cacheService.removeFromCache(this.tokenKey(token));

        return record;
    }

    async getDomainVerificationStatus(params: {
        organizationId: string;
        domain: string;
    }): Promise<SSODomainVerificationRecord | null> {
        const domain = this.normalizeDomain(params.domain);

        if (!domain) {
            return null;
        }

        const record =
            await this.cacheService.getFromCache<SSODomainVerificationRecord>(
                this.statusKey(params.organizationId, domain),
            );

        // Cloud: only a record its DNS check wrote counts; one an email link
        // wrote is no proof there.
        if (environment.API_CLOUD_MODE && record?.method !== 'dns') {
            return null;
        }

        return record;
    }

    async getDomainsVerificationStatus(params: {
        organizationId: string;
        domains: string[];
    }) {
        const uniqueDomains = [
            ...new Set(normalizeDomains(params.domains || [])),
        ];

        const entries = await Promise.all(
            uniqueDomains.map(async (domain) => {
                const record = await this.getDomainVerificationStatus({
                    organizationId: params.organizationId,
                    domain,
                });

                return {
                    domain,
                    verified: Boolean(record),
                    verifiedAt: record?.verifiedAt,
                    verifiedByEmail: record?.verifiedByEmail,
                };
            }),
        );

        return entries;
    }
}
