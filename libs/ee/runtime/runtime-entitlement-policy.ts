/**
 * Enterprise Code — see `license_ee.md`. Whether a license grants the Kody Runtime.
 */
import type { OrganizationLicenseValidationResult } from '@libs/ee/license/interfaces/license.interface';

/** The entitlement key a license carries for the Kody Runtime: the `features` claim of a self-hosted key, billing's grants in Cloud. */
export const KODY_RUNTIME_ENTITLEMENT = 'kody-runtime';

/**
 * The Kody Runtime is a paid add-on: a valid license grants it only when it names it. No plan, trial or catch-all
 * feature (`all`, the issuing script's default before the Runtime existed) implies it, so a deploy never hands a paid
 * feature to a license that was not sold one. A license that is not valid (expired, cancelled, payment failed,
 * unreadable) grants nothing, whatever it lists.
 */
export function isKodyRuntimeEntitled(license: OrganizationLicenseValidationResult | null | undefined): boolean {
    if (license?.valid !== true) return false;
    const entitlements = license.entitlements;
    return Array.isArray(entitlements) && entitlements.includes(KODY_RUNTIME_ENTITLEMENT);
}
