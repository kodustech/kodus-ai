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
import type { AwaitedReturnType } from "src/core/types";
import { isSelfHosted } from "src/core/utils/self-hosted";
import {
    getUsersWithLicense,
    getWorkspaceConnectionLicenses,
    validateOrganizationLicense,
    validateOrganizationWideLicense,
} from "src/features/ee/subscription/_services/billing/fetch";
import type {
    OrganizationLicense,
    OrganizationWideLicense,
} from "src/features/ee/subscription/_services/billing/types";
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
        organizationWideRead,
        workspaceSeats,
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
        readOrganizationWidePlan(teamId),
        // Null when the read failed, so the org-wide plan does not report it
        // as nobody holding a seat.
        getUsersWithLicense({ teamId })
            .then(heldSeats)
            .catch(() => null),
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
        // The organization's best plan: the plan in the sidebar and the
        // org-level gates, like the API's tier guards.
        organizationWide: organizationWidePlan(
            organizationWideRead,
            organizationLicense,
            workspaceSeats,
        ),
        usersWithAssignedLicense: workspaceSeats ?? [],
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
 * The layout renders without the org-wide plan (the plan panel says it is
 * unconfirmed), so its reads share one short deadline instead of holding
 * every page on billing.
 */
export const ORGANIZATION_WIDE_PLAN_TIMEOUT_MS = 3_000;

type SeatHolders = AwaitedReturnType<typeof getUsersWithLicense>;

/**
 * The organization's best plan (several Git connections, #2715), and the
 * seats of a Git connection's own pool when that connection's plan is the
 * best. Null on self-hosted, where the workspace read already is the
 * org-wide one.
 */
const readOrganizationWidePlan = async (teamId: string) => {
    if (isSelfHosted) return null;
    const signal = AbortSignal.timeout(ORGANIZATION_WIDE_PLAN_TIMEOUT_MS);
    const license = await validateOrganizationWideLicense({ signal }).catch(
        () => null,
    );
    const connectionSeats = license?.connectionId
        ? await readConnectionSeats(teamId, license.connectionId, signal)
        : null;
    return { license, connectionSeats };
};

/**
 * The org-wide answer names the connection, not its workspace, and billing
 * reads a connection's seats under the workspace it is given: asked under
 * another workspace, it answers with that workspace's pool. So the seats are
 * kept only when billing lists the connection under the selected workspace;
 * another workspace's connection, or a failed lookup, leaves them unknown.
 */
const readConnectionSeats = async (
    teamId: string,
    connectionId: string,
    signal: AbortSignal,
): Promise<SeatHolders | null> => {
    const [workspaceConnections, seats] = await Promise.all([
        getWorkspaceConnectionLicenses({ teamId, signal }).catch(() => null),
        getUsersWithLicense({ teamId, connectionId, signal })
            .then(heldSeats)
            .catch(() => null),
    ]);
    const isWorkspaceConnection =
        workspaceConnections?.primaryConnectionId === connectionId ||
        !!workspaceConnections?.connections?.some(
            (connection) => connection.connectionId === connectionId,
        );
    return isWorkspaceConnection ? seats : null;
};

/** Same plan, same status, same seat total: the same billing row's answer. */
const isSamePlan = (a: OrganizationLicense, b: OrganizationLicense) => {
    const key = (license: OrganizationLicense) => {
        const { valid, subscriptionStatus, planType, numberOfLicenses } =
            license as {
                valid: boolean;
                subscriptionStatus?: string;
                planType?: string;
                numberOfLicenses?: number;
            };
        return [valid, subscriptionStatus, planType, numberOfLicenses].join(
            "|",
        );
    };
    return key(a) === key(b);
};

/**
 * Null on self-hosted. Otherwise `license` is null when billing did not
 * answer (unknown, not Free), and `seats` holds the seat holders of the pool
 * the plan bills, or null when they cannot be told: a connection's own plan
 * brings its pool's; a plan equal to the selected workspace's is that
 * workspace's; another workspace's (an organization with several) or a
 * failed read stays unknown rather than borrowing another pool's count.
 */
const organizationWidePlan = (
    read: Awaited<ReturnType<typeof readOrganizationWidePlan>>,
    workspaceLicense: OrganizationLicense | null,
    workspaceSeats: SeatHolders | null,
): {
    license: OrganizationWideLicense | null;
    seats: SeatHolders | null;
} | null => {
    if (!read) return null;
    const { license, connectionSeats } = read;
    if (!license) return { license: null, seats: null };
    if (license.connectionId) return { license, seats: connectionSeats };
    const isWorkspacePlan =
        !!workspaceLicense && isSamePlan(license, workspaceLicense);
    return { license, seats: isWorkspacePlan ? workspaceSeats : null };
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
