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
import {
    getUsersWithLicense,
    validateOrganizationLicense,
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
        organizationLicense,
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
 * Whether the organization is in the deep scan's private alpha. Like the
 * API's gate, closed outside cloud mode before anything else; then the same
 * env allow-list (`*` or comma-separated organization ids) opens it, on dev
 * VMs and previews, so the page and the API agree.
 */
export const isDeepScanEnabled = cache(async () => {
    // The API reads cloud mode the same way: on unless set to anything but "true".
    const cloudMode =
        (process.env.API_CLOUD_MODE || "true").toLowerCase() === "true";
    if (!cloudMode || process.env.WEB_NODE_ENV === "self-hosted") {
        return false;
    }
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
