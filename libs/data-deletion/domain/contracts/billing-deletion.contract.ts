export const BILLING_DELETION_TOKEN = Symbol.for('BillingDeletion');

export interface BillingDeletionPreview {
    /** False on self-hosted installs, where no billing service exists. */
    applicable: boolean;
    trialEndsAt?: string | null;
    subscriptions: Array<{
        scope: 'workspace' | 'connection';
        planType: string | null;
        status: string;
        renewsAt: string | null;
    }>;
    creditBalanceUsd: number;
}

export interface BillingCloseResult {
    /** True only when billing confirmed, against Stripe, that nothing in scope is active. */
    done: boolean;
    subscriptions: Array<{ id: string; scope: string; status: string }>;
    pendingTopUps: number;
    refundedTopUps: number;
}

/**
 * The billing service's side of an organization deletion. Every call is
 * idempotent and keyed by the deletion id, so a retry after a lost response
 * repeats nothing.
 */
export interface IBillingDeletion {
    preview(organizationId: string): Promise<BillingDeletionPreview>;
    /** Refuses new checkouts, credit purchases, auto top-ups and debits. */
    freeze(organizationId: string, deletionId: string): Promise<void>;
    /** Cancels every subscription in scope and settles in-flight top-ups. */
    close(
        organizationId: string,
        deletionId: string,
    ): Promise<BillingCloseResult>;
    /** Deletes billing records, leaving a tombstone for late Stripe events. */
    purge(organizationId: string, deletionId: string): Promise<void>;
}
