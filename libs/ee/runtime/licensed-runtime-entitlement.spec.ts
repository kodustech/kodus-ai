import { type OrganizationLicenseValidationResult, SubscriptionStatus } from '@libs/ee/license/interfaces/license.interface';

import { LicensedRuntimeEntitlement } from './licensed-runtime-entitlement';

const ORG = 'org-1';
const granted: OrganizationLicenseValidationResult = { valid: true, subscriptionStatus: SubscriptionStatus.ACTIVE, planType: 'teams_managed' };
const notGranted: OrganizationLicenseValidationResult = { valid: true, subscriptionStatus: SubscriptionStatus.ACTIVE, planType: 'free_byok' };
const unavailable: OrganizationLicenseValidationResult = { valid: false, unavailable: true };

const make = (...answers: Array<OrganizationLicenseValidationResult | Error>) => {
    const validateOrganizationLicense = jest.fn(async () => {
        const next = answers.length > 1 ? answers.shift()! : answers[0];
        if (next instanceof Error) throw next;
        return next;
    });
    let now = 1_000_000;
    const clock = { now: () => now };
    const entitlement = new LicensedRuntimeEntitlement({ validateOrganizationLicense } as any, clock);
    const logger = { warn: jest.fn(), log: jest.fn() };
    (entitlement as any).logger = logger;
    return { entitlement, validateOrganizationLicense, logger, advance: (ms: number) => (now += ms) };
};

describe('LicensedRuntimeEntitlement', () => {
    it('asks the license of the organization, not of a team', async () => {
        const { entitlement, validateOrganizationLicense } = make(granted);
        await expect(entitlement.isEntitled(ORG)).resolves.toBe(true);
        expect(validateOrganizationLicense).toHaveBeenCalledWith({ organizationId: ORG });
    });

    it('denies a license that does not grant the Runtime, and no organization at all', async () => {
        const { entitlement, validateOrganizationLicense } = make(notGranted);
        await expect(entitlement.isEntitled(ORG)).resolves.toBe(false);
        await expect(entitlement.isEntitled(undefined)).resolves.toBe(false);
        await expect(entitlement.isEntitled('')).resolves.toBe(false);
        expect(validateOrganizationLicense).toHaveBeenCalledTimes(1);
    });

    it('reuses an answer for a while, per organization', async () => {
        const { entitlement, validateOrganizationLicense, advance } = make(granted, notGranted);
        await entitlement.isEntitled(ORG);
        advance(LicensedRuntimeEntitlement.FRESH_MS - 1);
        await expect(entitlement.isEntitled(ORG)).resolves.toBe(true);
        expect(validateOrganizationLicense).toHaveBeenCalledTimes(1);

        advance(2);
        await expect(entitlement.isEntitled(ORG)).resolves.toBe(false);
        expect(validateOrganizationLicense).toHaveBeenCalledTimes(2);
    });

    it('a license service that cannot answer keeps the last known answer, for a bounded time', async () => {
        const { entitlement, advance } = make(granted, unavailable);
        await entitlement.isEntitled(ORG);
        advance(LicensedRuntimeEntitlement.FRESH_MS);
        await expect(entitlement.isEntitled(ORG)).resolves.toBe(true);

        advance(LicensedRuntimeEntitlement.STALE_MS);
        await expect(entitlement.isEntitled(ORG)).resolves.toBe(false);
    });

    it('an unreachable license service with nothing known denies, and so does a thrown read', async () => {
        await expect(make(unavailable).entitlement.isEntitled(ORG)).resolves.toBe(false);
        await expect(make(new Error('boom')).entitlement.isEntitled(ORG)).resolves.toBe(false);
    });

    it('an outage does not stretch a known denial into a grant, nor a grant into forever', async () => {
        const { entitlement, advance } = make(notGranted, unavailable);
        await entitlement.isEntitled(ORG);
        advance(LicensedRuntimeEntitlement.FRESH_MS);
        await expect(entitlement.isEntitled(ORG)).resolves.toBe(false);
    });

    it('a definite answer replaces the last known one at once', async () => {
        const { entitlement, advance } = make(granted, { valid: false });
        await entitlement.isEntitled(ORG);
        advance(LicensedRuntimeEntitlement.FRESH_MS);
        await expect(entitlement.isEntitled(ORG)).resolves.toBe(false);
    });

    it('concurrent asks for one organization share a single license read', async () => {
        let release!: (r: OrganizationLicenseValidationResult) => void;
        const validateOrganizationLicense = jest
            .fn(async () => granted)
            .mockImplementationOnce(() => new Promise<OrganizationLicenseValidationResult>((r) => (release = r)));
        const entitlement = new LicensedRuntimeEntitlement({ validateOrganizationLicense } as any, { now: () => 0 });

        const asks = [entitlement.isEntitled(ORG), entitlement.isEntitled(ORG), entitlement.isEntitled(ORG)];
        release(granted);

        await expect(Promise.all(asks)).resolves.toEqual([true, true, true]);
        expect(validateOrganizationLicense).toHaveBeenCalledTimes(1);
        // Once settled, the next miss reads again.
        await entitlement.isEntitled('org-2');
        expect(validateOrganizationLicense).toHaveBeenCalledTimes(2);
    });

    it('logs a denial once per organization and reason, never the license itself', async () => {
        const { entitlement, logger, advance } = make(notGranted);
        await entitlement.isEntitled(ORG);
        advance(LicensedRuntimeEntitlement.FRESH_MS);
        await entitlement.isEntitled(ORG);
        expect(logger.warn).toHaveBeenCalledTimes(1);
        const [entry] = logger.warn.mock.calls[0];
        expect(entry.metadata).toEqual({ organizationId: ORG, reason: 'not_entitled' });
    });
});
