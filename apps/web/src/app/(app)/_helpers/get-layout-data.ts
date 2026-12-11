import { cache } from "react";
import { isOnAlphaAllowList } from "@libs/feature-gate/domain/alpha-allow-list";
import { getLLMConfigStatus } from "@services/organizationParameters/fetch";
import { getOrganizationName } from "@services/organizations/fetch";
import { getOrganizationReleaseTrack } from "@services/organizations/release-track";
import { getPermissions } from "@services/permissions/fetch";
import { getTeams } from "@services/teams/fetch";
import { auth } from "src/core/config/auth";
import { FEATURE_FLAGS } from "src/core/config/feature-flags";
import { getKodyRuntimeAccess } from "src/core/feature-gate/kody-runtime";
import { isFeatureEnabled } from "src/core/feature-gate/resolver";
import { isSelfHosted } from "src/core/utils/self-hosted";
import {
    getUsersWithLicense,
    validateOrganizationLicense,
    validateOrganizationWideLicense,
} from "src/features/ee/subscription/_services/billing/fetch";
import { heldSeats } from "src/features/ee/subscription/_utils/held-seats";

/**
 * Fetches all data needed for the app layout.
 * Uses React's cache() to deduplicate calls within the same request.
 * All API calls are made in parallel to minimize latency.
 */
export const getLayoutData = cache(async (teamId: string) => {
    const releaseTrackPromise = getOrganizationReleaseTrack();

    const [
        permissions,
        organizationName,
        organizationLicense,
        organizationWide,
        usersWithAssignedLicense,
        llmConfigStatus,
        githubEnterpriseServerPatFeatureFlag,
        kodusProviderFeatureFlag,
        deterministicEvidenceFeatureFlag,
        conditionalPrApprovalFeatureFlag,
        kodyRuntimeAccess,
        deepScanFeatureFlag,
        ultraReviewFeatureFlag,
    ] = await Promise.all([
        getPermissions().catch(() => ({})),
        getOrganizationName().catch(() => ""),
        validateOrganizationLicense({ teamId }).catch(() => null),
        getOrganizationWidePlan(teamId),
        getUsersWithLicense({ teamId })
            .then(heldSeats)
            .catch(() => []),
        getLLMConfigStatus().catch(() => null),
        releaseTrackPromise
            .then((releaseTrack) =>
                isFeatureEnabled({
                    feature: FEATURE_FLAGS.githubEnterpriseServerPat,
                    releaseTrack,
                }),
            )
            .catch(() => false),
        releaseTrackPromise
            .then((releaseTrack) =>
                isFeatureEnabled({
                    feature: FEATURE_FLAGS.kodusProvider,
                    identifier: "organization",
                    releaseTrack,
                }),
            )
            .catch(() => false),
        releaseTrackPromise
            .then((releaseTrack) =>
                isFeatureEnabled({
                    feature: FEATURE_FLAGS.deterministicEvidence,
                    identifier: "organization",
                    releaseTrack,
                }),
            )
            .catch(() => false),
        releaseTrackPromise
            .then((releaseTrack) =>
                isFeatureEnabled({
                    feature: FEATURE_FLAGS.conditionalPrApproval,
                    identifier: "organization",
                    releaseTrack,
                }),
            )
            .catch(() => false),
        // The API's licensed gate and release check, in parallel with the
        // rest; a failure hides it.
        getKodyRuntimeAccess(),
        isDeepScanEnabled().catch(() => false),
        releaseTrackPromise
            .then((releaseTrack) =>
                isFeatureEnabled({
                    feature: FEATURE_FLAGS.ultraReview,
                    identifier: "organization",
                    releaseTrack,
                }),
            )
            .catch(() => false),
    ]);

    return {
        permissions,
        organizationName,
        // The workspace's plan (its primary Git connection's): what reviews
        // and the plan-gated review features run on.
        organizationLicense,
        // The organization's best plan, null when it is the same read (self-
        // hosted) or billing did not answer: the plan in the sidebar and the
        // org-level gates, like the API's tier guards.
        organizationWideLicense: organizationWide?.license ?? null,
        organizationWideSeats: organizationWide?.seats ?? null,
        usersWithAssignedLicense,
        llmConfigStatus,
        featureFlags: {
            githubEnterpriseServerPat: githubEnterpriseServerPatFeatureFlag,
            kodusProvider: kodusProviderFeatureFlag,
            deterministicEvidence: deterministicEvidenceFeatureFlag,
            conditionalPrApproval: conditionalPrApprovalFeatureFlag,
            kodyRuntime: kodyRuntimeAccess === "enabled",
            // Released to the org without a license: nav entries with a
            // padlock and the locked preview on /runtime.
            kodyRuntimeLocked: kodyRuntimeAccess === "locked",
            deepScan: deepScanFeatureFlag,
            ultraReview: ultraReviewFeatureFlag,
        },
    };
});

/**
 * The organization's best plan, with the seats of the pool it bills: a Git
 * connection's own when that connection's plan is the best (several
 * connections, #2715), else the workspace's, which the layout already reads.
 * Null on self-hosted, where the workspace read already is the org-wide one,
 * and when billing did not answer.
 */
const getOrganizationWidePlan = async (teamId: string) => {
    if (isSelfHosted) return null;
    const license = await validateOrganizationWideLicense().catch(() => null);
    if (!license) return null;
    const seats = license.connectionId
        ? await getUsersWithLicense({
              teamId,
              connectionId: license.connectionId,
          })
              .then(heldSeats)
              .catch(() => null)
        : null;
    return { license, seats };
};

/**
 * Whether the organization is in the deep scan's alpha. Like the API's gate,
 * the env allow-list (`*` or comma-separated organization ids) opens it on
 * dev VMs and previews, then the catalog decides: the release track and
 * PostHog in cloud, `ALPHA_FEATURES` on a self-hosted install.
 */
export const isDeepScanEnabled = cache(async () => {
    const allow = process.env.API_DEEP_SCAN_ALPHA_ORGS;
    if (
        allow?.trim() &&
        isOnAlphaAllowList(allow, (await auth())?.user?.organizationId)
    ) {
        return true;
    }
    return isFeatureEnabled({
        feature: FEATURE_FLAGS.deepScan,
        identifier: "organization",
        releaseTrack: await getOrganizationReleaseTrack(),
    });
});

/**
 * Fetches teams with request-level caching.
 * Uses React's cache() to deduplicate calls within the same request.
 */
export const getTeamsCached = cache(async () => {
    return getTeams().catch(() => []);
});
