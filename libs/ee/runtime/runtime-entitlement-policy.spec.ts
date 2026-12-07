import { SubscriptionStatus } from '@libs/ee/license/interfaces/license.interface';

import { KODY_RUNTIME_ENTITLEMENT, isKodyRuntimeEntitled } from './runtime-entitlement-policy';

describe('isKodyRuntimeEntitled', () => {
    const licensed = (entitlements?: string[]) => ({
        valid: true,
        subscriptionStatus: SubscriptionStatus.LICENSED_SELF_HOSTED,
        planType: 'enterprise',
        entitlements,
    });

    it('a valid license that grants kody-runtime is entitled', () => {
        expect(isKodyRuntimeEntitled(licensed([KODY_RUNTIME_ENTITLEMENT]))).toBe(true);
        expect(isKodyRuntimeEntitled({ valid: true, subscriptionStatus: SubscriptionStatus.ACTIVE, entitlements: ['sso', 'kody-runtime'] })).toBe(true);
    });

    it('a paid Cloud plan (Teams or Enterprise, active) is entitled without a grant', () => {
        const cloud = (planType: string) => ({ valid: true, subscriptionStatus: SubscriptionStatus.ACTIVE, planType });
        for (const plan of ['teams_byok', 'teams_managed', 'teams_managed_annual', 'teams_managed_legacy', 'enterprise_byok', 'enterprise_managed_annual', 'Enterprise_Managed', 'teams', 'enterprise']) {
            expect(isKodyRuntimeEntitled(cloud(plan))).toBe(true);
        }
    });

    it('a Cloud plan that is not paid, or not active, needs the grant', () => {
        const cloud = (planType: string | undefined, subscriptionStatus: SubscriptionStatus, valid = true) => ({ valid, subscriptionStatus, planType });
        expect(isKodyRuntimeEntitled(cloud('free_byok', SubscriptionStatus.ACTIVE))).toBe(false);
        expect(isKodyRuntimeEntitled(cloud(undefined, SubscriptionStatus.ACTIVE))).toBe(false);
        expect(isKodyRuntimeEntitled(cloud('teamster', SubscriptionStatus.ACTIVE))).toBe(false);
        expect(isKodyRuntimeEntitled(cloud('teams_managed', SubscriptionStatus.TRIAL))).toBe(false);
        expect(isKodyRuntimeEntitled(cloud('enterprise_managed', SubscriptionStatus.PAYMENT_FAILED, false))).toBe(false);
        expect(isKodyRuntimeEntitled(cloud('enterprise_managed', SubscriptionStatus.CANCELED, false))).toBe(false);
        // Self-hosted is sold the Runtime on the key, whatever its plan.
        expect(isKodyRuntimeEntitled(cloud('enterprise', SubscriptionStatus.LICENSED_SELF_HOSTED))).toBe(false);
    });

    it('the Runtime is never granted by a self-hosted plan, a trial or a catch-all feature', () => {
        // Keys issued before the Runtime carry `["all"]` by default: a deploy must not hand them a paid feature.
        expect(isKodyRuntimeEntitled(licensed(['all']))).toBe(false);
        expect(isKodyRuntimeEntitled(licensed(['*']))).toBe(false);
        expect(isKodyRuntimeEntitled(licensed([]))).toBe(false);
        expect(isKodyRuntimeEntitled(licensed(undefined))).toBe(false);
        expect(isKodyRuntimeEntitled({ valid: true, subscriptionStatus: SubscriptionStatus.TRIAL, planType: 'enterprise_trial' })).toBe(false);
    });

    it('a license that is not valid grants nothing, whatever it lists', () => {
        for (const status of [SubscriptionStatus.EXPIRED, SubscriptionStatus.CANCELED, SubscriptionStatus.PAYMENT_FAILED, SubscriptionStatus.SELF_HOSTED]) {
            expect(isKodyRuntimeEntitled({ valid: false, subscriptionStatus: status, entitlements: [KODY_RUNTIME_ENTITLEMENT] })).toBe(false);
        }
        expect(isKodyRuntimeEntitled({ valid: false, unavailable: true, entitlements: [KODY_RUNTIME_ENTITLEMENT] })).toBe(false);
        expect(isKodyRuntimeEntitled(null)).toBe(false);
        expect(isKodyRuntimeEntitled(undefined)).toBe(false);
    });

    it('matches the key exactly', () => {
        expect(isKodyRuntimeEntitled(licensed(['Kody-Runtime']))).toBe(false);
        expect(isKodyRuntimeEntitled(licensed(['kody-runtime-preview']))).toBe(false);
        expect(isKodyRuntimeEntitled(licensed([' kody-runtime']))).toBe(false);
    });

    it('reads entitlements defensively: a non-list grants nothing', () => {
        expect(isKodyRuntimeEntitled({ valid: true, entitlements: 'kody-runtime' as any })).toBe(false);
    });
});
