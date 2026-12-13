export type CodeReviewLabel = {
    type: string;
    name: string;
    description: string;
};

export enum ParametersConfigKey {
    BOARD_PRIORITY_TYPE = "board_priority_type",
    PLATFORM_CONFIGS = "platform_configs",
    LANGUAGE_CONFIG = "language_config",
    CODE_REVIEW_CONFIG = "code_review_config",
    CENTRALIZED_CONFIG = "centralized_config",
    ISSUE_CREATION_CONFIG = "issue_creation_config",
}

export type CentralizedConfigValue = {
    enabled: boolean;
    repository: {
        id: string;
        name: string;
    } | null;
    activePullRequest?: {
        prUrl: string;
        prNumber?: number;
        sourceBranch: string;
        targetBranch?: string;
        repository: {
            id: string;
            name: string;
        };
        createdAt: string;
        updatedAt: string;
    } | null;
};

export type CentralizedPrResponse = {
    mode: "centralized-pr";
    prUrl?: string;
    prNumber?: number;
    reused?: boolean;
    pending?: boolean;
    message?: string;
};

export const isCentralizedPrResponse = (
    value: unknown,
): value is CentralizedPrResponse => {
    if (!value || typeof value !== "object") {
        return false;
    }

    const obj = value as Record<string, unknown>;

    return (
        obj.mode === "centralized-pr" &&
        (!("prUrl" in obj) || typeof obj.prUrl === "string") &&
        (!("prNumber" in obj) || typeof obj.prNumber === "number") &&
        (!("reused" in obj) || typeof obj.reused === "boolean") &&
        (!("pending" in obj) || typeof obj.pending === "boolean") &&
        (!("message" in obj) || typeof obj.message === "string")
    );
};

export enum OrganizationParametersConfigKey {
    TIMEZONE_CONFIG = "timezone_config",
    AUTO_JOIN_CONFIG = "auto_join_config",
    BYOK_CONFIG = "byok_config",
    COCKPIT_METRICS_VISIBILITY = "cockpit_metrics_visibility",
    AUTO_LICENSE_ASSIGNMENT = "auto_license_assignment",
    REVIEW_COMMAND_MODES_CONFIG = "review_command_modes_config",
}

export enum BoardPriorityType {
    LEXORANK_PRIORITY = "lexorank_priority",
    PRIORITY_FIELD = "priority_field",
    KANBAN_PRIORITY = "kanban_priority",
}

export type PlatformConfigValue = {
    finishOnboard?: boolean;
    finishProjectManagementConnection?: boolean;
    kodyLearningStatus?: KodyLearningStatus;
};

export enum KodyLearningStatus {
    ENABLED = "enabled",
    DISABLED = "disabled",
    GENERATING_RULES = "generating_rules",
    GENERATING_CONFIG = "generating_config",
}

export enum LanguageValue {
    ENGLISH = "en-US",
    PORTUGUESE_BR = "pt-BR",
    PORTUGUESE_PT = "pt-PT",
    SPANISH = "es-ES",
    FRENCH = "fr-FR",
    GERMAN = "de-DE",
    ITALIAN = "it-IT",
    DUTCH = "nl-NL",
    POLISH = "pl-PL",
    RUSSIAN = "ru-RU",
    ARABIC = "ar-SA",
    CHINESE_MAINLAND = "zh-CN",
    HINDI = "hi-IN",
    JAPANESE = "ja-JP",
    KOREAN = "ko-KR",
    VIETNAMESE = "vi-VN",
    THAI = "th-TH",
    SWEDISH = "sv-SE",
    FINNISH = "fi-FI",
    NORWEGIAN = "nb-NO",
    DANISH = "da-DK",
    CZECH = "cs-CZ",
    HUNGARIAN = "hu-HU",
    UKRAINIAN = "uk-UA",
    TAMIL = "ta-IN",
    TELUGU = "te-IN",
    HEBREW = "he-IL",
    TURKISH = "tr-TR",
    INDONESIAN = "id-ID",
    MALAY = "ms-MY",
    GREEK = "el-GR",
    ROMANIAN = "ro-RO",
    BULGARIAN = "bg-BG",
}

export enum Timezone {
    NEW_YORK = "America/New_York",
    SAO_PAULO = "America/Sao_Paulo",
    MELBOURNE = "Australia/Melbourne",
}

export type OrganizationParametersAutoJoinConfig = {
    enabled: boolean;
    domains: string[];
};

/** Review modes turned off for PR commands; a missing switch is on. */
export type OrganizationParametersReviewCommandModesConfig = {
    heavyBlocked?: boolean;
    ultraBlocked?: boolean;
};

export type OrganizationParametersAutoAssignConfig = {
    enabled: boolean;
    ignoredUsers: string[];
    allowedUsers?: string[];
    /** Release seats of users who left the git organization. Off by default. */
    autoRevokeRemovedUsers?: boolean;
    /** How long a user must stay missing from the git org before losing a seat. */
    revokeGraceDays?: number;
    /** Git id -> ISO timestamp of when the user was first seen missing. */
    pendingRevocations?: Record<string, string>;
    /**
     * Bot ids ever added to `ignoredUsers` automatically. Round-tripped by the
     * UI so removing a bot from the list is not undone by the next discovery
     * run on the API side.
     */
    seededBotIds?: string[];
    /**
     * Seats granted through "assign by git id", excluded from automatic seat
     * revocation because the member list cannot confirm they are still present.
     */
    manuallyAssignedIds?: string[];
    /** Each Git connection's own PR author lists; a connection with no entry uses the lists above. */
    connections?: Record<
        string,
        {
            ignoredUsers?: string[];
            allowedUsers?: string[];
            seededBotIds?: string[];
        }
    >;
};

export interface CockpitMetricsVisibility {
    tabs: {
        kodusReview: boolean;
        productivity: boolean;
        intent: boolean;
    };
    summary: {
        deployFrequency: boolean;
        prCycleTime: boolean;
        kodySuggestions: boolean;
        bugRatio: boolean;
        prSize: boolean;
    };
    details: {
        leadTimeBreakdown: boolean;
        prCycleTime: boolean;
        prsOpenedVsClosed: boolean;
        prsMergedByDeveloper: boolean;
        teamActivity: boolean;
    };
}
