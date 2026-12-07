/**
 * Interface and types for license service.
 */

import { OrganizationAndTeamData } from '@libs/core/infrastructure/config/types/general/organizationAndTeamData';

export enum SubscriptionStatus {
    TRIAL = 'trial',
    ACTIVE = 'active',
    PAYMENT_FAILED = 'payment_failed',
    CANCELED = 'canceled',
    EXPIRED = 'expired',
    SELF_HOSTED = 'self-hosted',
    LICENSED_SELF_HOSTED = 'licensed-self-hosted',
}

export type SelfHostedLicensePayload = {
    iss: string;
    sub: string;
    iat: number;
    exp: number;
    plan: string;
    seats: number;
    features: string[];
    customer: string;
};

export type OrganizationLicenseValidationResult = {
    valid: boolean;
    subscriptionStatus?: SubscriptionStatus;
    trialEnd?: Date;
    numberOfLicenses?: number;
    planType?: string;
    expiresAt?: string;
    byok?: boolean;
    trialReviewCreditsTotal?: number;
    trialReviewCreditsUsed?: number;
    trialReviewCreditsRemaining?: number;
    trialCreditTier?: string;
    trialUnlocks?: TrialUnlock[];
    /** Prepaid-credit balance (USD) for models routed by Kodus ("Kodus as the
     *  provider"). Absent when billing predates the ledger. May be negative:
     *  usage is metered after the fact, so the gate blocks the NEXT review. */
    creditBalanceUsd?: number;
    /** The paid capabilities the license grants beyond its plan, by key (e.g.
     *  `kody-runtime`). Self-hosted: the key's `features` claim. Cloud: billing's
     *  grants for the organization. Absent or empty grants nothing; a policy reads
     *  it for its own key only (`libs/ee/runtime/runtime-entitlement-policy.ts`). */
    entitlements?: string[];
    /** The license service could not be asked (5xx, rate limit, timeout,
     *  network). `valid` is false in that case, but that says nothing about
     *  the organization's license: callers must not report "no subscription"
     *  from a read that never happened. */
    unavailable?: boolean;
};

// ── Prepaid credits ("Kodus as the provider") ────────────────────────────

export type CreditBalance = {
    balanceUsd: number;
    lowThresholdUsd: number;
    markupPct: number;
    packsUsd: number[];
    minPurchaseUsd: number;
    maxPurchaseUsd: number;
    lifetimePurchasedUsd: number;
    lifetimeDebitedUsd: number;
    lastPurchaseAt: string | null;
};

export type CreditLedgerEntryType = 'purchase' | 'debit' | 'adjustment' | 'refund';

export type CreditLedgerEntry = {
    id: string;
    organizationId: string;
    teamId?: string | null;
    type: CreditLedgerEntryType;
    /** Signed USD: purchases positive, debits negative. */
    amountUsd: number;
    balanceAfterUsd: number;
    usageKey: string;
    metadata?: Record<string, unknown>;
    createdAt: string;
};

export type DebitCreditsEntry = {
    /** Idempotency key — a telemetry span id. */
    usageKey: string;
    /** List-price cost of the usage (USD, positive). */
    amountUsd: number;
    metadata?: Record<string, unknown>;
};

export type DebitCreditsResult = {
    applied: number;
    skipped: number;
    appliedUsd: number;
    balanceUsd: number;
    lowBalance: boolean;
    exhausted: boolean;
};

export type CreditCheckoutResult = {
    url: string;
    creditUsd: number;
    chargeUsd: number;
    markupPct: number;
};

export type UserWithLicense = {
    git_id: string;
    status?: 'active' | 'inactive';
    /**
     * A seat from before seats recorded their Git connection: it serves every
     * connection of the workspace, so no single connection's members decide it.
     */
    sharedAcrossConnections?: true;
};

export type TrialUnlock = {
    key: string;
    status: 'locked' | 'available' | 'completed' | 'claimed' | string;
    rewardCredits?: number;
    title?: string;
    description?: string;
    completedAt?: string;
};

export type ConsumeTrialReviewCreditResult = {
    allowed: boolean;
    reason?: string;
    alreadyConsumed?: boolean;
    trialReviewCreditsTotal?: number;
    trialReviewCreditsUsed?: number;
    trialReviewCreditsRemaining?: number;
    trialCreditTier?: string;
    trialUnlocks?: TrialUnlock[];
};

export const LICENSE_SERVICE_TOKEN = Symbol.for('LicenseService');

/** `ok: false`: billing could not be asked. `licensed: false`: billing has no licence for the workspace, so nothing binds. */
export type BindPrimaryConnectionResult =
    | { ok: false }
    | { ok: true; licensed: false }
    | { ok: true; licensed: true; primaryConnectionId: string | null };

export type ReleaseConnectionResult = 'released' | 'not_held' | 'failed';

export type WorkspaceConnectionLicenses = {
    primaryConnectionId: string | null;
    /** Connections billed on a subscription of their own. */
    ownLicenceConnectionIds: string[];
};

export interface ILicenseService {
    /**
     * Validate organization license.
     *
     * @param organizationAndTeamData Organization ID and team ID.
     * @returns Promise with validation result.
     */
    validateOrganizationLicense(
        organizationAndTeamData: OrganizationAndTeamData,
    ): Promise<OrganizationLicenseValidationResult>;

    /**
     * Get all users with license.
     *
     * @param params Organization ID and team ID.
     * @returns Promise with array of users with license.
     */
    getAllUsersWithLicense(
        organizationAndTeamData: OrganizationAndTeamData,
    ): Promise<UserWithLicense[]>;

    /**
     * Get all users ever assigned a license (including inactive).
     *
     * @param params Organization ID and team ID.
     * @returns Promise with array of all users ever assigned a license.
     */
    getAllUsersEverWithLicense(
        organizationAndTeamData: OrganizationAndTeamData,
    ): Promise<UserWithLicense[]>;

    /**
     * Assign license to a user.
     *
     * @param organizationAndTeamData Organization ID and team ID.
     * @param userGitId Git ID of the user to assign license to.
     * @param provider The git provider (e.g., 'github', 'gitlab').
     * @returns Promise with boolean indicating success.
     */
    assignLicense(
        organizationAndTeamData: OrganizationAndTeamData,
        userGitId: string,
        provider: string,
    ): Promise<boolean>;

    /**
     * Release several license seats in one shot.
     *
     * Deliberately batched rather than called once per user: both backends
     * read the seat list, mutate it and write the whole thing back, so
     * concurrent single-user revokes lose updates. Measured against the billing
     * service, five concurrent revokes left its assignedLicenses counter at 3
     * instead of 0; the same five sent as one batch settled at 0.
     *
     * Idempotent: revoking a seat the user does not hold succeeds.
     *
     * @param organizationAndTeamData Organization ID and team ID.
     * @param userGitIds Git IDs of the users to release seats from.
     * @param provider The git provider (e.g., 'github', 'gitlab'). Required by
     *   the billing service, which rejects a user entry without a gitTool.
     * @returns The git ids actually released, and those that could not be.
     */
    unassignLicenses(
        organizationAndTeamData: OrganizationAndTeamData,
        userGitIds: string[],
        provider: string,
    ): Promise<{ revoked: string[]; failed: string[] }>;

    /**
     * Atomically consume one Kodus-funded trial review credit.
     *
     * @param organizationAndTeamData Organization ID and team ID.
     * @param usageKey Optional idempotency key for the reviewed PR.
     */
    consumeTrialReviewCredit(
        organizationAndTeamData: OrganizationAndTeamData,
        usageKey?: string,
    ): Promise<ConsumeTrialReviewCreditResult>;

    /**
     * Provision a Kodus-managed trial for the organization.
     *
     * Idempotent: the billing service returns 409 when a license already
     * exists, which is treated as success. Returns true when a trial is in
     * place after the call (created now or already present), false when it
     * could not be provisioned. Trials are a cloud-only concept.
     *
     * @param organizationAndTeamData Organization ID and team ID.
     * @param byok Whether the org connected its own AI key during onboarding.
     */
    startTrial(
        organizationAndTeamData: OrganizationAndTeamData,
        byok: boolean,
    ): Promise<boolean>;

    /**
     * Ask billing to name the workspace connection that keeps the workspace
     * plan and seats. Billing names it only while none is named and the
     * connection has no licence of its own; the answer carries the primary
     * it holds afterwards. Never throws.
     */
    bindPrimaryConnection(
        organizationAndTeamData: OrganizationAndTeamData,
        connectionId: string,
    ): Promise<BindPrimaryConnectionResult>;

    /** A connection left the workspace; frees the primary slot if it held it. Never throws. */
    releaseConnection(
        organizationAndTeamData: OrganizationAndTeamData,
        connectionId: string,
    ): Promise<ReleaseConnectionResult>;

    /**
     * Records seats assigned before connections existed as the given
     * connection's, the organization's only one, before another is added.
     * Cloud seats live in billing, so only self-hosted has any.
     */
    attributeLegacySeats(
        organizationAndTeamData: OrganizationAndTeamData,
        connection: { uuid: string; platform: string },
    ): Promise<void>;

    /**
     * Before a connection is removed, its seats stop naming it and serve the
     * organization's connections again, as seats from before connections
     * did; a reconnected connection has a new id. Cloud seats live in
     * billing, so only self-hosted has any.
     */
    detachConnectionSeats(
        organizationAndTeamData: OrganizationAndTeamData,
        connectionId: string,
    ): Promise<void>;

    /** The workspace's primary connection and the connections billed on their own licence; null when billing could not be asked, or did not answer within `timeoutMs`. */
    getConnectionLicenses(
        organizationAndTeamData: OrganizationAndTeamData,
        options?: { timeoutMs?: number },
    ): Promise<WorkspaceConnectionLicenses | null>;

    // ── Prepaid credits ("Kodus as the provider") ────────────────────────

    /** Balance + commercial parameters, or null when billing has no license /
     *  is unreachable (callers fail open on null: no gate without a number). */
    getCreditBalance(
        organizationAndTeamData: OrganizationAndTeamData,
    ): Promise<CreditBalance | null>;

    listCreditLedger(
        organizationAndTeamData: OrganizationAndTeamData,
        options?: { limit?: number; before?: string; types?: CreditLedgerEntryType[] },
    ): Promise<CreditLedgerEntry[]>;

    /** Idempotent per entry.usageKey. Throws on transport failure so the
     *  metering sweep can retry the batch; a duplicate is `skipped`, not an
     *  error. */
    debitCredits(
        organizationAndTeamData: OrganizationAndTeamData,
        entries: DebitCreditsEntry[],
    ): Promise<DebitCreditsResult>;

    createCreditCheckout(
        organizationAndTeamData: OrganizationAndTeamData,
        creditUsd: number,
    ): Promise<CreditCheckoutResult | null>;
}
