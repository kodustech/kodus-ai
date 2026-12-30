export type IssueStatus = 'open' | 'resolved' | 'dismissed';

export type IssueSeverity = 'critical' | 'high' | 'medium' | 'low';

/** One row of GET /issues: the issues of the organization the user may read. */
export type IssueListItem = {
    uuid: string;
    title: string;
    severity: IssueSeverity;
    status: IssueStatus;
    filePath: string;
    label?: string;
    /** 'security_scan' for a deep-scan finding; absent for a code-review issue. */
    source?: string;
    cwe?: string;
    createdAt: string;
    repository: { id: string; name: string };
};

/** POST /issues/fix-prompt. */
export type IssuesFixPrompt = {
    /** Empty when no issue could be included. */
    prompt: string;
    included: string[];
    /** Unknown, or in a repository the user cannot read. */
    skipped: string[];
};

/** GET /issues/fix-prompt: the fix prompt is part of the deep scan's private alpha. */
export type IssuesFixPromptAvailability = {
    enabled: boolean;
};

/** One issue of GET /security-scans/checks: our words, a rule key, places. */
export type CheckIssue = {
    key: string;
    title: string;
    severity: IssueSeverity;
    source: string;
    fix: { text: string; command?: string };
    resources: { id: string; title: string; note?: string; command?: string }[];
};

/** GET /security-scans/checks: per repository, its latest finished scan. */
export type RepositoryChecks = {
    repository: { id: string; name: string; fullName: string };
    scanId: string;
    finishedAt?: string;
    partial: boolean;
    issues: CheckIssue[];
    prompt: string;
};
