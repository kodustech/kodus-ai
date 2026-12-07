/**
 * Enterprise Code — see `license_ee.md`. Whether a license grants the Kody Runtime.
 */
import { type OrganizationLicenseValidationResult, SubscriptionStatus } from '@libs/ee/license/interfaces/license.interface';

/** The entitlement key a license carries for the Kody Runtime: the `features` claim of a self-hosted key, billing's grants in Cloud. */
export const KODY_RUNTIME_ENTITLEMENT = 'kody-runtime';

/** A paid Cloud plan: Teams or Enterprise, monthly, annual, BYOK or managed. */
const isPaidCloudPlan = (planType: string | undefined): boolean => {
    const plan = typeof planType === 'string' ? planType.toLowerCase() : '';
    return ['teams', 'enterprise'].some(tier => plan === tier || plan.startsWith(`${tier}_`));
};

/**
 * The Kody Runtime comes with a paid Cloud plan (Teams or Enterprise, active), as the other paid features do
 * (`libs/ee/license/tier/`). Any other license grants it only when it names it: a self-hosted key's `features`, or a
 * billing grant for a Cloud org outside a paid plan. A trial, the free plan or a catch-all feature (`all`, the issuing
 * script's default before the Runtime existed) never implies it, so a deploy never hands it to a license that was not
 * sold it. A license that is not valid (expired, cancelled, payment failed, unreadable) grants nothing, whatever it lists.
 */
export function isKodyRuntimeEntitled(license: OrganizationLicenseValidationResult | null | undefined): boolean {
    if (license?.valid !== true) return false;
    if (license.subscriptionStatus === SubscriptionStatus.ACTIVE && isPaidCloudPlan(license.planType)) return true;
    const entitlements = license.entitlements;
    return Array.isArray(entitlements) && entitlements.includes(KODY_RUNTIME_ENTITLEMENT);
}
