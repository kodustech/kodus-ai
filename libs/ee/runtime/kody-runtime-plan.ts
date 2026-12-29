/**
 * Enterprise Code — see `license_ee.md`. Which plans run the Kody Runtime.
 */
import type { OrganizationLicenseValidationResult } from '@libs/ee/license/interfaces/license.interface';
import { isTeamsOrEnterpriseTierAllowed } from '@libs/ee/license/tier/teams-or-enterprise-tier-policy';

/**
 * The Kody Runtime runs on Teams and Enterprise, in the cloud and self-hosted with a Kodus license key, and on a trial:
 * the same plans as heavy mode and Ultra review. Free (`free_byok`), self-hosted without a key, and a plan that is not
 * active (expired, canceled, payment failed) do not run it. The shared Teams/Enterprise policy, with a Teams key also
 * allowed self-hosted.
 */
export function isKodyRuntimeTierAllowed(license: OrganizationLicenseValidationResult | null | undefined): boolean {
    return isTeamsOrEnterpriseTierAllowed(license, { selfHostedTiers: ['teams', 'enterprise'] });
}
