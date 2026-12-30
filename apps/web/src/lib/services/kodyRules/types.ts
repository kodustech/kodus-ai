import { ProgrammingLanguage } from 'src/core/enums/programming-language';
import { PlatformType, SeverityLevel } from 'src/core/types';

export enum KodyRuleInheritanceOrigin {
    GLOBAL = 'global',
    REPOSITORY = 'repository',
    DIRECTORY = 'directory',
}

export type KodyRuleAutoPause = {
    state: 'ignored' | 'noisy' | 'unused';
    /** ISO timestamps from the API. */
    pausedAt: string;
    windowStart: string;
    windowEnd: string;
    triggers: number;
    implemented: number;
    rate: number;
    thumbsUp: number;
    thumbsDown: number;
};

/** One automatic pause, from GET /kody-rules/auto-pause-history. */
export type KodyRuleAutoPauseHistoryItem = KodyRuleAutoPause & {
    id: string;
    ruleId: string;
    ruleTitle: string;
    /** `global` for a global rule. */
    repositoryId: string;
    directoryId: string | null;
    resumedAt: string | null;
    /** Email of who resumed it. */
    resumedBy: string | null;
    /** False once the rule is deleted. */
    ruleExists: boolean;
    currentStatus: KodyRulesStatus | null;
};

export type KodyRuleAutoPauseHistoryPage = {
    items: KodyRuleAutoPauseHistoryItem[];
    nextCursor: string | null;
    total: number;
    firstPausedAt: string | null;
};

/** The PR comment behind a rule or memory Kody wrote from a thread. */
export type KodyRuleConversationSource = {
    platformType: PlatformType;
    repository: { id: string; name: string };
    pullRequest: { number: number; url?: string };
    comment: { id: string; url?: string };
    requestedBy: { login: string; name?: string; id?: string };
};

export type KodyRule = {
    uuid?: string;
    status: KodyRulesStatus;
    type?: KodyRulesType;
    title: string;
    rule: string;
    path: string;
    /**
     * The library rule's language, forwarded on the import request so the
     * server can persist the rule with a language scope. Without it the import
     * lands unscoped and the rule applies to every file in every PR (#1832).
     */
    language?: keyof typeof ProgrammingLanguage;
    scope: 'file' | 'pull-request';
    severity: 'low' | 'medium' | 'high' | 'critical';
    repositoryId?: string;
    directoryId?: string;
    sourcePath?: string;
    /** For rules imported from a global-rules source repository. */
    sourceRepositoryId?: string;
    /**
     * True when this rule is PAUSED because activating it would exceed
     * the free plan's active-rule quota, rather than a user-initiated
     * pause. Rendered as "Locked" with an upgrade CTA instead of a plain
     * resume toggle.
     */
    lockedByPlan?: boolean;
    /** The rule's .kody/rules file stopped parsing; the rule keeps its last text. */
    sourceFileIssue?: "not_a_rule_template" | null;
    /**
     * Set while the rule is paused because Kody judged it ignored or noisy
     * (`kodyRulesAutoPauseEnabled`). Cleared on resume.
     */
    autoPause?: KodyRuleAutoPause | null;
    centralizedConfig?: {
        path: string;
        status: KodyRuleCentralizedStatus;
    };
    origin: KodyRulesOrigin;
    conversationSource?: KodyRuleConversationSource;
    /** ISO timestamps from the API; "recent" sort and the table read them. */
    createdAt?: string;
    updatedAt?: string;
    requestType?: KodyRuleRequestType;
    targetRuleUuid?: string;
    resolvedAt?: string;
    resolvedBy?: string;
    examples: KodyRulesExample[];
    inheritance?: {
        inheritable?: boolean;
        exclude?: string[];
        include?: string[];
    };
    syncError?: string;
    externalReferences?: Array<{
        filePath: string;
        repositoryName: string;
        originalText?: string;
        lineRange?: { start: number; end: number } | null;
    }>;
    syncErrors?: Array<
        | string
        | {
              fileName?: string;
              message?: string;
              errorType?: string;
              attemptedPaths?: string[];
              timestamp?: string;
          }
    >;
    referenceProcessingStatus?:
        'completed' | 'processing' | 'failed' | 'pending';
};

export type KodyRuleWithInheritanceDetails = KodyRule & {
    inherited?: KodyRuleInheritanceOrigin; // Internal frontend use only
    excluded?: boolean; // Internal frontend use only
};

export type LibraryRule = {
    uuid: string;
    title: string;
    rule: string;
    why_is_this_important: string;
    severity?: 'Low' | 'Medium' | 'High' | 'Critical';
    bad_example?: string;
    good_example?: string;
    /**
     * Optional list of MCP providers (display hint for UI).
     * Examples: ["Sentry", "Datadog"], ["Linear", "Jira"].
     */
    examples: KodyRulesExample[];
    tags: string[];
    language: keyof typeof ProgrammingLanguage;
    buckets?: string[];
    plug_and_play?: boolean;
    scope?: string;
    positiveCount?: number;
    negativeCount?: number;
    userFeedback?: string | null;
    likesCount?: number;
    isLiked?: boolean;
};

type KodyRulesExample = {
    snippet: string;
    isCorrect: boolean;
};

export type FindLibraryKodyRulesFilters = {
    name?: string;
    severity?: KodyRule['severity'];
    tags?: string[];
    language?: keyof typeof ProgrammingLanguage;
    buckets?: string[];
    plug_and_play?: boolean;
    uuid?: string;
    page?: number;
    limit?: number;
};

export type PaginatedResponse<T> = {
    data: T[];
    pagination: {
        currentPage: number;
        totalPages: number;
        totalItems: number;
        itemsPerPage: number;
        hasNextPage: boolean;
        hasPreviousPage: boolean;
    };
};

export type KodyRuleBucket = {
    slug: string;
    title: string;
    description: string;
    rulesCount: number;
};

// Mirrors the backend `KodyRulesOrigin`.
export enum KodyRulesOrigin {
    MANUAL = 'manual',
    LIBRARY = 'library',
    PAST_REVIEWS = 'past_reviews',
    REPO_FILE_SYNC = 'repo_file_sync',
    ONBOARDING_REPO_ANALYSIS = 'onboarding_repo_analysis',
    MCP_AGENT = 'mcp_agent',
    CLI = 'cli',
}

export enum KodyRulesStatus {
    ACTIVE = 'active',
    REJECTED = 'rejected',
    PENDING = 'pending',
    APPLIED = 'applied',
    DELETED = 'deleted',
    /** Soft-disable. Visible in the user's list but not enforced by review.
     *  Mirror of the backend `KodyRulesStatus.PAUSED`. Reversible. */
    PAUSED = 'paused',
}

export enum KodyRuleCentralizedStatus {
    SYNCED = 'synced',
    PENDING_ADD = 'pending_add',
    PENDING_EDIT = 'pending_edit',
    PENDING_DELETE = 'pending_delete',
}

export enum KodyRulesType {
    STANDARD = 'standard',
    MEMORY = 'memory',
}

export enum KodyRuleRequestType {
    CREATE = 'create',
    UPDATE = 'update',
}

export type KodyRulesCentralizedPrMetadata = {
    mode: 'direct' | 'centralized-pr';
    prUrl?: string;
    prNumber?: number;
    reused?: boolean;
    pending?: boolean;
    message?: string;
};

export type KodyRulesMutationResponse =
    KodyRule[] | KodyRulesCentralizedPrMetadata;

export type KodyRuleSuggestion = {
    id: string;
    relevantFile: string;
    language: string;
    suggestionContent: string;
    existingCode: string;
    improvedCode: string;
    oneSentenceSummary: string;
    relevantLinesStart: number;
    relevantLinesEnd: number;
    label: string;
    severity: string;
    rankScore: number;
    brokenKodyRulesIds: string[];
    priorityStatus: string;
    deliveryStatus: string;
    type: string;
    createdAt: string;
    updatedAt: string;
    prNumber: number;
    prTitle: string;
    prUrl: string;
    repositoryId: string;
    repositoryFullName: string;
};

export const resolveKodyRuleDisplaySeverity = ({
    severity,
}: {
    severity?: string;
}): SeverityLevel => {
    const normalizedSeverity = severity?.toLowerCase();

    if (
        normalizedSeverity === SeverityLevel.CRITICAL ||
        normalizedSeverity === SeverityLevel.HIGH ||
        normalizedSeverity === SeverityLevel.MEDIUM ||
        normalizedSeverity === SeverityLevel.LOW
    ) {
        return normalizedSeverity as SeverityLevel;
    }

    return SeverityLevel.LOW;
};
