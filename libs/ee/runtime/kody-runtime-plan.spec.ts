import { SubscriptionStatus } from '@libs/ee/license/interfaces/license.interface';
import { isHeavyModeTierAllowed } from '@libs/ee/heavy-mode/heavy-mode-plan';

import { isKodyRuntimeTierAllowed } from './kody-runtime-plan';

describe('isKodyRuntimeTierAllowed', () => {
    const license = (subscriptionStatus: SubscriptionStatus | undefined, planType?: string, valid = true) => ({ valid, subscriptionStatus, planType });

    it('runs on Teams and Enterprise, in the cloud and self-hosted, and on a trial', () => {
        for (const plan of ['teams_byok', 'teams_managed_annual', 'enterprise_managed', 'enterprise_byok_annual']) {
            expect(isKodyRuntimeTierAllowed(license(SubscriptionStatus.ACTIVE, plan))).toBe(true);
        }
        expect(isKodyRuntimeTierAllowed(license(SubscriptionStatus.LICENSED_SELF_HOSTED, 'enterprise'))).toBe(true);
        expect(isKodyRuntimeTierAllowed(license(SubscriptionStatus.LICENSED_SELF_HOSTED, 'teams'))).toBe(true);
        expect(isKodyRuntimeTierAllowed(license(SubscriptionStatus.TRIAL, 'teams_managed'))).toBe(true);
    });

    it('does not run on free, self-hosted without a key, or a plan that is not active', () => {
        expect(isKodyRuntimeTierAllowed(license(SubscriptionStatus.ACTIVE, 'free_byok'))).toBe(false);
        expect(isKodyRuntimeTierAllowed(license(SubscriptionStatus.SELF_HOSTED, undefined, false))).toBe(false);
        for (const status of [SubscriptionStatus.EXPIRED, SubscriptionStatus.CANCELED, SubscriptionStatus.PAYMENT_FAILED]) {
            expect(isKodyRuntimeTierAllowed(license(status, 'enterprise_managed', false))).toBe(false);
        }
        expect(isKodyRuntimeTierAllowed({ valid: false, unavailable: true })).toBe(false);
        expect(isKodyRuntimeTierAllowed(null)).toBe(false);
    });

    it('follows the same plans as heavy mode', () => {
        const cases = [
            ...Object.values(SubscriptionStatus).flatMap(s => ['teams_byok', 'enterprise', 'free_byok', undefined].flatMap(p => [license(s, p, true), license(s, p, false)])),
            null,
        ];
        for (const c of cases) expect(isKodyRuntimeTierAllowed(c)).toBe(isHeavyModeTierAllowed(c));
    });
});
