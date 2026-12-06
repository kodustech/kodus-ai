export type Severity = 'info' | 'warning' | 'error' | 'critical';

/** Severity values the API may return before normalization. */
export type ApiSeverity = Severity | 'high' | 'medium' | 'low';

export type IssueCategory =
    | 'security_vulnerability'
    | 'performance'
    | 'code_quality'
    | 'best_practices'
    | 'style'
    | 'bug'
    | 'complexity'
    | 'maintainability';

export interface CodeFix {
    type: 'replace' | 'insert' | 'delete';
    startLine: number;
    endLine: number;
    oldCode: string;
    newCode: string;
}

export interface ReviewIssue {
    file: string;
    line: number;
    endLine?: number;
    severity: Severity;
    category?: IssueCategory;
    message: string;
    suggestion?: string;
    recommendation?: string;
    ruleId?: string;
    fixable?: boolean;
    fix?: CodeFix;
}

export interface ReviewResult {
    summary: string;
    issues: ReviewIssue[];
    filesAnalyzed: number;
    duration: number;
    /** What the review did differently from what was asked (e.g. a `--heavy`
     *  the plan runs Balanced), for callers that read no spinner. */
    notices?: string[];
}

export interface ApiFileSuggestion {
    id: string;
    relevantFile: string;
    filePath?: string;
    language?: string;
    suggestionContent: string;
    /** The whole explanation; suggestionContent is the short body shown on the PR. */
    fullExplanation?: string;
    existingCode?: string;
    improvedCode?: string;
    oneSentenceSummary?: string;
    relevantLinesStart?: number;
    relevantLinesEnd?: number;
    label?: string;
    severity?: ApiSeverity;
    deliveryStatus?: string;
    implementationStatus?: string;
}

export interface ApiPrLevelSuggestion {
    id: string;
    suggestionContent: string;
    fullExplanation?: string;
    oneSentenceSummary?: string;
    label?: string;
    severity?: ApiSeverity;
    deliveryStatus?: string;
    files?: {
        violatedFileSha?: string[];
        relatedFileSha?: string[];
    };
}

export interface ApiSuggestionsObject {
    files?: ApiFileSuggestion[];
    prLevel?: ApiPrLevelSuggestion[];
}

export interface PullRequestSuggestionsResponse {
    summary?: string;
    issues?: ReviewIssue[];
    suggestions?: ReviewIssue[] | ApiSuggestionsObject;
    filesAnalyzed?: number;
    duration?: number;
    markdown?: string;
    deliveryStatus?: string;
}

export interface BusinessValidationResponse {
    accepted: boolean;
    mode: 'local_diff';
    command: string;
    repositoryName?: string;
    taskReference?: string;
    /** One line per requirement, then the status. */
    result: string;
    /** The same verdict, structured. Absent on servers older than the requirement-level verdict. */
    verdict?: BusinessValidationVerdict;
}

/** Per task, the requirements with their state, evidence and action, plus changes not in the task. */
export interface BusinessValidationVerdict {
    status:
        | 'compliant'
        | 'issues_found'
        /** Every checked task passed, but another wasn't checked: too thin or not judged. */
        | 'incomplete'
        | 'skipped'
        | 'task_too_thin'
        | 'task_missing'
        | 'task_required';
    passed: boolean;
    reason?: string;
    message?: string;
    tasks: Array<Record<string, unknown>>;
    /** Tasks the model failed or ran out of time on: not checked. */
    notJudged?: Array<Record<string, unknown>>;
    /** Tasks beside checked ones with no criteria to check against. */
    thinTasks?: Array<Record<string, unknown>>;
}

export interface ReviewConfig {
    org?: string;
    repo?: string;
    severity?: Severity;
    rules?: {
        security?: boolean;
        performance?: boolean;
        style?: boolean;
        bestPractices?: boolean;
    };
    rulesOnly?: boolean;
    fast?: boolean;
    /** Free-text steering directive (`--focus`); sanitized + capped server-side. */
    focus?: string;
    /** `--heavy` / `--balanced`: the review mode asked for, over the one set in
     *  settings. */
    heavy?: boolean;
    balanced?: boolean;
    files?: FileContent[];
}

export interface FileContent {
    path: string;
    content: string;
    status: 'added' | 'modified' | 'deleted' | 'renamed';
    diff: string;
}

export interface TrialReviewResult extends ReviewResult {
    trialInfo?: {
        reviewsUsed: number;
        reviewsLimit: number;
        resetsAt: string;
    };
    rateLimit?: {
        remaining: number;
        limit: number;
        resetAt?: string;
    };
}
