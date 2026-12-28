import { BadRequestException, NotFoundException } from '@nestjs/common';

// environment.ts is gitignored; mock it so the suite runs without the file and
// so we can toggle cloud vs self-hosted per test. We import the mocked object
// below and mutate API_CLOUD_MODE — the service reads the same reference.
jest.mock('@libs/ee/configs/environment', () => ({
    environment: { API_CLOUD_MODE: true },
}));

import { environment } from '@libs/ee/configs/environment';
import { SSODomainVerificationService } from './sso-domain-verification.service';

// In-memory cache so the request→confirm→status token lifecycle is real.
function makeCache() {
    const store = new Map<string, unknown>();
    return {
        store,
        addToCache: jest.fn(async (k: string, v: unknown) => {
            store.set(k, v);
        }),
        getFromCache: jest.fn(async (k: string) => store.get(k) ?? null),
        removeFromCache: jest.fn(async (k: string) => {
            store.delete(k);
        }),
    };
}

// Guards the CLOUD-ONLY SSO domain-verification flow (requireDomainMatch +
// emailed-token handshake) that the self-hosted E2E never exercises — it
// auto-verifies. See sso-domain-verification.service.ts:104/114.
describe('SSODomainVerificationService', () => {
    const orgTeam = {
        organizationId: 'org-1',
        organizationName: 'Acme',
        domain: 'acme.com',
    };

    const make = () => {
        const cache = makeCache();
        const notification = { emit: jest.fn(async () => {}) };
        const ssoConfigService = { find: jest.fn(async () => [] as any[]) };
        const svc = new SSODomainVerificationService(
            cache as any,
            notification as any,
            ssoConfigService as any,
        );
        return { svc, cache, notification, ssoConfigService };
    };


    beforeEach(() => {
        (environment as any).API_CLOUD_MODE = true;
    });

    describe('cloud mode (API_CLOUD_MODE=true)', () => {
        it('refuses a public email provider domain', async () => {
            const { svc, notification } = make();
            await expect(
                svc.requestDomainVerification({
                    organizationId: orgTeam.organizationId,
                    organizationName: orgTeam.organizationName,
                    domain: 'Gmail.com',
                    contactEmail: 'someone@gmail.com',
                }),
            ).rejects.toMatchObject({
                response: expect.objectContaining({
                    code: 'SSO_DOMAIN_NOT_ALLOWED',
                }),
            });
            expect(notification.emit).not.toHaveBeenCalled();
        });

        it('refuses a disposable email domain', async () => {
            const { svc } = make();
            await expect(
                svc.requestDomainVerification({
                    organizationId: orgTeam.organizationId,
                    organizationName: orgTeam.organizationName,
                    domain: 'mailinator.com',
                    contactEmail: 'someone@mailinator.com',
                }),
            ).rejects.toMatchObject({
                response: expect.objectContaining({
                    code: 'SSO_DOMAIN_NOT_ALLOWED',
                }),
            });
        });

        it('refuses a domain held by the active SSO of another organization', async () => {
            const { svc, notification, ssoConfigService } = make();
            ssoConfigService.find.mockResolvedValue([
                { active: true, organization: { uuid: 'org-2' } },
            ]);
            await expect(
                svc.requestDomainVerification({
                    organizationId: orgTeam.organizationId,
                    organizationName: orgTeam.organizationName,
                    domain: 'acme.com',
                    contactEmail: 'admin@acme.com',
                }),
            ).rejects.toMatchObject({
                response: expect.objectContaining({
                    code: 'SSO_DOMAIN_ALREADY_CLAIMED',
                }),
            });
            expect(ssoConfigService.find).toHaveBeenCalledWith({
                domains: ['acme.com'],
                active: true,
            });
            expect(notification.emit).not.toHaveBeenCalled();
        });

        it('lets the organization that already holds the domain verify it again', async () => {
            const { svc, ssoConfigService } = make();
            ssoConfigService.find.mockResolvedValue([
                { active: true, organization: { uuid: 'org-1' } },
            ]);
            const res: any = await svc.requestDomainVerification({
                organizationId: orgTeam.organizationId,
                organizationName: orgTeam.organizationName,
                domain: 'acme.com',
                contactEmail: '',
            });
            expect(res.record.name).toBe('_kodus-verification.acme.com');
        });

        it('sends no email: it answers the TXT record to publish, and the domain is not verified yet', async () => {
            const { svc, notification } = make();
            const res: any = await svc.requestDomainVerification({
                organizationId: orgTeam.organizationId,
                organizationName: orgTeam.organizationName,
                domain: 'Acme.com',
                contactEmail: 'admin@acme.com',
            });
            expect(notification.emit).not.toHaveBeenCalled();
            expect(res).toEqual({
                domain: 'acme.com',
                method: 'dns',
                record: svc.dnsRecordFor('org-1', 'acme.com'),
            });
            expect(res.sent).toBeUndefined();
            expect(
                await svc.getDomainVerificationStatus({
                    organizationId: 'org-1',
                    domain: 'acme.com',
                }),
            ).toBeNull();
        });

        it('gives the same record to the same organization and domain, and another to another organization', () => {
            const { svc } = make();
            const a = svc.dnsRecordFor('org-1', 'acme.com');
            expect(svc.dnsRecordFor('org-1', 'ACME.com')).toEqual(a);
            expect(svc.dnsRecordFor('org-2', 'acme.com').value).not.toBe(
                a.value,
            );
            expect(a.value).toMatch(/^kodus-verification=[0-9a-f]{64}$/);
        });

        describe('checkDomainVerification', () => {
            const check = (svc: SSODomainVerificationService) =>
                svc.checkDomainVerification({
                    organizationId: 'org-1',
                    domain: 'acme.com',
                    requestedBy: 'Admin@Acme.com',
                });

            it('verifies the domain when its TXT record carries the organization’s value', async () => {
                const { svc } = make();
                const record = svc.dnsRecordFor('org-1', 'acme.com');
                svc.resolveTxt = jest.fn(async (name: string) => {
                    expect(name).toBe('_kodus-verification.acme.com');
                    return [['v=spf1 -all'], [record.value]];
                });
                await expect(check(svc)).resolves.toMatchObject({
                    verified: true,
                    domain: 'acme.com',
                });
                expect(
                    await svc.getDomainVerificationStatus({
                        organizationId: 'org-1',
                        domain: 'acme.com',
                    }),
                ).toMatchObject({
                    method: 'dns',
                    verifiedByEmail: 'admin@acme.com',
                });
            });

            it('joins a value the DNS answer split in chunks', async () => {
                const { svc } = make();
                const { value } = svc.dnsRecordFor('org-1', 'acme.com');
                svc.resolveTxt = jest.fn(async () => [
                    [value.slice(0, 30), value.slice(30)],
                ]);
                await expect(check(svc)).resolves.toMatchObject({
                    verified: true,
                });
            });

            it('refuses the value of another organization, saying so', async () => {
                const { svc } = make();
                const other = svc.dnsRecordFor('org-2', 'acme.com');
                svc.resolveTxt = jest.fn(async () => [[other.value]]);
                await expect(check(svc)).resolves.toMatchObject({
                    verified: false,
                    reason: 'other_value',
                    record: svc.dnsRecordFor('org-1', 'acme.com'),
                });
                expect(
                    await svc.getDomainVerificationStatus({
                        organizationId: 'org-1',
                        domain: 'acme.com',
                    }),
                ).toBeNull();
            });

            it.each(['ENOTFOUND', 'ENODATA'])(
                'answers not_found when the name has no record (%s)',
                async (code) => {
                    const { svc } = make();
                    svc.resolveTxt = jest.fn(async () => {
                        throw Object.assign(new Error('x'), { code });
                    });
                    await expect(check(svc)).resolves.toMatchObject({
                        verified: false,
                        reason: 'not_found',
                    });
                },
            );

            it('answers lookup_failed when the DNS could not be asked', async () => {
                const { svc } = make();
                svc.resolveTxt = jest.fn(async () => {
                    throw Object.assign(new Error('x'), { code: 'ETIMEOUT' });
                });
                await expect(check(svc)).resolves.toMatchObject({
                    verified: false,
                    reason: 'lookup_failed',
                });
            });

            it('never looks up a public mailbox domain or one another organization holds', async () => {
                const { svc, ssoConfigService } = make();
                svc.resolveTxt = jest.fn();
                await expect(
                    svc.checkDomainVerification({
                        organizationId: 'org-1',
                        domain: 'gmail.com',
                    }),
                ).rejects.toBeInstanceOf(BadRequestException);
                ssoConfigService.find.mockResolvedValue([
                    { active: true, organization: { uuid: 'org-2' } },
                ]);
                await expect(check(svc)).rejects.toBeInstanceOf(
                    BadRequestException,
                );
                expect(svc.resolveTxt).not.toHaveBeenCalled();
            });
        });

        it('counts only a record its DNS check wrote, not one an email link wrote', async () => {
            const { svc, cache } = make();
            const key = (domain: string) =>
                `${(svc as any).statusKey(orgTeam.organizationId, domain)}`;
            cache.store.set(key('acme.com'), {
                domain: 'acme.com',
                verifiedAt: new Date(),
                method: 'email',
            });
            cache.store.set(key('beta.com'), {
                domain: 'beta.com',
                verifiedAt: new Date(),
            });
            cache.store.set(key('gamma.com'), {
                domain: 'gamma.com',
                verifiedAt: new Date(),
                method: 'dns',
            });

            const status = (domain: string) =>
                svc.getDomainVerificationStatus({
                    organizationId: orgTeam.organizationId,
                    domain,
                });
            expect(await status('acme.com')).toBeNull();
            expect(await status('beta.com')).toBeNull();
            expect(await status('gamma.com')).toMatchObject({ method: 'dns' });
        });

        it('refuses an emailed verification link, even one still pending', async () => {
            const { svc, cache } = make();
            cache.store.set((svc as any).tokenKey('pending-token'), {
                organizationId: orgTeam.organizationId,
                domain: 'acme.com',
                contactEmail: 'admin@acme.com',
            });

            await expect(
                svc.confirmDomainVerification('pending-token'),
            ).rejects.toBeInstanceOf(NotFoundException);
            expect(
                cache.store.has(
                    (svc as any).statusKey(orgTeam.organizationId, 'acme.com'),
                ),
            ).toBe(false);
        });

        it('rejects an unknown/expired token on confirm', async () => {
            const { svc } = make();
            await expect(
                svc.confirmDomainVerification('not-a-real-token'),
            ).rejects.toBeInstanceOf(NotFoundException);
        });
    });

    describe('self-hosted mode (API_CLOUD_MODE=false)', () => {
        beforeEach(() => {
            (environment as any).API_CLOUD_MODE = false;
        });

        it('does not apply the cloud domain rules', async () => {
            const { svc, ssoConfigService } = make();
            ssoConfigService.find.mockResolvedValue([
                { active: true, organization: { uuid: 'org-2' } },
            ]);
            await expect(
                svc.requestDomainVerification({
                    organizationId: orgTeam.organizationId,
                    organizationName: orgTeam.organizationName,
                    domain: 'gmail.com',
                    contactEmail: 'admin@gmail.com',
                }),
            ).resolves.toMatchObject({ domain: 'gmail.com', sent: false });
            expect(ssoConfigService.find).not.toHaveBeenCalled();
        });

        it('auto-verifies without emailing a token', async () => {
            const { svc, notification } = make();
            const res = await svc.requestDomainVerification({
                organizationId: orgTeam.organizationId,
                organizationName: orgTeam.organizationName,
                domain: 'acme.com',
                contactEmail: 'admin@acme.com',
            });
            expect(res.sent).toBe(false);
            expect(notification.emit).not.toHaveBeenCalled();
            // Verified immediately — no confirm step.
            const status = await svc.getDomainVerificationStatus({
                organizationId: orgTeam.organizationId,
                domain: 'acme.com',
            });
            expect(status?.verifiedByEmail).toBe('admin@acme.com');
        });

        it('still confirms an emailed link and counts the record it writes', async () => {
            const { svc, cache } = make();
            cache.store.set((svc as any).tokenKey('pending-token'), {
                organizationId: orgTeam.organizationId,
                domain: 'acme.com',
                contactEmail: 'admin@acme.com',
            });

            await expect(
                svc.confirmDomainVerification('pending-token'),
            ).resolves.toMatchObject({ domain: 'acme.com', method: 'email' });
            await expect(
                svc.getDomainVerificationStatus({
                    organizationId: orgTeam.organizationId,
                    domain: 'acme.com',
                }),
            ).resolves.toMatchObject({ method: 'email' });
        });

        it('allows a contact email outside the SSO domain (no requireDomainMatch)', async () => {
            const { svc, notification } = make();
            const res = await svc.requestDomainVerification({
                organizationId: orgTeam.organizationId,
                organizationName: orgTeam.organizationName,
                domain: 'acme.com',
                contactEmail: 'admin@my-msp.com',
            });
            expect(res.sent).toBe(false);
            expect(notification.emit).not.toHaveBeenCalled();
        });

        it('still rejects a missing/invalid email or a missing domain (shape validation stays)', async () => {
            const { svc, notification } = make();
            for (const [domain, contactEmail] of [
                ['acme.com', ''],
                ['acme.com', 'not-an-email'],
                ['', 'admin@acme.com'],
            ]) {
                await expect(
                    svc.requestDomainVerification({
                        organizationId: orgTeam.organizationId,
                        organizationName: orgTeam.organizationName,
                        domain,
                        contactEmail,
                    }),
                ).rejects.toBeInstanceOf(BadRequestException);
            }
            expect(notification.emit).not.toHaveBeenCalled();
        });
    });

    describe('getDomainsVerificationStatus', () => {
        it('reports verified/unverified per domain', async () => {
            const { svc } = make();
            const { value } = svc.dnsRecordFor(
                orgTeam.organizationId,
                'acme.com',
            );
            svc.resolveTxt = jest.fn(async () => [[value]]);
            await svc.checkDomainVerification({
                organizationId: orgTeam.organizationId,
                domain: 'acme.com',
            });

            const statuses = await svc.getDomainsVerificationStatus({
                organizationId: orgTeam.organizationId,
                domains: ['acme.com', 'unverified.com'],
            });
            const byDomain = Object.fromEntries(
                statuses.map((s) => [s.domain, s.verified]),
            );
            expect(byDomain['acme.com']).toBe(true);
            expect(byDomain['unverified.com']).toBe(false);
        });
    });
});
