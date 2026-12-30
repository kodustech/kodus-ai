import type { CodeStamp } from "@libs/security-scan/domain/proof-age";
import type { SeverityLevel } from "src/core/types";

export type IssueStatus = "open" | "dismissed" | "resolved";

export type IssueCategory =
    | "performance_and_optimization"
    | "security"
    | "error_handling"
    | "refactoring"
    | "maintainability"
    | "potential_issues"
    | "code_style"
    | "documentation_and_comments"
    | "kody_rules"
    | "breaking_changes"
    | "deterministic"
    | "repo_instruction";

/** Where an issue was born. The API omits it for code review issues. */
export type IssueSource = "code_review" | "security_scan";

export type IssueOwner = {
    gitId: string;
    username: string;
    email?: string;
    origin?: "pr_author" | "codeowners" | "last_author";
};

export type SecurityVulnerabilityClass =
    | "authz"
    | "injection"
    | "ssrf"
    | "data_exposure"
    | "secret_identity"
    | "misconfiguration"
    | "resource_exhaustion"
    | "llm"
    | "rule_abuse";

export type IssueReaderCheck = {
    /**
     * `clear`: the httpOnly rule judged the change and broke no reader found,
     * never "safe". `unchecked`: readers found (maybe none), not judged.
     */
    status: "clear" | "breaks-reader" | "unchecked" | "stale";
    /** The rule that judged it; a `clear` without it was never judged. */
    judged?: "http-only";
    readers: {
        file: string;
        line: number;
        kind: "production" | "test" | "docs";
        /** A page script reads the cookie here. */
        clientRead?: true;
    }[];
    totalReaders: number;
    searchedLiterals: string[];
    checked: "source-only";
    commitSha: string;
};

export type IssueFixCheck = {
    number: number;
    url: string;
    sha: string;
    at: string;
    model: string;
    verdict: "confirmed" | "not_confirmed" | "not_checked";
    code?: string;
    reason?: string;
    places: {
        file: string;
        line: number;
        verdict: "confirmed" | "not_confirmed" | "untouched" | "not_checked";
        role?: "primary" | "occurrence" | "path";
        code?: string;
        reason?: string;
        quote?: string;
    }[];
    readers?: { untouched: number; sample: { file: string; line: number }[] };
};

export type IssueSecurityDetails = {
    cwe?: string;
    vulnerabilityClass?: SecurityVulnerabilityClass;
    symbol?: string;
    startLine?: number;
    endLine?: number;
    candidateFixes?: { number: number; url: string }[];
    verifiedFixes?: {
        number: number;
        url: string;
        sha: string;
        at: string;
        /** What closed it. Entries from before it was stored lack both. */
        evidence?: { file: string; line: number; quote: string }[];
        model?: string;
    }[];
    /** The last five fix checks, whatever their verdict. */
    fixChecks?: IssueFixCheck[];
    lastSeenAt?: string;
    evidence?: {
        attackPath: {
            file: string;
            line: number;
            note: string;
            /** `unlocated`: the note's code was not found near this line. */
            located?: "exact" | "near" | "unlocated";
        }[];
        reproduction?: {
            path: string;
            content: string;
            command: string;
            executed: boolean;
            exitCode?: number;
            reproduced?: boolean;
            /** It ran but could not exercise the code (missing dependency or runner). */
            inconclusive?: boolean;
            output?: string;
        };
        /** The deployment or configuration fact the finding depends on. */
        assumption?: string;
        /** What an attacker must already have or control for it to work. */
        foothold?: string;
        /** The scan's short text; older findings have none. */
        summary?: { impact?: string; condition?: string; fix?: string };
        /** False when the independent check could not judge it. */
        verified?: boolean;
        /** The code it was checked against, and the same files as a later scan saw them. */
        provenAt?: CodeStamp;
        seenAt?: CodeStamp;
        /** Who else reads what the fix would change, found by literal search. */
        readerCheck?: IssueReaderCheck;
    };
    /** Other places of the same root cause, folded into this issue. */
    occurrences?: {
        fingerprint: string;
        title: string;
        cwe?: string;
        filePath: string;
        startLine: number;
        endLine: number;
        symbol?: string;
        /** This place's own rating; the issue's severity is the worst of its places. */
        severity?: string;
    }[];
    /** Set when this issue was folded into another as a duplicate. */
    duplicateOf?: string;
    /** Why a person dismissed it, and the day it reopens. */
    dismissal?: {
        category:
            | "false-positive"
            | "accepted-risk"
            | "will-not-fix"
            | "mitigated-elsewhere";
        reason?: string;
        until?: string;
        by?: { userId?: string; email?: string } | "system";
        at: string;
    };
    /** Who said it makes sense, and whether the reader is one of them. */
    agreement?: { mine: boolean; by: string[] };
};

export type IssueListItem = {
    createdAt: string;
    filePath: string;
    label: IssueCategory;
    repository: {
        name: string;
        id: string;
        platform?: string;
        /** The Git instance; set on deep scan findings. */
        host?: string;
    };
    severity: SeverityLevel;
    status: IssueStatus;
    title: string;
    uuid: string;
    prNumbers: string[];
    kodyRule?: {
        number?: string;
        title?: string;
    } | null;
    source?: IssueSource;
    cwe?: string;
    owner?: IssueOwner;
    /** Deep scan findings: the class and line of its open question. */
    vulnerabilityClass?: SecurityVulnerabilityClass;
    startLine?: number;
    /** Deep scan findings: whether a second read judged it, and what it assumed. */
    evidence?: {
        verified?: boolean;
        reproduction?: { executed?: boolean; reproduced?: boolean };
        assumption?: string;
        foothold?: string;
        attackPath?: { file: string; line: number; note: string }[];
        /** The code it was checked against, and as a later scan saw it. */
        provenAt?: CodeStamp;
        seenAt?: CodeStamp;
    };
    /** Deep scan findings: what became of it (the overview's outcome summary). */
    resolvedAt?: string;
    lastSeenCommitSha?: string;
    /** The scan that last read its place without finding it. */
    lastMissedScanId?: string;
    duplicateOf?: string;
    verifiedFixes?: { number: number; url: string }[];
    dismissal?: IssueSecurityDetails["dismissal"];
};

export type IssueItem = {
    title: string;
    description: string;
    age: string;
    label: IssueCategory;
    severity: SeverityLevel;
    status: IssueStatus;
    fileLink: { label: string; url: string };
    prLinks: [{ label: string; url: string }];
    repositoryLink: { label: string; url: string };
    reactions: { thumbsUp: number; thumbsDown: number };
    gitOrganizationName: string;
    language: string;
    repository: {
        id: string;
        name: string;
    };
    kodyRule?: {
        number?: string;
        title?: string;
    } | null;
    source?: IssueSource;
    owner?: IssueOwner;
    security?: IssueSecurityDetails;
};

export type IssueCreationConfigResponse = {
    uuid: string;
    configKey: string;
    configValue: boolean | { enabled: boolean };
};
