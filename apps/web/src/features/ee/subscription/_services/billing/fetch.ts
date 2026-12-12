import { authorizedFetch } from "@services/fetch";
import { getOrganizationId } from "@services/organizations/fetch";
import { pathToApiUrl } from "src/core/utils/helpers";
import { isSelfHosted } from "src/core/utils/self-hosted";

import type {
    CreditAutoTopUp,
    CreditBalance,
    CreditCheckoutResult,
    CreditLedgerEntry,
    OrganizationLicense,
    OrganizationWideLicense,
    Plan,
    PlanType,
    TrialExtensionRequest,
    TrialExtensionRequestResult,
    TrialTerms,
    TrialUnlock,
    TrialUnlockSignals,
} from "./types";
import { billingFetch, billingRequest } from "./utils";

type OrganizationMember = {
    id: string | number;
    name?: string | null;
    login?: string | null;
    username?: string | null;
    displayName?: string | null;
    /** Absent on responses from an API older than the bot-aware member list. */
    type?: "user" | "bot";
};

/**
 * `complete` is true only when the platform answered in full. Anyone missing
 * from an incomplete list may still be in the organization.
 */
export type OrganizationMemberListResult =
    | {
          status: "ok";
          complete: boolean;
          members: Array<OrganizationMember>;
          /** Seat holders checked with the provider and not found. */
          absentSeatHolderIds?: Array<string>;
      }
    | { status: "unavailable"; members: [] };

/**
 * Use as the fallback whenever the member list can't be fetched. Never treat an
 * `unavailable` result as "the organization is empty" — that is what made a
 * failed lookup look like everyone had left the git org.
 */
export const MEMBERS_UNAVAILABLE: OrganizationMemberListResult = {
    status: "unavailable",
    members: [],
};

/**
 * Tolerates older response shapes so a rolling deploy where the web app is
 * ahead of the API does not report every member as removed from the org. A
 * response without `complete` is never read as complete.
 */
const toMemberListResult = (
    response: unknown,
): OrganizationMemberListResult => {
    if (Array.isArray(response)) {
        return response.length > 0
            ? {
                  status: "ok",
                  complete: false,
                  members: response as Array<OrganizationMember>,
              }
            : { status: "unavailable", members: [] };
    }

    const result = response as
        | {
              status?: string;
              complete?: unknown;
              members?: unknown;
              absentSeatHolderIds?: unknown;
          }
        | undefined;

    if (result?.status === "ok" && Array.isArray(result.members)) {
        return {
            status: "ok",
            complete: result.complete === true,
            members: result.members as Array<OrganizationMember>,
            ...(Array.isArray(result.absentSeatHolderIds) && {
                absentSeatHolderIds: result.absentSeatHolderIds.map(String),
            }),
        };
    }

    return { status: "unavailable", members: [] };
};

export const getOrganizationMembers = async (params: {
    teamId: string;
    connectionId?: string;
}) => {
    const response = await authorizedFetch<unknown>(
        pathToApiUrl("/code-management/organization-members"),
        {
            params: {
                teamId: params.teamId,
                connectionId: params.connectionId,
            },
        },
    );

    return toMemberListResult(response);
};

/** git id → stored name; ids that never opened a PR are absent. */
export const getOrganizationMemberLabels = async (params: {
    teamId: string;
    ids: Array<string>;
}): Promise<Record<string, string>> => {
    if (params.ids.length === 0) return {};

    const response = await authorizedFetch<unknown>(
        pathToApiUrl("/code-management/organization-members/labels"),
        {
            params: { teamId: params.teamId, ids: params.ids.join(",") },
        },
    );

    return response && typeof response === "object" && !Array.isArray(response)
        ? (response as Record<string, string>)
        : {};
};

export const refreshOrganizationMembers = async (params: {
    teamId: string;
    connectionId?: string;
}) => {
    const response = await authorizedFetch<unknown>(
        pathToApiUrl("/code-management/organization-members/refresh"),
        {
            method: "POST",
            params: {
                teamId: params.teamId,
                connectionId: params.connectionId,
            },
        },
    );

    return toMemberListResult(response);
};

/**
 * Length and Kodus-paid reviews of a trial started now, so onboarding shows
 * billing's config instead of numbers of its own.
 *
 * `null` only for definite answers: self-hosted (no billing), a billing build
 * without the route (404), or a payload missing either number. Anything else
 * (5xx, timeout, network) throws, so the query retries instead of caching a
 * transient failure as "no terms".
 */
export const getTrialTerms = async (): Promise<TrialTerms | null> => {
    if (isSelfHosted) return null;

    let terms: Partial<TrialTerms> | null | undefined;
    try {
        terms = await billingFetch<Partial<TrialTerms> | null | undefined>(
            `trial-terms`,
        );
    } catch (error) {
        if ((error as { statusCode?: number } | null)?.statusCode === 404) {
            return null;
        }
        throw error;
    }

    if (
        typeof terms?.trialDays !== "number" ||
        typeof terms.trialReviewCreditsIncluded !== "number"
    ) {
        return null;
    }
    return {
        trialDays: terms.trialDays,
        trialReviewCreditsIncluded: terms.trialReviewCreditsIncluded,
    };
};

export const startTeamTrial = async (params: {
    teamId: string;
    organizationId: string;
    byok: boolean;
}) => {
    return billingFetch<{
        id: string;
        organizationId: string;
        teamId: string;
        subscriptionStatus: "trial";
        cloudToken: string;
        trialEnd: Date;
        stripeCustomerId: null;
        stripeSubscriptionId: null;
        totalLicenses: number;
        assignedLicenses: number;
        byok?: boolean;
        trialReviewCreditsTotal?: number;
        trialReviewCreditsUsed?: number;
        trialReviewCreditsRemaining?: number;
        trialCreditTier?: string;
        trialUnlocks?: Array<TrialUnlock>;
        createdAt: Date;
        updatedAt: Date;
    }>(`trial`, {
        method: "POST",
        body: JSON.stringify({
            organizationId: params.organizationId,
            teamId: params.teamId,
            byok: params.byok,
        }),
    });
};

export const createCheckoutSession = async (params: {
    teamId: string;
    quantity: number;
    planId: string;
    connectionId?: string;
}) => {
    const organizationId = await getOrganizationId();

    return billingFetch<{ url: string }>(`create-checkout-session`, {
        method: "POST",
        body: JSON.stringify({
            organizationId,
            teamId: params.teamId,
            quantity: params.quantity,
            planType: params.planId,
            connectionId: params.connectionId,
        }),
    });
};

export const createManageBillingLink = async (params: { teamId: string }) => {
    const organizationId = await getOrganizationId();

    return billingFetch<{ url: string }>(
        `portal/${organizationId}/${params.teamId}`,
        { method: "GET" },
    );
};

export type UserWithLicense = {
    git_id: string;
    status?: "active" | "inactive";
};

export const getUsersWithLicense = async (params: {
    teamId: string;
    connectionId?: string;
    /** Bounds the read where the seats are optional to the page. */
    signal?: AbortSignal;
}): Promise<Array<UserWithLicense>> => {
    if (isSelfHosted) {
        try {
            return await authorizedFetch<Array<UserWithLicense>>(
                pathToApiUrl("/license/users"),
                {
                    params: { connectionId: params.connectionId },
                    signal: params.signal,
                },
            );
        } catch {
            return [];
        }
    }

    const organizationId = await getOrganizationId();
    return billingFetch<Array<UserWithLicense>>(`users-with-license`, {
        params: {
            organizationId,
            teamId: params.teamId,
            connectionId: params.connectionId,
        },
        signal: params.signal,
    });
};

/**
 * The Git connections a workspace holds a licence row for in billing, and its
 * primary. One billing read, with no call to the Git providers. Server-side
 * only: billing's `/connections` takes the service token.
 */
export const getWorkspaceConnectionLicenses = async (params: {
    teamId: string;
    signal?: AbortSignal;
}): Promise<{
    primaryConnectionId: string | null;
    connections: Array<{ connectionId: string }>;
}> => {
    const organizationId = await getOrganizationId();
    return billingFetch(`connections`, {
        params: { organizationId, teamId: params.teamId },
        signal: params.signal,
    });
};

export type PruneSeatsResult = {
    status: "ok" | "members_unavailable";
    candidates: string[];
    revoked: string[];
    failed: string[];
};

export const getRemovableSeats = async (params: {
    teamId: string;
    connectionId?: string;
}) => {
    return authorizedFetch<PruneSeatsResult>(
        pathToApiUrl("/license/removable-seats"),
        {
            params: {
                teamId: params.teamId,
                connectionId: params.connectionId,
            },
        },
    );
};

export const pruneRemovedSeats = async (params: {
    teamId: string;
    gitIds?: string[];
    connectionId?: string;
}) => {
    return authorizedFetch<PruneSeatsResult>(
        pathToApiUrl("/license/prune-seats"),
        {
            method: "POST",
            body: JSON.stringify({
                teamId: params.teamId,
                gitIds: params.gitIds,
                connectionId: params.connectionId,
            }),
        },
    );
};

export const getPlans = () =>
    billingFetch<{
        plans: Array<Plan>;
    }>(`plans`);

export const assignOrDeassignUserLicense = async (params: {
    teamId: string;
    connectionId?: string;
    user: {
        gitId: string;
        gitTool: string;
        licenseStatus: "active" | "inactive";
    };
    currentUser?: {
        userId?: string;
        email?: string;
    };
    userName?: string;
}) => {
    if (isSelfHosted) {
        return authorizedFetch<{
            successful: any[];
            failed: any[];
        }>(pathToApiUrl("/license/assign"), {
            method: "POST",
            body: JSON.stringify({
                teamId: params.teamId,
                connectionId: params.connectionId,
                users: [params.user],
                editedBy: params.currentUser,
                userName: params.userName,
            }),
        });
    }

    const organizationId = await getOrganizationId();

    return billingFetch<{
        successful: any[];
        error: any[];
    }>(`assign-license`, {
        method: "POST",
        body: JSON.stringify({
            organizationId,
            teamId: params.teamId,
            connectionId: params.connectionId,
            users: [params.user],
            editedBy: params.currentUser,
            userName: params.userName,
        }),
    });
};

/**
 * The plan of one workspace: its primary Git connection's, or with
 * `connectionId` that connection's. What a review in that scope runs on.
 */
export const validateOrganizationLicense = (params: {
    teamId: string;
    connectionId?: string;
}): Promise<OrganizationLicense> => readOrganizationLicense(params);

/**
 * The organization's plan, read org-wide: with no team, billing answers with
 * the best valid plan among the organization's workspaces and their Git
 * connections, so a plan bought for any connection counts. Organization-level
 * gates (Cockpit, SSO, activity logs) read it, like the API's
 * `CockpitTierGuard` and `EnterpriseTierGuard`. Self-hosted has one license
 * for the install, so both reads give the same answer there.
 */
export const validateOrganizationWideLicense = (options?: {
    /** Bounds the read where the plan is optional to the page. */
    signal?: AbortSignal;
}): Promise<OrganizationWideLicense> =>
    readOrganizationLicense({ signal: options?.signal });

const readOrganizationLicense = async (params: {
    teamId?: string;
    connectionId?: string;
    signal?: AbortSignal;
}): Promise<OrganizationLicense> => {
    if (isSelfHosted) {
        // Check if there's a self-hosted license key activated
        // Use /license/org-status which is accessible to all org members
        try {
            const result = await authorizedFetch<{
                valid: boolean;
                subscriptionStatus?: string;
                planType?: string;
                numberOfLicenses?: number;
                expiresAt?: string;
            }>(
                pathToApiUrl("/license/org-status"),
                params.signal ? { signal: params.signal } : undefined,
            );

            if (
                result?.valid &&
                result.subscriptionStatus === "licensed-self-hosted"
            ) {
                return {
                    valid: true,
                    subscriptionStatus: "licensed-self-hosted",
                    planType: (result.planType as PlanType) || "enterprise",
                    numberOfLicenses: result.numberOfLicenses || 0,
                    expiresAt: result.expiresAt,
                };
            }
        } catch {
            // License endpoint not available or failed, fall back to default
        }

        return { valid: true, subscriptionStatus: "self-hosted" };
    }

    const organizationId = await getOrganizationId();
    return billingFetch<OrganizationLicense>(`validate-org-license`, {
        method: "GET",
        params: {
            organizationId,
            teamId: params.teamId,
            connectionId: params.connectionId,
        },
        signal: params.signal,
    });
};

export const recalculateTrialUnlocks = async (params: {
    teamId: string;
    signals: TrialUnlockSignals;
}): Promise<OrganizationLicense | undefined> => {
    if (isSelfHosted) {
        return undefined;
    }

    const organizationId = await getOrganizationId();
    return billingFetch<OrganizationLicense>(`trial-unlocks/recalculate`, {
        method: "POST",
        body: JSON.stringify({
            organizationId,
            teamId: params.teamId,
            signals: params.signals,
        }),
    });
};

export const requestTrialExtension = async (params: {
    teamId: string;
    request: TrialExtensionRequest;
}): Promise<TrialExtensionRequestResult> => {
    // Goes through the API, which owns the Discord webhook secret and resolves
    // the org + requesting user server-side from the JWT.
    try {
        const data = await authorizedFetch<TrialExtensionRequestResult>(
            pathToApiUrl("/license/trial-extension-request"),
            {
                method: "POST",
                body: JSON.stringify({
                    teamId: params.teamId,
                    teamSize: params.request.teamSize,
                    message: params.request.message,
                }),
            },
        );

        if (!data?.success) {
            return {
                success: false,
                message: data?.message ?? "Request failed",
            };
        }

        return data;
    } catch {
        return { success: false, message: "Request failed" };
    }
};

export const migrateToFree = async (params: {
    organizationId: string;
    teamId: string;
}) => {
    return billingFetch<{
        success: boolean;
        message?: string;
    }>(`migrate-to-free`, {
        method: "POST",
        body: JSON.stringify({
            organizationId: params.organizationId,
            teamId: params.teamId,
        }),
    });
};

// ── Prepaid credits ("Kodus as the provider") ────────────────────────────

export const getCreditBalance = async (params: {
    teamId: string;
}): Promise<CreditBalance | null> => {
    const organizationId = await getOrganizationId();
    return billingFetch<CreditBalance | null>(`credits/balance`, {
        method: "GET",
        params: { organizationId, teamId: params.teamId },
    });
};

export const listCreditLedger = async (params: {
    teamId: string;
    limit?: number;
    before?: string;
}): Promise<CreditLedgerEntry[]> => {
    const organizationId = await getOrganizationId();
    const page = await billingFetch<{ entries: CreditLedgerEntry[] } | null>(
        `credits/ledger`,
        {
            method: "GET",
            params: {
                organizationId,
                teamId: params.teamId,
                limit: params.limit ?? 25,
                ...(params.before ? { before: params.before } : {}),
            },
        },
    );
    return page?.entries ?? [];
};

// Mutations go through `billingRequest` (throws with the HTTP status): the UI
// must tell a 409 "no saved card" apart from a saved setting.
export const updateCreditAutoTopUp = async (params: {
    teamId: string;
    enabled: boolean;
    thresholdUsd?: number;
    amountUsd?: number;
    monthlyLimitUsd?: number | null;
}): Promise<CreditAutoTopUp> => {
    const organizationId = await getOrganizationId();
    return billingRequest<CreditAutoTopUp>(`credits/auto-topup`, {
        method: "POST",
        body: { organizationId, ...params },
    });
};

export const createCreditPaymentMethodCheckout = async (params: {
    teamId: string;
}): Promise<{ url: string }> => {
    const organizationId = await getOrganizationId();
    return billingRequest<{ url: string }>(`credits/payment-method/checkout`, {
        method: "POST",
        body: { organizationId, teamId: params.teamId },
    });
};

export const removeCreditPaymentMethod = async (params: {
    teamId: string;
}): Promise<CreditAutoTopUp> => {
    const organizationId = await getOrganizationId();
    return billingRequest<CreditAutoTopUp>(`credits/payment-method`, {
        method: "DELETE",
        params: { organizationId, teamId: params.teamId },
    });
};

export const createCreditCheckout = async (params: {
    teamId: string;
    creditUsd: number;
}): Promise<CreditCheckoutResult> => {
    const organizationId = await getOrganizationId();
    return billingRequest<CreditCheckoutResult>(`credits/checkout`, {
        method: "POST",
        body: {
            organizationId,
            teamId: params.teamId,
            creditUsd: params.creditUsd,
        },
    });
};
