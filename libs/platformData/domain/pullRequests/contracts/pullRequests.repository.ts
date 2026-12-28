import type {
    SuggestionWrite,
    UpdateSuggestionOptions,
    KodyChangeRequestFinding,
    KodyChangeRequestRecord,
} from '@libs/platformData/domain/pullRequests/interfaces/pullRequests.interface';
import { PullRequestState } from '@libs/core/domain/enums/pullRequestState.enum';
import { Repository } from '@libs/core/infrastructure/config/types/general/codeReview.type';
import { OrganizationAndTeamData } from '@libs/core/infrastructure/config/types/general/organizationAndTeamData';

import { PullRequestsEntity } from '../entities/pullRequests.entity';
import { DeliveryStatus } from '../enums/deliveryStatus.enum';
import {
    IApprovalReasonDeliveryFailure,
    ApprovalReasonDeliveryGuard,
    IPullRequests,
    IFile,
    ISuggestion,
    ISuggestionByPR,
    IPullRequestWithDeliveredSuggestions,
    IPullRequestWithKodyChangeRequest,
    IPullRequestUserMapping,
    SuggestionCountsBySeverity,
} from '../interfaces/pullRequests.interface';

import type {
    CustomAgentFindingsScope,
    CustomAgentSuggestionRow,
    UnfollowedCitationRow,
} from '@libs/platformData/domain/pullRequests/interfaces/custom-agent-findings.interface';
/** An open PR the state reconciliation asks the provider about. */
export interface OpenPullRequestToReconcile {
    number: number;
    repositoryId: string;
    /** `updatedAt` when read: the close is stored only if it is unchanged. */
    observedUpdatedAt?: Date;
}

export const PULL_REQUESTS_REPOSITORY_TOKEN = Symbol.for(
    'PullRequestsRepository',
);

/** The fields that say whether a PR is open, merged and since when. */
export interface StoredPullRequestLifecycle {
    status?: string;
    merged?: boolean;
    closedAt?: string;
}

export interface IPeriodFilter {
    startDate: Date;
    endDate: Date;
    dateType: 'created' | 'updated';
}

/**
 * Domain-level operation accepted by `bulkApplyFileChanges`.
 *
 * The repository translates each variant into a Mongo `bulkWrite`
 * op. Variants are intentionally narrow:
 *  - `addFile` pushes a new file onto `files`.
 *  - `updateFile` updates the matched file's primitive fields
 *    in-place via positional `$` operator (no suggestion mutation).
 *  - `addSuggestions` pushes one or more suggestions onto an
 *    existing file's `suggestions` array.
 *
 * The caller is responsible for pre-computing ids (see
 * `newSubDocumentId`) so that downstream reads can reference them.
 */
export type FileBulkOp =
    | { kind: 'addFile'; file: IFile }
    | {
          kind: 'updateFile';
          fileId: string;
          data: Partial<Omit<IFile, 'id' | 'suggestions'>>;
      }
    | { kind: 'addSuggestions'; fileId: string; suggestions: ISuggestion[] };

export interface BulkApplyError {
    opIndex: number;
    code?: number;
    message: string;
}

export interface BulkApplyResult {
    attempted: number;
    modified: number;
    errors: BulkApplyError[];
}

export interface IPullRequestsRepository {
    /**
     * The review comment id of a suggestion Kody posted, read in one PR of one
     * repository of one organization; null when it was never posted as a comment.
     */
    findSuggestionCommentId(scope: {
        organizationId: string;
        repositoryId: string;
        prNumber: number;
        suggestionId: string;
    }): Promise<number | null>;
    /**
     * Each custom agent's stored findings (file and PR level) in one
     * repository, one row per agent, pull request and statuses. Analytics
     * read: off the primary, bounded.
     */
    findCustomAgentSuggestionRows(
        scope: CustomAgentFindingsScope,
    ): Promise<CustomAgentSuggestionRow[]>;
    /** Dropped custom-agent findings that cited a file the agent does not follow. */
    findUnfollowedCustomAgentCitations(
        scope: CustomAgentFindingsScope,
    ): Promise<UnfollowedCitationRow[]>;

    setApprovalReasonDeliveryFailure(
        organizationId: string,
        repositoryId: string,
        prNumber: number,
        failure: IApprovalReasonDeliveryFailure | null,
        guard?: ApprovalReasonDeliveryGuard,
    ): Promise<boolean>;

    create(
        suggestion: Omit<IPullRequests, 'uuid'>,
    ): Promise<PullRequestsEntity>;

    findById(uuid: string): Promise<PullRequestsEntity | null>;
    findOne(
        filter?: Partial<IPullRequests>,
        projection?: Record<string, 0 | 1>,
    ): Promise<PullRequestsEntity | null>;
    find(filter?: Partial<IPullRequests>): Promise<PullRequestsEntity[]>;
    findPRNumbersByTitleAndOrganization(
        title: string,
        organizationId: string,
        repositoryIds?: string[],
    ): Promise<Array<{ number: number; repositoryId: string }>>;
    findByNumberAndRepositoryName(
        prNumber: number,
        repositoryName: string,
        organizationAndTeamData: OrganizationAndTeamData,
        projection?: Record<string, 0 | 1>,
    ): Promise<PullRequestsEntity | null>;
    findByNumberAndRepositoryId(
        prNumber: number,
        repositoryId: string,
        organizationAndTeamData: OrganizationAndTeamData,
        projection?: Record<string, 0 | 1>,
    ): Promise<PullRequestsEntity | null>;
    findByNumberAndRepositoryIdOptimized(
        prNumber: number,
        repositoryId: string,
        organizationAndTeamData: OrganizationAndTeamData,
    ): Promise<PullRequestsEntity | null>;
    findManyByNumbersAndRepositoryIds(
        criteria: Array<{
            number: number;
            repositoryId: string;
        }>,
        organizationId: string,
    ): Promise<PullRequestsEntity[]>;

    /**
     * PERF: Batch fetch PRs by organization and PR numbers only.
     * Used for token usage by developer queries where repositoryId is not available.
     * Returns only fields needed for developer mapping (number, user, organizationId).
     */
    findManyByNumbers(
        prNumbers: number[],
        organizationId: string,
    ): Promise<IPullRequestUserMapping[]>;

    /**
     * PR numbers of one repository (optionally created up to `until`). Used
     * by the Token Usage repository filter, which scopes usage spans by
     * `attributes.prNumber` — spans don't carry a repository id.
     */
    findNumbersByRepositoryId(
        organizationId: string,
        repositoryId: string,
        until?: Date,
    ): Promise<number[]>;

    /**
     * PERF: Aggregation query that returns only suggestion counts.
     * Reduces data transfer from ~180k objects to just counts per PR.
     *
     * @returns Map keyed by `${repositoryId}_${prNumber}` with counts
     */
    findSuggestionCountsByNumbersAndRepositoryIds(
        criteria: Array<{
            number: number;
            repositoryId: string;
        }>,
        organizationId: string,
    ): Promise<Map<string, SuggestionCountsBySeverity>>;
    findOpenPullRequestKeysOpenedSince(
        since: string,
        organizationId: string,
        repositoryIds?: string[],
    ): Promise<Array<{ number: number; repositoryId: string }>>;
    findPullRequestAuthorsOpenedSince(
        since: string,
        organizationId: string,
        repositoryIds: string[],
    ): Promise<Array<{ id: string; name: string; username: string }>>;
    // Accounts in the organization's most recent pull requests, with the emails
    // the provider confirmed are theirs, in lower case.
    findRecentGitAccounts(
        organizationId: string,
    ): Promise<Array<{ id: string; name: string; emails: string[] }>>;
    hasStoredPullRequests(
        organizationId: string,
        repositoryIds: string[],
    ): Promise<boolean>;
    findPullRequestAuthorLabelsByIds(
        organizationId: string,
        userIds: string[],
    ): Promise<Array<{ id: string; name: string; username: string }>>;
    // Keys of open PRs, optionally only those with an unresolved delivered
    // suggestion. `truncated` = more than `limit` exist; the keys are partial.
    findOpenPullRequestKeys(
        organizationId: string,
        repositoryIds: string[] | undefined,
        opts: { unresolvedOnly?: boolean; limit: number },
    ): Promise<{
        keys: Array<{ number: number; repositoryId: string }>;
        truncated: boolean;
    }>;
    // Distinct PR authors (by display name) for the Author search autocomplete.
    findDistinctAuthorsByRepositoryIds(
        organizationId: string,
        repositoryIds: string[] | undefined,
        search?: string,
        limit?: number,
    ): Promise<
        Array<{
            id: string;
            name: string;
            username: string;
            count: number;
        }>
    >;
    countDeliveredPullRequests(
        organizationId: string,
        repositoryIds: string[] | undefined,
        opts: {
            severities?: string[];
            authorEmail?: string;
            unresolvedOnly?: boolean;
            openOnly?: boolean;
        },
    ): Promise<number>;
    /**
     * Pull requests an author opened in the organization, counting no further
     * than `limit`: callers that only tell 0, 1 and "more" apart stop there.
     */
    countByAuthor(
        organizationId: string,
        authorId: string,
        limit: number,
    ): Promise<number>;
    findFileWithSuggestions(
        prnumber: number,
        repositoryName: string,
        filePath: string,
        organizationAndTeamData: OrganizationAndTeamData,
    ): Promise<IFile | null>;
    findSuggestionsByPRAndFilename(
        prNumber: number,
        repoFullName: string,
        filename: string,
        organizationAndTeamData: OrganizationAndTeamData,
    ): Promise<ISuggestion[]>;
    findSuggestionsByPR(
        organizationId: string,
        prNumber: number,
        deliveryStatus: DeliveryStatus,
    ): Promise<ISuggestion[]>;
    /**
     * Like `findSuggestionsByPRAndFilename`, but for several files in one
     * query and scoped by `deliveryStatus` — the multi-file read `PrDecisionStore`
     * needs (issue #1313). Filters by `repository.fullName` (unlike
     * `findSuggestionsByPR`, which matches on `number` alone and can cross
     * repository boundaries when two repos in the same org happen to share a
     * PR number).
     */
    findSuggestionsByPRAndFilenames(
        prNumber: number,
        repoFullName: string,
        filenames: readonly string[],
        organizationId: string,
        deliveryStatus: DeliveryStatus,
    ): Promise<ISuggestion[]>;
    /**
     * The most recent `limit` file-level suggestions with this
     * `deliveryStatus` on the PR, across ALL its files. Repository-scoped like
     * `findSuggestionsByPRAndFilenames`, but not narrowed to the files of the
     * current diff: a finding can repeat an earlier one that was anchored on
     * another file (code moved between rounds).
     */
    findSuggestionsOnPR(
        prNumber: number,
        repoFullName: string,
        organizationId: string,
        deliveryStatus: DeliveryStatus,
        limit: number,
    ): Promise<ISuggestion[]>;
    /**
     * PR-LEVEL suggestions (stored separately in `prLevelSuggestions`, not
     * nested under `files[]` — today exclusively kody-rules PULL_REQUEST-scope
     * findings, which judge the diff as a whole and carry no `relevantFile`).
     * Needed alongside `findSuggestionsByPRAndFilenames` for a complete
     * `PrDecisionStore` read (issue #1313 Fase 1b) — a file-scoped query alone
     * always misses these.
     */
    findPrLevelSuggestionsByPR(
        prNumber: number,
        repoFullName: string,
        organizationId: string,
        deliveryStatus: DeliveryStatus,
        /** Most recent N kept (default 5). */
        limit?: number,
    ): Promise<ISuggestionByPR[]>;
    findSuggestionsByRuleId(
        ruleId: string,
        organizationId: string,
    ): Promise<ISuggestion[]>;
    /**
     * Records that Kody requested changes, over these review comments. A
     * second request on the same PR adds to the first.
     */
    recordKodyChangeRequest(
        organizationId: string,
        repositoryId: string,
        prNumber: number,
        request: KodyChangeRequestRecord,
    ): Promise<boolean>;
    /**
     * Adds a summary comment to the request made at `requestedAt`; a record
     * cleared or replaced since then is left alone.
     */
    addKodyChangeRequestSummary(
        organizationId: string,
        repositoryId: string,
        prNumber: number,
        requestedAt: string,
        summaryCommentId: string,
    ): Promise<boolean>;
    /**
     * Forgets the request read at `requestedAt`. One made since then stays:
     * it is a different request, over findings the reader did not see.
     */
    clearKodyChangeRequest(
        organizationId: string,
        repositoryId: string,
        prNumber: number,
        requestedAt: string,
    ): Promise<boolean>;
    /**
     * Open PRs of these repositories whose state was not checked against the
     * provider since `checkedBefore`, never checked first.
     */
    findOpenPullRequestsToReconcile(
        organizationId: string,
        repositoryIds: string[],
        checkedBefore: Date,
        limit: number,
    ): Promise<OpenPullRequestToReconcile[]>;
    /**
     * Stores the close the provider reported for a PR still stored open and
     * unchanged since it was read (`observedUpdatedAt`): a reopen or any other
     * write stored after the provider was asked keeps the PR as it is.
     */
    closeReconciledPullRequest(
        organizationId: string,
        repositoryId: string,
        prNumber: number,
        state: {
            merged: boolean;
            closedAt: string;
            checkedAt: Date;
            observedUpdatedAt?: Date;
        },
    ): Promise<boolean>;
    /** Records that these PRs were checked, without touching `updatedAt`. */
    markPullRequestStateChecked(
        organizationId: string,
        repositoryId: string,
        prNumbers: number[],
        checkedAt: Date,
    ): Promise<void>;
    /** Whether the PR is open and still carries the request read at `requestedAt`. */
    hasOpenKodyChangeRequest(
        organizationId: string,
        repositoryId: string,
        prNumber: number,
        requestedAt: string,
    ): Promise<boolean>;
    /** The open PRs of an organization that carry Kody's change request. */
    findOpenPullRequestsWithKodyChangeRequest(
        organizationId: string,
    ): Promise<IPullRequestWithKodyChangeRequest[]>;
    /** The stored state of the suggestions behind a change request. */
    findKodyChangeRequestFindings(
        organizationId: string,
        repositoryId: string,
        prNumber: number,
        suggestionIds: string[],
    ): Promise<KodyChangeRequestFinding[]>;
    findPullRequestsWithDeliveredSuggestions(
        organizationId: string,
        prNumbers: number[],
        status: string | string[],
        /**
         * The (repository, number) pairs, when the caller knows them: read in
         * their place, one repository at a time.
         */
        pullRequestRefs?: Array<{ repositoryId: string; number: number }>,
        includeAgentComments?: boolean,
        signal?: AbortSignal,
    ): Promise<IPullRequestWithDeliveredSuggestions[]>;
    findPullRequestsWithoutDeliveredSuggestionsForApproval(
        organizationId: string,
        prRefs: Array<{ repositoryId: string; pullRequestNumber: number }>,
        status: string,
    ): Promise<IPullRequestWithDeliveredSuggestions[]>;
    findByOrganizationAndRepositoryWithStatusAndSyncedFlag(
        organizationId: string,
        repository: Pick<Repository, 'id' | 'fullName'>,
        status?: PullRequestState,
        syncedEmbeddedSuggestions?: boolean,
    ): Promise<IPullRequests[]>;
    findByOrganizationAndRepositoryWithStatusAndSyncedWithIssuesFlag(
        organizationId: string,
        repository: Pick<Repository, 'id' | 'fullName'>,
        status?: PullRequestState,
        syncedEmbeddedSuggestions?: boolean,
    ): Promise<IPullRequests[]>;

    addFileToPullRequest(
        pullRequestNumber: number,
        repositoryName: string,
        newFile: Omit<IFile, 'id'>,
        organizationAndTeamData: OrganizationAndTeamData,
    ): Promise<PullRequestsEntity | null>;

    /**
     * Issue #1107: collapse the N+1 file/suggestion loop into a
     * single set of chunked `bulkWrite` calls. See impl for details.
     *
     * `organizationId` is part of the filter on every chunked op so
     * a stale or malformed `prUuid` from one tenant can never write
     * to another tenant's document.
     */
    bulkApplyFileChanges(
        prUuid: string,
        organizationId: string,
        ops: FileBulkOp[],
    ): Promise<BulkApplyResult>;

    /**
     * Server-side aggregation over `files.added/deleted/changes`.
     * Used to recompute PR totals from ground truth without reading
     * the full sub-document array. Tenant-scoped — see
     * `bulkApplyFileChanges` for the rationale.
     */
    computeFileTotals(
        prUuid: string,
        organizationId: string,
    ): Promise<{
        totalAdded: number;
        totalDeleted: number;
        totalChanges: number;
    }>;
    /**
     * Sets the PR totals to the sum of its stored files, in one server-side
     * update that writes only when they differ. True when it wrote.
     */
    refreshFileTotalsIfStale(
        prUuid: string,
        organizationId: string,
    ): Promise<boolean>;

    /**
     * Server-side sum of the UTF-8 bytes embedded in `files[].patch` for one
     * PR (`$strLenBytes`). Lets the caller enforce the aggregate embedded-diff
     * budget against ground truth after a write instead of trusting a
     * potentially stale in-memory read of `existingPR.files` (#1841).
     */
    computeEmbeddedPatchBytes(
        prUuid: string,
        organizationId: string,
    ): Promise<number>;

    /** Generates a stable ObjectId-shaped id for file sub-documents. */
    newSubDocumentId(): string;

    /** Generates a UUID-shaped id accepted by the fine-tuning suggestion ingest. */
    newSuggestionId(): string;

    addSuggestionToFile(
        fileId: string,
        newSuggestion: Omit<ISuggestion, 'id'>,
        pullRequestNumber: number,
        repositoryName: string,
        organizationAndTeamData: OrganizationAndTeamData,
    ): Promise<PullRequestsEntity | null>;
    findRecentByRepositoryId(
        organizationId: string,
        repositoryId: string,
        limit?: number,
    ): Promise<PullRequestsEntity[]>;

    update(
        pullRequest: PullRequestsEntity,
        updateData: Partial<IPullRequests>,
    ): Promise<PullRequestsEntity | null>;
    /**
     * `update`, only while the PR's lifecycle is still `expected`: `null`
     * when another event changed it since it was read.
     */
    updateIfLifecycleUnchanged(
        pullRequest: PullRequestsEntity,
        expected: StoredPullRequestLifecycle,
        updateData: Partial<IPullRequests>,
    ): Promise<PullRequestsEntity | null>;
    /** The PR's lifecycle as stored now; `null` when the PR is gone. */
    findLifecycle(
        pullRequest: PullRequestsEntity,
    ): Promise<StoredPullRequestLifecycle | null>;
    appendPrLevelSuggestions(
        pullRequest: PullRequestsEntity,
        suggestions: ISuggestionByPR[],
    ): Promise<PullRequestsEntity | null>;
    updateFile(
        fileId: string,
        updateData: Partial<IFile>,
        organizationAndTeamData: OrganizationAndTeamData,
    ): Promise<PullRequestsEntity | null>;
    updateSuggestion(
        suggestionId: string,
        updateData: Partial<ISuggestion>,
        organizationAndTeamData: OrganizationAndTeamData,
        options?: UpdateSuggestionOptions,
    ): Promise<PullRequestsEntity | null>;
    updateSuggestionsOfPullRequest(
        writes: SuggestionWrite[],
        organizationAndTeamData: OrganizationAndTeamData,
        options: { pullRequestId?: string; projection?: string[] },
    ): Promise<PullRequestsEntity | null>;
    updateSyncedSuggestionsFlag(
        pullRequestNumbers: number[],
        repositoryId: string,
        organizationId: string,
        synced: boolean,
    ): Promise<void>;
    updateSyncedWithIssuesFlag(
        prNumber: number,
        repositoryId: string,
        organizationId: string,
        synced: boolean,
    ): Promise<void>;
}
