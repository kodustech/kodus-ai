export type ConnectionDeletionAction =
    "uninstall_app" | "kept_shared_installation" | "remove_webhooks";

export type OrganizationDeletionRefusal = "NOT_OWNER" | "NO_ACTIVE_OWNER";

export type OrganizationDeletionPreview = {
    canDelete: boolean;
    reason?: OrganizationDeletionRefusal;
    organizationName: string;
    counts: {
        activeMembers: number;
        pendingInvites: number;
        reviewedPullRequests: number;
    };
    connections: Array<{
        id: string;
        platform: string;
        action: ConnectionDeletionAction;
    }>;
    billing: {
        applicable: boolean;
        trialEndsAt?: string | null;
        subscriptions: Array<{
            scope: "workspace" | "connection";
            planType: string | null;
            status: string;
            renewsAt: string | null;
        }>;
        creditBalanceUsd: number;
    };
    retention: Array<{ what: string; window: string }>;
    deletion: { id: string; status: string } | null;
};

/** `pending`: switched off now; `requested`: starts once billing confirms. */
export type OrganizationDeletionRequestResult = {
    deletionId: string;
    status: "pending" | "requested";
};

/** The code the API sends with a refused deletion. */
export type DeletionRefusalCode =
    | "SOLE_OWNER"
    | "LAST_MEMBER"
    | "CONFIRMATION_MISMATCH"
    | "ALREADY_REQUESTED"
    | OrganizationDeletionRefusal;
