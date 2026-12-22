/**
 * Typed notification event catalog.
 *
 * Adding a new event:
 * 1. Add the enum member below.
 * 2. Add its payload type to `NotificationPayloadMap`.
 * 3. Add its defaults to `defaults.ts`.
 * Done — compile errors guide you if the payload is wrong at the call-site.
 */
export enum NotificationEvent {
    // ── Auth ────────────────────────────────────────────────────
    AUTH_EMAIL_CONFIRMATION = 'auth.email_confirmation',
    AUTH_FORGOT_PASSWORD = 'auth.forgot_password',

    // ── Organization / Team ────────────────────────────────────
    TEAM_MEMBER_INVITED = 'team.member_invited',
    ORG_MEMBER_REMOVED = 'org.member_removed',
    ORG_ROLE_CHANGED = 'org.role_changed',

    // ── Kody Rules ─────────────────────────────────────────────
    KODY_RULES_GENERATED = 'kody_rules.generated',

    // ── IDE rule sync ──────────────────────────────────────────
    IDE_RULES_SYNCED = 'ide.rules_synced',
    IDE_RULES_SYNC_FAILED = 'ide.rules_sync_failed',

    // ── Code review ────────────────────────────────────────────
    REVIEW_AUTO_APPROVED = 'review.auto_approved',
    DEEP_SCAN_ADVISORIES = 'deep_scan.advisories',
    DEEP_SCAN_COMPLETED = 'deep_scan.completed',
    DEEP_SCAN_FAILED = 'deep_scan.failed',
    DEEP_SCAN_BUDGET_REACHED = 'deep_scan.budget_reached',
    DEEP_SCAN_OWNED_FINDINGS = 'deep_scan.owned_findings',
    REVIEW_FAILED = 'review.failed',
    REVIEW_SKIPPED_NO_LICENSE = 'review.skipped_no_license',

    // ── Git integration ────────────────────────────────────────
    CODE_HOST_CREDENTIAL_REJECTED = 'integration.code_host_credential_rejected',

    // ── SSO ────────────────────────────────────────────────────
    SSO_DOMAIN_VERIFICATION = 'sso.domain_verification',

    // ── Cockpit reports ────────────────────────────────────────
    REPO_REPORT = 'cockpit.repo_report',
    ORG_REPORT = 'cockpit.org_report',

    // ── Billing ────────────────────────────────────────────────
    BILLING_PAYMENT_FAILED = 'billing.payment_failed',
    BILLING_TRIAL_EXPIRING = 'billing.trial_expiring',

    // ── BYOK ───────────────────────────────────────────────────
    BYOK_LLM_ERRORS_THRESHOLD = 'byok.llm_errors_threshold',

    // ── Spend limit ────────────────────────────────────────────
    SPEND_LIMIT_THRESHOLD_REACHED = 'spend_limit.threshold_reached',
    SPEND_LIMIT_EXCEEDED_FINAL = 'spend_limit.exceeded_final',

    // ── Prepaid credits (Kodus as the provider) ────────────────
    CREDITS_PURCHASED = 'credits.purchased',
    CREDITS_LOW = 'credits.low',
    CREDITS_EXHAUSTED = 'credits.exhausted',

    // ── Kody Rules (continued) ─────────────────────────────────
    RULE_FILE_REFERENCES_INVALID = 'rule.file_references_invalid',
    KODY_RULES_AUTO_PAUSED = 'kody_rules.auto_paused',
    KODY_RULES_AUTO_PAUSE_DIGEST = 'kody_rules.auto_pause_digest',

    // ── Business Logic ─────────────────────────────────────────
    BUSINESS_LOGIC_SOURCE_UNAVAILABLE = 'business_logic.source_unavailable',

    // ── Security (future — critical) ───────────────────────────
    // SECURITY_API_KEY_LEAKED = 'security.api_key_leaked',
}

// ────────────────────────────────────────────────────────────────
// Payload map — one entry per event.
// The emitter generic `emit<E>()` infers the payload type at
// compile time, so a wrong payload is a build error.
// ────────────────────────────────────────────────────────────────

/** One auto-paused rule, as listed in its notifications. */
export interface KodyRuleAutoPauseEntry {
    ruleId: string;
    title: string;
    /** `null` or absent for a global rule. */
    repositoryId?: string | null;
    repositoryName?: string | null;
    directoryId?: string | null;
    state: 'ignored' | 'noisy' | 'unused';
    triggers: number;
    implemented: number;
    rate: number;
    thumbsUp: number;
    thumbsDown: number;
    /** Length of the usage window the rule was judged on. */
    windowDays: number;
    /** The window started at the rule's last resume, not a full look-back. */
    sinceResume?: boolean;
    pausedAt: string;
    /** Digest only: the rule was resumed before the digest went out. */
    resumed?: boolean;
}

export type DeepScanPayload = {
    scanId: string;
    repoName: string;
    scheduled: boolean;
    partial?: boolean;
    /** How many counts went up since the last scan; numbers only, never findings. */
    wentUp?: number;
    /** How many serious cloud checks are new or worse; a number only. */
    cloudNew?: number;
    /** New findings per owner (names only, no finding text), most first. */
    owners?: { name: string; count: number }[];
};

/**
 * New findings in files one member owns. Email shows the counts only; the
 * in-app body carries each line (what can happen, how sure, next step),
 * an unproven finding only as its open question.
 */
export type DeepScanOwnedPayload = DeepScanPayload & {
    owner: string;
    total: number;
    tiers: {
        proven: number;
        assumes: number;
        questions: number;
        /** Proven on code that has changed since; absent on older events. */
        recheck?: number;
    };
    lines: string[];
    /** The finding the link opens when there is one. */
    issueId?: string;
};

export interface NotificationPayloadMap {
    [NotificationEvent.AUTH_EMAIL_CONFIRMATION]: {
        token: string;
        email: string;
        organizationName: string;
        organizationAndTeamData?: {
            organizationId?: string;
            teamId?: string;
        };
    };

    [NotificationEvent.AUTH_FORGOT_PASSWORD]: {
        email: string;
        name: string;
        token: string;
    };

    [NotificationEvent.TEAM_MEMBER_INVITED]: {
        /** What the invite email shows; never the user entity. */
        user: {
            email: string;
            organization?: { name?: string };
            teamMember?: Array<{ name?: string; team?: { name?: string } }>;
        };
        inviterEmail: string;
        inviteLink: string;
    };

    [NotificationEvent.KODY_RULES_GENERATED]: {
        /** All active users in the org receive the notification. */
        users: Array<{ email: string; name: string }>;
        rules: string[];
        organizationName: string;
    };

    [NotificationEvent.SSO_DOMAIN_VERIFICATION]: {
        token: string;
        email: string;
        organizationName: string;
        domain: string;
    };

    [NotificationEvent.REPO_REPORT]: {
        recipient: { email: string; name: string };
        props: Record<string, unknown>;
    };

    [NotificationEvent.ORG_REPORT]: {
        recipient: { email: string; name: string };
        props: Record<string, unknown>;
    };

    // ── Organization / Team ────────────────────────────────────

    [NotificationEvent.ORG_MEMBER_REMOVED]: {
        removedUser: { name?: string; email?: string };
        removedBy: string;
        removedAt: string;
        organizationName: string;
    };

    [NotificationEvent.ORG_ROLE_CHANGED]: {
        /** The member whose role changed (this notifies admins, not them). */
        affectedUserEmail: string;
        previousRole: string;
        newRole: string;
        changedBy: string;
        organizationName: string;
    };

    // ── IDE rule sync ──────────────────────────────────────────

    [NotificationEvent.IDE_RULES_SYNCED]: {
        repoName: string;
        /** Scope the rules landed in — links the notification to its page. */
        repositoryId?: string;
        rulesCount: number;
        syncMode: 'fast' | 'full' | 'changed-files';
    };

    [NotificationEvent.IDE_RULES_SYNC_FAILED]: {
        repoName: string;
        /** Scope the sync targeted — links the notification to its page. */
        repositoryId?: string;
        reason: string;
        correlationId: string;
    };

    // ── Code review ────────────────────────────────────────────

    [NotificationEvent.REVIEW_AUTO_APPROVED]: {
        prUrl: string;
        repoName: string;
        approvedAt: string;
    };

    [NotificationEvent.DEEP_SCAN_ADVISORIES]: DeepScanPayload & {
        count: number;
        ids: string[];
        /** How many of them are used in real attacks. */
        attacked?: number;
    };
    [NotificationEvent.DEEP_SCAN_COMPLETED]: DeepScanPayload;
    [NotificationEvent.DEEP_SCAN_FAILED]: DeepScanPayload;
    [NotificationEvent.DEEP_SCAN_BUDGET_REACHED]: DeepScanPayload;
    [NotificationEvent.DEEP_SCAN_OWNED_FINDINGS]: DeepScanOwnedPayload;
    [NotificationEvent.REVIEW_FAILED]: {
        prUrl: string;
        repoName: string;
        reason: string;
        correlationId: string;
    };

    [NotificationEvent.REVIEW_SKIPPED_NO_LICENSE]: {
        prUrl: string;
        repoName: string;
        ownerContact?: string;
        authorUsername?: string;
    };

    // ── Git integration ────────────────────────────────────────

    /** The git host refused the credential a review read the PR with. */
    [NotificationEvent.CODE_HOST_CREDENTIAL_REJECTED]: {
        /** Display name of the host, e.g. "Bitbucket". */
        platform: string;
        /** 401: the credential was rejected. 403: it was refused access. */
        httpStatus: 401 | 403;
        repoName?: string;
        prUrl?: string;
        /** The connection the PR routed to, when the workspace has several. */
        integrationId?: string;
        /**
         * `token`: a credential of the customer's, updated in Settings → Git.
         * `app`: a GitHub App installation or an OAuth grant, reconnected
         * instead. Absent when the connection's record could not be read.
         */
        credentialKind?: 'token' | 'app';
    };

    // ── Billing ────────────────────────────────────────────────

    [NotificationEvent.BILLING_PAYMENT_FAILED]: {
        amount: number;
        currency: string;
        failureReason: string;
        nextRetryAt?: string;
        updatePaymentUrl?: string;
    };

    [NotificationEvent.BILLING_TRIAL_EXPIRING]: {
        trialEndsAt: string;
        daysRemaining: number;
        upgradeUrl?: string;
    };

    // ── Business Logic ─────────────────────────────────────────

    [NotificationEvent.BUSINESS_LOGIC_SOURCE_UNAVAILABLE]: {
        /** The task tracker that stopped answering. */
        tracker: string;
        /** What it answered, when it answered anything. */
        error?: string;
        repositoryId?: string;
    };

    // ── BYOK ───────────────────────────────────────────────────

    [NotificationEvent.BYOK_LLM_ERRORS_THRESHOLD]: {
        provider: string;
        errorCount: number;
        windowStart: string;
        windowEnd: string;
        sampleError: string;
        /** `LlmErrorCategory` of the sample error; absent when unclassified. */
        category?: string;
        httpStatus?: number;
        /** The sample error is a routing refusal (see ClassifiedErrorInfo). */
        routingRefusal?: boolean;
    };

    // ── Spend limit ────────────────────────────────────────────

    [NotificationEvent.SPEND_LIMIT_THRESHOLD_REACHED]: {
        /** Threshold crossed: 50, 75, 90, or 100. */
        percentage: number;
        monthlyLimitUsd: number;
        spentUsd: number;
        /** Calendar month the spend covers — YYYY-MM in UTC. */
        periodKey: string;
    };

    [NotificationEvent.SPEND_LIMIT_EXCEEDED_FINAL]: {
        monthlyLimitUsd: number;
        spentUsd: number;
        periodKey: string;
    };

    // ── Prepaid credits (Kodus as the provider) ────────────────

    [NotificationEvent.CREDITS_PURCHASED]: {
        creditUsd: number;
        balanceUsd: number;
    };

    [NotificationEvent.CREDITS_LOW]: {
        balanceUsd: number;
        thresholdUsd: number;
        topUpUrl?: string;
    };

    [NotificationEvent.CREDITS_EXHAUSTED]: {
        balanceUsd: number;
        topUpUrl?: string;
    };

    // ── Kody Rules (file reference validation) ────────────────

    [NotificationEvent.RULE_FILE_REFERENCES_INVALID]: {
        source: 'ide' | 'manual' | 'auto_recheck';
        repoName: string;
        /** Scope the affected rules live in — links each one to its page. */
        repositoryId?: string;
        invalidCount: number;
        issues: Array<{
            ruleId: string;
            ruleName: string;
            filePath: string;
            reason: string;
        }>;
    };

    /** Rules one run of the auto-pause cron paused. */
    [NotificationEvent.KODY_RULES_AUTO_PAUSED]: {
        rules: KodyRuleAutoPauseEntry[];
    };

    /** Weekly email of the rules auto-paused since the last digest. */
    [NotificationEvent.KODY_RULES_AUTO_PAUSE_DIGEST]: {
        rules: KodyRuleAutoPauseEntry[];
        periodStart: string;
        periodEnd: string;
    };
}
