import {
    ClusteringType,
    ReviewModeResponse,
    SuggestionType,
} from '@libs/core/domain/enums/code-review.enum';

import { DeliveryStatus } from '../enums/deliveryStatus.enum';
import { ImplementationStatus } from '../enums/implementationStatus.enum';
import type { ImplementationCheckRecord } from '../implementation-status';
import { PriorityStatus } from '../enums/priorityStatus.enum';
import { FeedbackType } from '@libs/platformData/domain/pullRequests/enums/feedbackType.enum';
import { SeverityLevel } from '@libs/common/utils/enums/severityLevel.enum';
import { LabelType } from '@libs/common/utils/codeManagement/labels';

// Per-PR delivered-suggestion counts, plus a breakdown of the SENT ones by
// severity. Powers the "needs attention" signal + severity filter on the PR
// dashboard list. Keys are the lowercased SeverityLevel values.
export type SuggestionSeverityBreakdown = Record<
    'critical' | 'high' | 'medium' | 'low',
    number
>;

export interface IApprovalReasonDeliveryFailure {
    decision: 'hold' | 'approve';
    reason: string;
    occurredAt: string;
    /** Snapshot whose approval was confirmed before the comment failed. */
    reviewedHeadSha?: string;
    reviewedBaseSha?: string;
}

/** A request as it is recorded, added to the ones on record. */
export interface KodyChangeRequestRecord {
    requestedAt: string;
    commentIds: string[];
    suggestionIds: string[];
    findingComments: KodyChangeRequestFindingComment[];
}

/** Which review comment a finding behind the request was posted as. */
export interface KodyChangeRequestFindingComment {
    suggestionId: string;
    commentId: string;
}

/** A suggestion behind Kody's change request, as the PR stores it. */
export interface KodyChangeRequestFinding {
    suggestionId: string;
    commentId?: string;
    implementationStatus?: unknown;
}

/**
 * Kody's "changes requested" standing on a PR. Written when the request is
 * made, so it can be taken back once the findings behind it are resolved,
 * with or without an approval.
 */
export interface IKodyChangeRequest {
    /** Of the latest request; a later one replaces it. */
    requestedAt: string;
    /** Review comments of the critical findings behind the request. */
    commentIds: string[];
    /**
     * The critical findings themselves. Absent on requests recorded before
     * it existed, which are judged by their comments alone.
     */
    suggestionIds?: string[];
    /**
     * The comment each finding was posted as, so a finding whose suggestion
     * was never stored is still judged by its thread.
     */
    findingComments?: KodyChangeRequestFindingComment[];
    /**
     * Summary comments the host keeps open next to the request (a GitLab
     * discussion, an Azure thread), resolved when it is withdrawn.
     */
    summaryCommentIds?: string[];
}

export interface IPullRequestWithKodyChangeRequest {
    number: number;
    provider: string;
    repository: { id: string; name: string };
    kodyChangeRequest: IKodyChangeRequest;
}

export interface ApprovalReasonDeliveryGuard {
    /** Logical publication attempt time, captured before provider I/O. */
    notAfter?: string;
    /** Repair only the notice that was read, never a replacement. */
    expectedFailure?: IApprovalReasonDeliveryFailure;
}

export interface SuggestionCountsBySeverity {
    // deliveryStatus === 'sent' — comment posted on the PR.
    sent: number;
    // deliveryStatus === 'not_sent' — held back by the review config/priority
    // rules (severity threshold, quantity limit, safeguard, clustering…).
    filtered: number;
    // deliveryStatus ∈ {'failed', 'failed_lines_mismatch'} — Kody tried to post
    // but couldn't (API error / lines no longer match the diff). A delivery
    // failure, NOT a config decision — kept separate so it isn't hidden.
    failed: number;
    // deliveryStatus === 'replaced' — superseded by a newer suggestion (e.g. a
    // re-review). Counted for reconciliation; not surfaced as a live signal.
    replaced: number;
    // Delivered (sent) suggestions the author still hasn't applied —
    // implementationStatus ≠ 'implemented' (not_implemented, partially, or a
    // legacy doc with no status). This is the "Needs attention" signal: it must
    // match the card count (countDeliveredPullRequests unresolvedOnly) so the
    // list you see on click can't disagree with the badge.
    unresolved: number;
    // Same unresolved set, broken down by severity — lets the UI lead with
    // critical/high (the urgent slice) without hiding the lower-severity tail.
    unresolvedBySeverity: SuggestionSeverityBreakdown;
    bySeverity: SuggestionSeverityBreakdown;
    // Distinct labels (categories) among the delivered suggestions, lowercased.
    categories: string[];
    // Deep-link target when the PR-list count is clicked (?file=...&
    // suggestion=... on the review screen): the delivered finding that most
    // wants attention — see deep-link-rank.ts. null when there is none.
    firstSentSuggestion?: { id: string; filePath: string } | null;
}

export interface IPullRequests {
    uuid?: string;
    approvalReasonDeliveryFailure?: IApprovalReasonDeliveryFailure | null;
    kodyChangeRequest?: IKodyChangeRequest;
    title: string;
    status: string;
    merged: boolean;
    /** Whether the last review ran in heavy mode. */
    heavy?: boolean;
    number: number;
    url: string;
    baseBranchRef: string;
    headBranchRef: string;
    repository: IRepository;
    openedAt: string;
    closedAt: string;
    files: IFile[];
    totalAdded?: number;
    totalDeleted?: number;
    totalChanges?: number;
    createdAt: string;
    updatedAt: string;
    provider: string;
    user: IPullRequestUser;
    reviewers?: IPullRequestUser[];
    assignees?: IPullRequestUser[];
    organizationId?: string;
    commits: ICommit[];
    syncedEmbeddedSuggestions?: boolean;
    syncedWithIssues?: boolean;
    /**
     * Saved while the code host refused the credential: the files and commits
     * were not read. The pull request's next event reads them.
     */
    filesPending?: boolean;
    suggestionsByPR?: ISuggestionByPR[];
    prLevelSuggestions?: ISuggestionByPR[];
    isDraft: boolean;
}

export interface ICommit {
    author: {
        id?: string;
        username?: string;
        name: string;
        email: string;
        date: string;
    };
    sha: string;
    message: string;
    createdAt: string;
}
export interface IRepository {
    id: string;
    name: string;
    fullName: string;
    language: string;
    url: string;
    createdAt: string;
    updatedAt: string;
}

export interface ISuggestion {
    id: string;
    relevantFile: string;
    language: string;
    suggestionContent: string;
    existingCode: string;
    improvedCode: string;
    oneSentenceSummary: string;
    fullExplanation?: string;
    relevantLinesStart: number;
    relevantLinesEnd: number;
    label: string;
    severity: string;
    rankScore?: number;
    /**
     * Where the finding came from when it was not the model — the rule that
     * fired, and the tool that ran it. Stored for our own measurement (which
     * rules earn their keep, how often a deterministic pass beats the agent);
     * deliberately not surfaced in the published comment, where the author
     * cares about the problem and not its provenance.
     */
    evidence?: {
        source: string;
        ruleId?: string;
        ruleUrl?: string;
        analyzerSeverity?: string;
    };
    brokenKodyRulesIds?: string[];
    clusteringInformation?: {
        type?: ClusteringType;
        relatedSuggestionsIds?: string[];
        parentSuggestionId?: string;
        problemDescription?: string;
        actionStatement?: string;
    };
    priorityStatus: PriorityStatus;
    deliveryStatus: DeliveryStatus;
    /** The review execution that produced it; absent before #2412. */
    executionId?: string;
    implementationStatus?: ImplementationStatus;
    /** The last implementation check that looked at this suggestion. */
    implementationCheck?: ImplementationCheckRecord;
    comment?: {
        id: number;
        pullRequestReviewId: number;
    };
    type?: SuggestionType;
    createdAt: string;
    updatedAt: string;
    prNumber?: number;
    prTitle?: string;
    prUrl?: string;
    repositoryId?: string;
    repositoryFullName?: string;
    /** The custom agent that made this finding (#2172), as stored with it. */
    customAgent?: {
        id: string;
        name: string;
        color?: string;
    };
    /** PR-level suggestion that delivered it, for a `single-comment` agent (#2964). */
    singleCommentId?: string;
}

export interface ISuggestionToEmbed {
    id?: string;
    improvedCode?: string;
    suggestionContent?: string;
    suggestionEmbed?: number[];
    oneSentenceSummary?: string;
    severity?: string;
    label?: string;
    implementationStatus?: ImplementationStatus;
    feedbackType?: FeedbackType | string;
    organizationId: string;
    relevantFile?: string;
    language?: string;
    existingCode?: string;
    relevantLinesStart?: number;
    relevantLinesEnd?: number;
    rankScore?: number;
    priorityStatus?: PriorityStatus;
    deliveryStatus?: DeliveryStatus;
    comment?: {
        id: number;
        pullRequestReviewId: number;
    };
    pullRequest: {
        number: number;
        repository: {
            id: string;
            fullName: string;
        };
    };
}

export interface IFile {
    id: string;
    sha?: string;
    path: string;
    filename: string;
    previousName: string;
    status: string;
    createdAt: string;
    updatedAt: string;
    suggestions: ISuggestion[];
    added?: number;
    deleted?: number;
    changes?: number;
    reviewMode?: ReviewModeResponse;
    codeReviewModelUsed?: {
        generateSuggestions: string;
        safeguard: string;
    };
    // Unified diff persisted for review context. Written at save-time and
    // consume a shared aggregate budget so the PR document stays under
    // MongoDB's 16 MB BSON ceiling; `patchTruncated` marks a diff that was
    // capped (the patch carries a trailing marker) rather than persisted whole
    // (#1841).
    patch?: string;
    patchTruncated?: boolean;
}

export interface IPullRequestUser {
    id: string;
    name?: string;
    email?: string;
    username: string;
}

export interface ISuggestionByPR {
    id: string;
    /** The changed file a finding named without a line (#2420): it is posted
     *  at PR level, and this keeps where it pointed. Absent when it named none. */
    relevantFile?: string;
    /** The finding's claim before formatting; what the repeat check of the
     *  next round compares (#2420). */
    repeatClaim?: string;
    /** Every folded file's claim, when the finding spans several files. */
    repeatClaims?: Array<{ file: string; claim: string }>;
    suggestionContent: string;
    fullExplanation?: string;
    oneSentenceSummary: string;
    label: LabelType;
    severity?: SeverityLevel;
    brokenKodyRulesIds?: string[];
    priorityStatus?: PriorityStatus;
    deliveryStatus: DeliveryStatus;
    /** The review execution that produced it; absent before #2412. */
    executionId?: string;
    /** The custom agent whose findings this comment gathers (#2172); drives its tag. */
    customAgent?: {
        id: string;
        name: string;
        color?: string;
    };
    comment?: {
        id: number;
        pullRequestReviewId: number;
    };
    files?: {
        violatedFileSha?: string[];
        relatedFileSha?: string[];
    };
    createdAt?: string;
    updatedAt?: string;
}

export interface IDeliveredSuggestion {
    prLevel?: boolean;
    id: string;
    deliveryStatus: DeliveryStatus;
    comment: {
        id: number | string;
        pullRequestReviewId: number | null;
    };
    /** Raw as stored: older documents may hold a legacy spelling. */
    implementationStatus?: unknown;
}

export interface IPullRequestWithDeliveredSuggestions {
    _id: string;
    approvalReasonDeliveryFailure?: IApprovalReasonDeliveryFailure | null;
    number: number;
    organizationId: string;
    status: string;
    provider: string;
    url?: string;
    repository: {
        id: string;
        name: string;
    };
    suggestions: IDeliveredSuggestion[];
}

/**
 * Minimal PR data for token usage by developer queries.
 * Only contains fields needed to map PR numbers to developers.
 */
export interface IPullRequestUserMapping {
    number: number;
    user: IPullRequestUser;
    organizationId: string;
}

export type UpdateSuggestionOptions = {
    /** Writes the suggestion only while its stored status is none of these. */
    implementationStatusNotIn?: ImplementationStatus[];
    /**
     * Writes the suggestion only while it stores this many
     * `implementationCheck.implementedLocations` (0 also matches none stored),
     * the state the write was decided from.
     */
    implementedLocationsSize?: number;
    /** Writes the suggestion only while its `implementationCheck` is null or not stored. */
    implementationCheckIsNull?: boolean;
    /** false: return only whether a suggestion was written, not the PR document. */
    returnDocument?: boolean;
    /** Values added, each once, to array fields of the suggestion (dotted paths), in the same write. */
    addToSet?: Record<string, string[]>;
    /** Fields of the suggestion (dotted paths) removed in the same write. */
    unset?: string[];
    /** The only paths of the PR document returned (e.g. `files.suggestions.id`); wins over `returnDocument: false`. */
    projection?: string[];
    /**
     * The PR the suggestion belongs to, when the caller has it. The write then
     * finds the document by `_id` instead of searching the organization's PRs
     * for one that holds the suggestion id.
     */
    pullRequestId?: string;
};

/** One suggestion's part of a write that changes several suggestions of one PR at once. */
export type SuggestionWrite = {
    id: string;
    /** Fields of the suggestion (dotted paths) set. */
    set?: Record<string, unknown>;
    /** Fields of the suggestion (dotted paths) removed. */
    unset?: string[];
    /** Values added, each once, to array fields of the suggestion (dotted paths). */
    addToSet?: Record<string, string[]>;
    /**
     * Writes `set`, `unset` and `addToSet` only while the suggestion still
     * stores this many `implementationCheck.implementedLocations` (0 also
     * matches none stored). Locations only grow, so a write decided from
     * fewer than are stored now is dropped. Does not apply to `raise`.
     */
    locationsSize?: number;
    /**
     * Sets `implementationStatus` and `updatedAt` only while the stored status
     * is none of `notIn`; the rest of the write applies either way.
     */
    raise?: {
        status: ImplementationStatus;
        notIn: ImplementationStatus[];
        updatedAt: string;
    };
};
