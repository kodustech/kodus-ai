export interface Author {
    id: string;
    username: string;
    name: string;
}

// Daily digest ("PRs do dia") shown as the summary cards at the top of the list.
// A count is null when it was not requested (see GET_DAILY_DIGEST's `fields`).
export interface PullRequestsDailyDigest {
    date: string;
    reviewedToday: number | null;
    needsAttention: number | null;
    erroredToday: number | null;
    awaitingReview: number | null;
}

export type PullRequestsDailyDigestField = Exclude<
    keyof PullRequestsDailyDigest,
    "date"
>;

export interface PullRequestsDailyDigestResponse {
    data: PullRequestsDailyDigest;
}

// All-time counts per segment tab.
// `null` = the counter is not known: it was not requested, or the backend
// could not count it. Render it as unavailable, never as 0.
export interface PullRequestsFacets {
    all: number | null;
    needsAttention: number | null;
    errored: number | null;
    awaiting: number | null;
    mine: number | null;
}

export type PullRequestsFacetName = keyof PullRequestsFacets;

export interface PullRequestsFacetsResponse {
    data: PullRequestsFacets;
}

export interface AwaitingPullRequest {
    prId: string;
    prNumber: number;
    title: string;
    url: string;
    repositoryName: string;
    repositoryId: string;
    author: { username: string; name?: string };
    openedAt: string;
}

export interface AwaitingPullRequestsResponse {
    data: AwaitingPullRequest[];
}

export interface PullRequestAuthorOption {
    id: string;
    name: string;
    username: string;
    count: number;
}

export interface PullRequestAuthorsResponse {
    data: PullRequestAuthorOption[];
}

export interface AutomationExecution {
    uuid: string;
    status:
        | "success"
        | "error"
        | "in_progress"
        | "pending"
        | "skipped"
        | "partial_error";
    errorMessage: string | null;
    createdAt: string;
    updatedAt: string;
    origin: string;
}

export interface CodeReviewTimelineItem {
    uuid: string;
    createdAt: string;
    updatedAt: string;
    status: "in_progress" | "success" | "error" | "skipped" | "partial_error";
    message: string;
    stageName?: string | null;
    stageLabel?: string | null;
    metadata?:
        | {
              label?: string | null;
              visibility?: string | null;
              partialErrors?: Array<
                  | string
                  | {
                        path?: string;
                        file?: string;
                        message?: string;
                        isTimeout?: boolean;
                    }
              > | null;
              fileTimings?: Array<{
                  file: string;
                  durationMs: number;
                  status: "success" | "error" | "timeout";
              }> | null;
              cta?: {
                  label: string;
                  href: string;
                  external?: boolean;
              } | null;
          }
        | Record<string, any>
        | null;
    finishedAt?: string | null;
}

/**
 * Mirrors `ReviewWarning` from the backend
 * (libs/code-review/infrastructure/agents/engine/review-warnings.ts).
 * Emitted when the configured model's context window forced the
 * adaptive-fit pipeline into a degraded path. Surfaced in the admin
 * dashboard so operators can see when reviews ran at reduced fidelity;
 * intentionally absent from the PR author's GitHub comment.
 */
export type ReviewWarningKind =
    | "PROMPT_COMPACTED"
    | "CALLGRAPH_DROPPED"
    | "HUNK_HEADERS_ONLY"
    | "DIFF_TRUNCATED"
    | "LOW_SIGNAL_FILES_DROPPED"
    | "HEAVY_PASSES_SKIPPED"
    | "PROVIDER_FALLBACK"
    | "RULE_CONTEXT_UNAVAILABLE"
    | "RULE_JUDGED_ON_DIFF"
    | "BAD_FIX_DOWNGRADED"
    | "SANDBOX_UNAVAILABLE"
    | "CALLGRAPH_FAILED"
    | "SUGGESTIONS_DROPPED_PATH_MISMATCH"
    | "KODY_RULES_PARTIAL"
    | "VERIFY_UNAVAILABLE"
    | "SKILL_NOT_FOUND"
    | "SKILL_INVALID"
    | "SKILL_CHANGED_IN_PR"
    | "DOC_NOT_FOUND"
    | "KNOWLEDGE_TRUNCATED"
    | "KNOWLEDGE_UNAVAILABLE"
    | "SKILL_COMPATIBILITY"
    | "CLI_INSTALL_FAILED"
    | "CROSS_REPO_UNAVAILABLE"
    | "AST_GREP_UNAVAILABLE"
    | "CONFIG_FILE_KEY_IGNORED"
    | "HEAVY_LENSES_FAILED";

export interface ReviewWarning {
    kind: ReviewWarningKind;
    reason:
        | "small_context_window"
        | "provider_failover"
        | "lookup_unavailable"
        | "git_host_blocked"
        | "repository_access"
        | "lookup_failed"
        | "unusable_fix"
        | "sandbox_unavailable"
        | "callgraph_failed"
        | "path_mismatch"
        | "judge_shard_failed"
        | "large_pr"
        | "verify_failed"
        | "knowledge"
        | "cli_install_failed"
        | "tool_unavailable"
        | "config_file"
        | "patch_line_limit"
        | "no_symbol_to_search"
        | "lens_failed";
    contextWindowTokens: number;
    modelName: string;
    detail?: string;
    agentName?: string;
}

export interface PullRequestExecution {
    /** Present when the latest review recorded an approval decision. */
    approvalDecision?: {
        kind: "approve" | "hold" | "out-of-scope" | "disabled";
        reason: string;
        matchedPolicy?: { id: string; name: string };
        heldBy?: "risk";
    };
    /** The decision the PR stands on: its newest finished run that decided. */
    prApprovalDecision?: {
        kind: "approve" | "hold" | "out-of-scope" | "disabled";
        reason: string;
        matchedPolicy?: { id: string; name: string };
        heldBy?: "risk";
    };
    approvalReasonDeliveryFailure?: {
        decision: "hold" | "approve";
        reason: string;
        occurredAt: string;
    } | null;
    prId: string;
    prNumber: number;
    title: string;
    status: "open" | "closed" | "merged";
    merged: boolean;
    /** The mode this execution reviewed in; absent when it reviewed nothing. */
    reviewMode?: "balanced" | "heavy" | "ultra";
    url: string;
    baseBranchRef: string;
    headBranchRef: string;
    repositoryName: string;
    repositoryId: string;
    openedAt: string;
    closedAt: string;
    createdAt: string;
    updatedAt: string;
    provider: "GITHUB" | "GITLAB" | "BITBUCKET" | "AZURE_REPOS";
    author: Author;
    isDraft: boolean;
    automationExecution: AutomationExecution | null;
    codeReviewTimeline: CodeReviewTimelineItem[];
    enrichedData: Record<string, any>;
    suggestionsCount: {
        // Posted on the PR (deliveryStatus 'sent').
        sent: number;
        // Held back by the review config/priority rules ('not_sent').
        filtered: number;
        // Kody tried to post but couldn't ('failed'/'failed_lines_mismatch').
        failed?: number;
        // Superseded by a newer suggestion ('replaced').
        replaced?: number;
        bySeverity?: Record<"critical" | "high" | "medium" | "low", number>;
        categories?: string[];
    };
    // Deep-link target when the PR-list count is clicked: the delivered
    // finding that most wants attention (unresolved first, then severity),
    // picked by the backend. null when the PR has none.
    firstSentSuggestion?: { id: string; filePath: string } | null;
    reviewedCommitSha?: string | null;
    reviewedCommitUrl?: string | null;
    compareUrl?: string | null;
    executionId?: string | null;
    /** Adaptive-fit fidelity warnings — absent for full-fidelity runs. */
    reviewWarnings?: ReviewWarning[];
}

// GET /pull-requests/executions/totals — counted on its own, off the list.
export interface PullRequestExecutionsTotals {
    totalItems: number;
    // Distinct PRs matching the DB-level filters — the accurate header count.
    // Reflects only DB-level filters (see the use-case), so the client trusts
    // it as exact only when no Mongo-side suggestion/author filter is active.
    distinctPrTotal: number;
}

export interface PullRequestExecutionsTotalsResponse {
    data: PullRequestExecutionsTotals;
}

export interface PullRequestExecutionsPagination {
    // The list stopped counting by default; these two are present only from an
    // API that predates GET /pull-requests/executions/totals, or on an empty
    // result. Read the totals endpoint instead.
    totalItems?: number;
    distinctPrTotal?: number;
    // Resume point for the next fetch. Absent once the scan is exhausted —
    // that absence, not a short page, is what ends the infinite list.
    nextCursor?: string;
    hasNextPage?: boolean;
}

export type PullRequestExecutionsPayload =
    | PullRequestExecution[]
    | {
          data?: PullRequestExecution[] | null;
          _page_data?: PullRequestExecution[] | null;
          pagination?: PullRequestExecutionsPagination | null;
      }
    | null
    | undefined;

export interface PullRequestExecutionsResponse {
    data: PullRequestExecutionsPayload;
    statusCode: number;
    type: "Array" | string;
}

export interface PullRequestSuggestion {
    id?: string;
    filePath?: string;
    language?: string;
    suggestionContent?: string;
    existingCode?: string;
    improvedCode?: string;
    oneSentenceSummary?: string;
    relevantLinesStart?: number;
    relevantLinesEnd?: number;
    label?: string;
    severity?: string;
    deliveryStatus?: string;
    createdAt?: string;
    updatedAt?: string;
    comment?: { id: number | string; pullRequestReviewId: number | null };
}

export interface PullRequestSuggestionsPayload {
    prNumber: number;
    repositoryId: string;
    repositoryFullName?: string;
    suggestions: {
        files: PullRequestSuggestion[];
        prLevel: PullRequestSuggestion[];
    };
}

export interface PullRequestSuggestionsResponse {
    data: PullRequestSuggestionsPayload;
    statusCode: number;
    type: string;
}

export interface PullRequestFile {
    filename: string;
    status: string;
    additions: number;
    deletions: number;
    changes: number;
    patch?: string;
    previous_filename?: string;
}

export interface PullRequestCommit {
    sha: string;
    message: string;
    authorLogin?: string;
    authorAvatarUrl?: string;
    authoredAt?: string;
    htmlUrl: string;
}

export interface PullRequestFilesResponse {
    data: {
        files: PullRequestFile[];
        commits?: PullRequestCommit[];
        commitsUnavailable?: boolean;
    };
    statusCode: number;
    type: string;
}

/** The approval decision a PR's latest review run stored (#2955). */
export interface PullRequestDecision {
    executionId: string;
    reviewedAt?: string;
    /** The commit the decision was made for, when the run recorded it. */
    reviewedHeadSha?: string;
    /** The PR's head now, from the Git provider; absent when it could not be read. */
    currentHeadSha?: string;
    isLatestRun?: boolean;
    reviewInProgress?: boolean;
    decision?: {
        kind: "approve" | "hold" | "out-of-scope" | "disabled";
        reason: string;
        matchedPolicy?: { id: string; name: string };
        heldBy?: "risk";
        requiresHumanApproval?: boolean;
    };
    policies: Array<{
        id: string;
        name: string;
        status:
            | "matched"
            | "not-matched"
            | "unavailable"
            | "disabled"
            | "not-evaluated";
        reason: string;
        reasonText: string;
        /** Model prose: render as plain text only. */
        rationale?: string;
        /** What a failed file condition found: the PR's paths and line counts. */
        detail?: {
            files?: string[];
            moreFiles?: number;
            changedLines?: number;
            maxChangedLines?: number;
        };
    }>;
    risk?: {
        status: "disabled" | "assessed" | "unavailable";
        riskIdentified?: boolean;
        /** Model prose when assessed: render as plain text only. */
        reason?: string;
        rules?: Array<{ id: string; name: string }>;
        reviewedHeadSha?: string;
    };
}

export interface PullRequestDecisionResponse {
    data: PullRequestDecision | null;
    statusCode: number;
    type: string;
}
