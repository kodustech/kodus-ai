import { BadRequestException } from '@nestjs/common';
import { isDisposableEmail } from 'disposable-email-domains-js';

import { IUsersService } from '@libs/identity/domain/user/contracts/user.service.contract';

import { ISSOConfigService } from '../domain/contracts/ssoConfig.service.contract';
import { normalizeDomains } from './sso-fingerprint.util';

const PUBLIC_EMAIL_DOMAINS = new Set([
    'gmail.com',
    'googlemail.com',
    'outlook.com',
    'outlook.com.br',
    'hotmail.com',
    'hotmail.com.br',
    'hotmail.co.uk',
    'hotmail.fr',
    'hotmail.de',
    'hotmail.es',
    'hotmail.it',
    'live.com',
    'live.co.uk',
    'live.fr',
    'msn.com',
    'passport.com',
    'yahoo.com',
    'yahoo.com.br',
    'yahoo.com.ar',
    'yahoo.com.mx',
    'yahoo.co.uk',
    'yahoo.co.jp',
    'yahoo.co.in',
    'yahoo.fr',
    'yahoo.de',
    'yahoo.es',
    'yahoo.it',
    'yahoo.ca',
    'ymail.com',
    'rocketmail.com',
    'icloud.com',
    'me.com',
    'mac.com',
    'aol.com',
    'aim.com',
    'proton.me',
    'protonmail.com',
    'protonmail.ch',
    'pm.me',
    'tutanota.com',
    'tuta.io',
    'gmx.com',
    'gmx.net',
    'gmx.de',
    'gmx.at',
    'gmx.ch',
    'gmx.us',
    'web.de',
    'yandex.com',
    'yandex.ru',
    'yandex.ua',
    'ya.ru',
    'mail.ru',
    'inbox.ru',
    'list.ru',
    'bk.ru',
    'rambler.ru',
    'zoho.com',
    'zohomail.com',
    'mail.com',
    'email.com',
    'fastmail.com',
    'hey.com',
    'uol.com.br',
    'bol.com.br',
    'terra.com.br',
    'ig.com.br',
    'r7.com',
    'qq.com',
    'foxmail.com',
    '163.com',
    '126.com',
    'yeah.net',
    'sina.com',
    'naver.com',
    'daum.net',
    'hanmail.net',
    'rediffmail.com',
    'orange.fr',
    'free.fr',
    'laposte.net',
    'libero.it',
    't-online.de',
]);

export const SSO_DOMAIN_NOT_ALLOWED = 'SSO_DOMAIN_NOT_ALLOWED';
export const SSO_DOMAIN_ALREADY_CLAIMED = 'SSO_DOMAIN_ALREADY_CLAIMED';

export const isPublicEmailDomain = (domain: string): boolean =>
    PUBLIC_EMAIL_DOMAINS.has(domain) ||
    isDisposableEmail(`postmaster@${domain}`);

/** Cloud only: a shared mailbox provider cannot be bound to one organization. */
export const assertSSODomainsAllowed = (domains: string[]): void => {
    for (const domain of normalizeDomains(domains)) {
        if (isPublicEmailDomain(domain)) {
            throw new BadRequestException({
                message: `Domain ${domain} is a public email provider and cannot be used for SSO.`,
                code: SSO_DOMAIN_NOT_ALLOWED,
                details: { domain },
            });
        }
    }
};

/** A domain can be held by the active SSO of one organization. */
export const assertSSODomainsNotClaimed = async (
    ssoConfigService: Pick<ISSOConfigService, 'find'>,
    organizationId: string,
    domains: string[],
): Promise<void> => {
    for (const domain of normalizeDomains(domains)) {
        const activeConfigs = await ssoConfigService.find({
            domains: [domain],
            active: true,
        });

        const claimedElsewhere = (activeConfigs || []).some(
            (config) => config.organization?.uuid !== organizationId,
        );

        if (claimedElsewhere) {
            throw new BadRequestException({
                message: `Domain ${domain} is already used by another organization's SSO.`,
                code: SSO_DOMAIN_ALREADY_CLAIMED,
                details: { domain },
            });
        }
    }
};

/**
 * Self-hosted, where a domain is not proven through DNS: the domain belongs
 * to the organization whose people were on it first, so another workspace of
 * the instance cannot take over their sign-in.
 */
export const assertSSODomainsNotUsedElsewhere = async (
    usersService: Pick<IUsersService, 'findFirstOrganizationIdByEmailDomain'>,
    organizationId: string,
    domains: string[],
): Promise<void> => {
    for (const domain of normalizeDomains(domains)) {
        const first =
            await usersService.findFirstOrganizationIdByEmailDomain(domain);

        if (first && first !== organizationId) {
            throw new BadRequestException({
                message: `Domain ${domain} is already used by another organization's members.`,
                code: SSO_DOMAIN_ALREADY_CLAIMED,
                details: { domain },
            });
        }
    }
};
