import type {
    SuggestionWrite,
    UpdateSuggestionOptions,
    KodyChangeRequestFinding,
    KodyChangeRequestRecord,
} from '@libs/platformData/domain/pullRequests/interfaces/pullRequests.interface';
import {
    BulkApplyResult,
    FileBulkOp,
    IPullRequestsRepository,
    OpenPullRequestToReconcile,
    PULL_REQUESTS_REPOSITORY_TOKEN,
    StoredPullRequestLifecycle,
} from '@libs/platformData/domain/pullRequests/contracts/pullRequests.repository';
import {
    IPullRequestsService,
    SaveDataStructureOptions,
} from '@libs/platformData/domain/pullRequests/contracts/pullRequests.service.contracts';
import { PullRequestsEntity } from '@libs/platformData/domain/pullRequests/entities/pullRequests.entity';
import {
    IApprovalReasonDeliveryFailure,
    ApprovalReasonDeliveryGuard,
    ICommit,
    IFile,
    IPullRequests,
    IPullRequestUser,
    IPullRequestUserMapping,
    IPullRequestWithDeliveredSuggestions,
    IPullRequestWithKodyChangeRequest,
    ISuggestion,
    ISuggestionByPR,
    SuggestionCountsBySeverity,
} from '@libs/platformData/domain/pullRequests/interfaces/pullRequests.interface';
import {
    budgetPatchForPersist,
    utf8ByteLength,
    MAX_TOTAL_EMBEDDED_PATCH_BYTES,
} from '@libs/platformData/domain/pullRequests/utils/diff-budget';
import { BSON } from 'mongodb';
import { PlatformType, PullRequestState } from '@libs/core/domain/enums';
import { Repository } from '@libs/core/infrastructure/config/types/general/codeReview.type';
import { OrganizationAndTeamData } from '@libs/core/infrastructure/config/types/general/organizationAndTeamData';
import { CodeManagementService } from '@libs/platform/infrastructure/adapters/services/codeManagement.service';
import { answersForRepository } from '@libs/platformData/domain/pullRequests/provider-repository-match';
import { Inject, Injectable } from '@nestjs/common';

import { v4 as uuidv4 } from 'uuid';
import { DeliveryStatus } from '@libs/platformData/domain/pullRequests/enums/deliveryStatus.enum';
import { createLogger } from '@libs/core/log/logger';

import type { CustomAgentFindingsScope } from '@libs/platformData/domain/pullRequests/interfaces/custom-agent-findings.interface';
/** A date as stored: ISO strings as they come, epoch milliseconds converted. */
function asIsoDate(value: unknown): string {
    if (typeof value === 'number' && Number.isFinite(value)) {
        return new Date(value).toISOString();
    }
    return typeof value === 'string' ? value : '';
}

/** The later of two dates; either one when the other is missing or invalid. */
function laterDate(a?: string, b?: string): string {
    const ta = a ? Date.parse(a) : NaN;
    const tb = b ? Date.parse(b) : NaN;
    if (Number.isNaN(ta)) return Number.isNaN(tb) ? '' : (b as string);
    if (Number.isNaN(tb)) return a as string;
    return tb > ta ? (b as string) : (a as string);
}

@Injectable()
export class PullRequestsService implements IPullRequestsService {
    private readonly logger = createLogger(PullRequestsService.name);
    private static readonly SAVE_TIMEOUT_MS = 180_000; // 3 min
    /**
     * Hard cap on the number of changed files we'll persist for a
     * single PR. Above this we skip the whole save path and emit a
     * single warn — see issue #1107.
     *
     * Rationale: per-file the new bulk path is O(1) Mongo round-trips
     * for thousands of files, but two ceilings still bite very large
     * PRs:
     *   1. The PR document is capped at 16MB BSON. With 5000+ files
     *      (each carrying suggestions, metadata, dates) we get
     *      uncomfortably close.
     *   2. Webhook traffic on a single PR (push, sync, comment) can
     *      retrigger the save dozens of times. A 50-file save needs
     *      to be cheap; a 10k-file save is something we'd rather
     *      surface to the user than monopolise a worker for.
     *
     * Constant on purpose. The issue's proposal #4 (env-tunable) was
     * rejected — we don't want an operator-tunable knob that quietly
     * lets the failure return.
     */
    private static readonly MAX_FILES_PER_SAVE = 5000;

    /**
     * What the save reads of the stored PR: everything but the suggestions,
     * the PR-level suggestions and the commits. It adds suggestions with
     * `$push` and writes commits wholesale, so it never reads them back, and
     * they are most of what a document weighs besides the patches (which the
     * diff budget does need).
     */
    private static readonly SAVE_LOOKUP_PROJECTION = {
        'files.suggestions': 0,
        'prLevelSuggestions': 0,
        'commits': 0,
    } as const;

    /** An event that changes no file reads none of them either. */
    private static readonly LIFECYCLE_LOOKUP_PROJECTION = {
        files: 0,
        prLevelSuggestions: 0,
        commits: 0,
    } as const;

    private static readonly BINARY_PATCH_EXT =
        /\.(png|jpe?g|gif|svg|webp|ico|bmp|tiff?|pdf|zip|tar|gz|tgz|bz2|7z|rar|woff2?|ttf|otf|eot|mp4|mov|webm|mp3|wav|flac|ogg|psd|ai|sketch|fig|class|jar|exe|dll|so|dylib|wasm)$/i;

    private static sanitizePatchForPersist(
        filename: string | undefined,
        patch: string | undefined,
    ): string {
        if (!patch) {
            return '';
        }
        if (filename && PullRequestsService.BINARY_PATCH_EXT.test(filename)) {
            return '';
        }
        return patch;
    }

    constructor(
        @Inject(PULL_REQUESTS_REPOSITORY_TOKEN)
        private readonly pullRequestsRepository: IPullRequestsRepository,

        private readonly codeManagement: CodeManagementService,
    ) {}

    private withTimeout<T>(
        promise: Promise<T>,
        timeoutMs: number,
        label: string,
    ): Promise<T> {
        let timeoutId: NodeJS.Timeout | undefined;
        const timeout = new Promise<never>((_, reject) => {
            timeoutId = setTimeout(
                () =>
                    reject(
                        new Error(`Timeout after ${timeoutMs}ms in ${label}`),
                    ),
                timeoutMs,
            );
        });
        return Promise.race([promise, timeout]).finally(() => {
            if (timeoutId) clearTimeout(timeoutId);
        });
    }

    findSuggestionCommentId(
        scope: Parameters<IPullRequestsService['findSuggestionCommentId']>[0],
    ) {
        return this.pullRequestsRepository.findSuggestionCommentId(scope);
    }

    findCustomAgentSuggestionRows(scope: CustomAgentFindingsScope) {
        return this.pullRequestsRepository.findCustomAgentSuggestionRows(scope);
    }

    findUnfollowedCustomAgentCitations(scope: CustomAgentFindingsScope) {
        return this.pullRequestsRepository.findUnfollowedCustomAgentCitations(
            scope,
        );
    }

    setApprovalReasonDeliveryFailure(
        organizationId: string,
        repositoryId: string,
        prNumber: number,
        failure: IApprovalReasonDeliveryFailure | null,
        guard?: ApprovalReasonDeliveryGuard,
    ): Promise<boolean> {
        return this.pullRequestsRepository.setApprovalReasonDeliveryFailure(
            organizationId,
            repositoryId,
            prNumber,
            failure,
            guard,
        );
    }

    recordKodyChangeRequest(
        organizationId: string,
        repositoryId: string,
        prNumber: number,
        request: KodyChangeRequestRecord,
    ): Promise<boolean> {
        return this.pullRequestsRepository.recordKodyChangeRequest(
            organizationId,
            repositoryId,
            prNumber,
            request,
        );
    }

    addKodyChangeRequestSummary(
        organizationId: string,
        repositoryId: string,
        prNumber: number,
        requestedAt: string,
        summaryCommentId: string,
    ): Promise<boolean> {
        return this.pullRequestsRepository.addKodyChangeRequestSummary(
            organizationId,
            repositoryId,
            prNumber,
            requestedAt,
            summaryCommentId,
        );
    }

    clearKodyChangeRequest(
        organizationId: string,
        repositoryId: string,
        prNumber: number,
        requestedAt: string,
    ): Promise<boolean> {
        return this.pullRequestsRepository.clearKodyChangeRequest(
            organizationId,
            repositoryId,
            prNumber,
            requestedAt,
        );
    }

    findOpenPullRequestsToReconcile(
        organizationId: string,
        repositoryIds: string[],
        checkedBefore: Date,
        limit: number,
    ): Promise<OpenPullRequestToReconcile[]> {
        return this.pullRequestsRepository.findOpenPullRequestsToReconcile(
            organizationId,
            repositoryIds,
            checkedBefore,
            limit,
        );
    }

    closeReconciledPullRequest(
        organizationId: string,
        repositoryId: string,
        prNumber: number,
        state: { merged: boolean; closedAt: string; checkedAt: Date },
    ): Promise<boolean> {
        return this.pullRequestsRepository.closeReconciledPullRequest(
            organizationId,
            repositoryId,
            prNumber,
            state,
        );
    }

    markPullRequestStateChecked(
        organizationId: string,
        repositoryId: string,
        prNumbers: number[],
        checkedAt: Date,
    ): Promise<void> {
        return this.pullRequestsRepository.markPullRequestStateChecked(
            organizationId,
            repositoryId,
            prNumbers,
            checkedAt,
        );
    }

    hasOpenKodyChangeRequest(
        organizationId: string,
        repositoryId: string,
        prNumber: number,
        requestedAt: string,
    ): Promise<boolean> {
        return this.pullRequestsRepository.hasOpenKodyChangeRequest(
            organizationId,
            repositoryId,
            prNumber,
            requestedAt,
        );
    }

    findKodyChangeRequestFindings(
        organizationId: string,
        repositoryId: string,
        prNumber: number,
        suggestionIds: string[],
    ): Promise<KodyChangeRequestFinding[]> {
        return this.pullRequestsRepository.findKodyChangeRequestFindings(
            organizationId,
            repositoryId,
            prNumber,
            suggestionIds,
        );
    }

    findOpenPullRequestsWithKodyChangeRequest(
        organizationId: string,
        pullRequest?: { repositoryId: string; number: number },
    ): Promise<IPullRequestWithKodyChangeRequest[]> {
        return this.pullRequestsRepository.findOpenPullRequestsWithKodyChangeRequest(
            organizationId,
            pullRequest,
        );
    }

    //#region Create
    async create(
        suggestion: Omit<IPullRequests, 'uuid'>,
    ): Promise<PullRequestsEntity> {
        return this.pullRequestsRepository.create(suggestion);
    }
    //#endregion

    //#region Get/Find
    async findById(uuid: string): Promise<PullRequestsEntity | null> {
        return this.pullRequestsRepository.findById(uuid);
    }

    async findOne(
        filter?: Partial<IPullRequests>,
        projection?: Record<string, 0 | 1>,
    ): Promise<PullRequestsEntity | null> {
        return this.pullRequestsRepository.findOne(filter, projection);
    }

    async find(filter?: Partial<IPullRequests>): Promise<PullRequestsEntity[]> {
        return this.pullRequestsRepository.find(filter);
    }

    async findPRNumbersByTitleAndOrganization(
        title: string,
        organizationId: string,
        repositoryIds?: string[],
    ): Promise<Array<{ number: number; repositoryId: string }>> {
        return this.pullRequestsRepository.findPRNumbersByTitleAndOrganization(
            title,
            organizationId,
            repositoryIds,
        );
    }

    findByNumberAndRepositoryName(
        prNumber: number,
        repositoryName: string,
        organizationAndTeamData: OrganizationAndTeamData,
    ): Promise<PullRequestsEntity | null> {
        return this.pullRequestsRepository.findByNumberAndRepositoryName(
            prNumber,
            repositoryName,
            organizationAndTeamData,
        );
    }

    findByNumberAndRepositoryId(
        prNumber: number,
        repositoryId: string,
        organizationAndTeamData: OrganizationAndTeamData,
        projection?: Record<string, 0 | 1>,
    ): Promise<PullRequestsEntity | null> {
        return this.pullRequestsRepository.findByNumberAndRepositoryId(
            prNumber,
            repositoryId,
            organizationAndTeamData,
            projection,
        );
    }

    findByNumberAndRepositoryIdOptimized(
        prNumber: number,
        repositoryId: string,
        organizationAndTeamData: OrganizationAndTeamData,
    ): Promise<PullRequestsEntity | null> {
        return this.pullRequestsRepository.findByNumberAndRepositoryIdOptimized(
            prNumber,
            repositoryId,
            organizationAndTeamData,
        );
    }

    findManyByNumbersAndRepositoryIds(
        criteria: Array<{
            number: number;
            repositoryId: string;
        }>,
        organizationId: string,
    ): Promise<PullRequestsEntity[]> {
        return this.pullRequestsRepository.findManyByNumbersAndRepositoryIds(
            criteria,
            organizationId,
        );
    }

    findManyByNumbers(
        prNumbers: number[],
        organizationId: string,
    ): Promise<IPullRequestUserMapping[]> {
        return this.pullRequestsRepository.findManyByNumbers(
            prNumbers,
            organizationId,
        );
    }

    findNumbersByRepositoryId(
        organizationId: string,
        repositoryId: string,
        until?: Date,
    ): Promise<number[]> {
        return this.pullRequestsRepository.findNumbersByRepositoryId(
            organizationId,
            repositoryId,
            until,
        );
    }

    /**
     * PERF: Returns only suggestion counts using MongoDB aggregation.
     * Much faster than findManyByNumbersAndRepositoryIds when you only need counts.
     */
    findSuggestionCountsByNumbersAndRepositoryIds(
        criteria: Array<{
            number: number;
            repositoryId: string;
        }>,
        organizationId: string,
    ): Promise<Map<string, SuggestionCountsBySeverity>> {
        return this.pullRequestsRepository.findSuggestionCountsByNumbersAndRepositoryIds(
            criteria,
            organizationId,
        );
    }

    findOpenPullRequestKeysOpenedSince(
        since: string,
        organizationId: string,
        repositoryIds?: string[],
    ): Promise<Array<{ number: number; repositoryId: string }>> {
        return this.pullRequestsRepository.findOpenPullRequestKeysOpenedSince(
            since,
            organizationId,
            repositoryIds,
        );
    }

    findPullRequestAuthorsOpenedSince(
        since: string,
        organizationId: string,
        repositoryIds: string[],
    ): Promise<Array<{ id: string; name: string; username: string }>> {
        return this.pullRequestsRepository.findPullRequestAuthorsOpenedSince(
            since,
            organizationId,
            repositoryIds,
        );
    }

    findPullRequestAuthorLabelsByIds(
        organizationId: string,
        userIds: string[],
    ): Promise<Array<{ id: string; name: string; username: string }>> {
        return this.pullRequestsRepository.findPullRequestAuthorLabelsByIds(
            organizationId,
            userIds,
        );
    }

    hasStoredPullRequests(
        organizationId: string,
        repositoryIds: string[],
    ): Promise<boolean> {
        return this.pullRequestsRepository.hasStoredPullRequests(
            organizationId,
            repositoryIds,
        );
    }

    findOpenPullRequestKeys(
        organizationId: string,
        repositoryIds: string[] | undefined,
        opts: { unresolvedOnly?: boolean; limit: number },
    ): Promise<{
        keys: Array<{ number: number; repositoryId: string }>;
        truncated: boolean;
    }> {
        return this.pullRequestsRepository.findOpenPullRequestKeys(
            organizationId,
            repositoryIds,
            opts,
        );
    }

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
    > {
        return this.pullRequestsRepository.findDistinctAuthorsByRepositoryIds(
            organizationId,
            repositoryIds,
            search,
            limit,
        );
    }

    countDeliveredPullRequests(
        organizationId: string,
        repositoryIds: string[] | undefined,
        opts: {
            severities?: string[];
            authorEmail?: string;
            unresolvedOnly?: boolean;
            openOnly?: boolean;
        },
    ): Promise<number> {
        return this.pullRequestsRepository.countDeliveredPullRequests(
            organizationId,
            repositoryIds,
            opts,
        );
    }

    countByAuthor(
        organizationId: string,
        authorId: string,
        limit: number,
    ): Promise<number> {
        return this.pullRequestsRepository.countByAuthor(
            organizationId,
            authorId,
            limit,
        );
    }

    async findSuggestionsByPRAndFilename(
        prNumber: number,
        repoFullName: string,
        filename: string,
        organizationAndTeamData: OrganizationAndTeamData,
    ) {
        return this.pullRequestsRepository.findSuggestionsByPRAndFilename(
            prNumber,
            repoFullName,
            filename,
            organizationAndTeamData,
        );
    }

    async findSuggestionsByPRAndFilenames(
        prNumber: number,
        repoFullName: string,
        filenames: readonly string[],
        organizationId: string,
        deliveryStatus: DeliveryStatus,
    ): Promise<ISuggestion[]> {
        return this.pullRequestsRepository.findSuggestionsByPRAndFilenames(
            prNumber,
            repoFullName,
            filenames,
            organizationId,
            deliveryStatus,
        );
    }

    async findSuggestionsOnPR(
        prNumber: number,
        repoFullName: string,
        organizationId: string,
        deliveryStatus: DeliveryStatus,
        limit: number,
    ): Promise<ISuggestion[]> {
        return this.pullRequestsRepository.findSuggestionsOnPR(
            prNumber,
            repoFullName,
            organizationId,
            deliveryStatus,
            limit,
        );
    }

    async findPrLevelSuggestionsByPR(
        prNumber: number,
        repoFullName: string,
        organizationId: string,
        deliveryStatus: DeliveryStatus,
        limit?: number,
    ): Promise<ISuggestionByPR[]> {
        return this.pullRequestsRepository.findPrLevelSuggestionsByPR(
            prNumber,
            repoFullName,
            organizationId,
            deliveryStatus,
            limit,
        );
    }

    async findSuggestionsByPR(
        organizationId: string,
        prNumber: number,
        deliveryStatus: DeliveryStatus,
    ): Promise<ISuggestion[]> {
        return this.pullRequestsRepository.findSuggestionsByPR(
            organizationId,
            prNumber,
            deliveryStatus,
        );
    }

    async findSuggestionsByRuleId(
        ruleId: string,
        organizationId: string,
    ): Promise<ISuggestion[]> {
        return this.pullRequestsRepository.findSuggestionsByRuleId(
            ruleId,
            organizationId,
        );
    }

    async findPullRequestsWithDeliveredSuggestions(
        organizationId: string,
        prNumbers: number[],
        status: string | string[],
        pullRequestRefs?: Array<{ repositoryId: string; number: number }>,
        includeAgentComments = false,
        signal?: AbortSignal,
    ): Promise<IPullRequestWithDeliveredSuggestions[]> {
        return this.pullRequestsRepository.findPullRequestsWithDeliveredSuggestions(
            organizationId,
            prNumbers,
            status,
            pullRequestRefs,
            includeAgentComments,
            signal,
        );
    }

    async findPullRequestsWithoutDeliveredSuggestionsForApproval(
        organizationId: string,
        prRefs: Array<{ repositoryId: string; pullRequestNumber: number }>,
        status: string,
    ): Promise<IPullRequestWithDeliveredSuggestions[]> {
        return this.pullRequestsRepository.findPullRequestsWithoutDeliveredSuggestionsForApproval(
            organizationId,
            prRefs,
            status,
        );
    }

    findFileWithSuggestions(
        prnumber: number,
        repositoryName: string,
        filePath: string,
        organizationAndTeamData: OrganizationAndTeamData,
    ): Promise<IFile | null> {
        return this.pullRequestsRepository.findFileWithSuggestions(
            prnumber,
            repositoryName,
            filePath,
            organizationAndTeamData,
        );
    }

    async findByOrganizationAndRepositoryWithStatusAndSyncedFlag(
        organizationId: string,
        repository: Pick<Repository, 'id' | 'fullName'>,
        status?: PullRequestState,
        syncedEmbeddedSuggestions?: boolean,
    ): Promise<IPullRequests[]> {
        return this.pullRequestsRepository.findByOrganizationAndRepositoryWithStatusAndSyncedFlag(
            organizationId,
            repository,
            status,
            syncedEmbeddedSuggestions,
        );
    }

    async findByOrganizationAndRepositoryWithStatusAndSyncedWithIssuesFlag(
        organizationId: string,
        repository: Pick<Repository, 'id' | 'fullName'>,
        status?: PullRequestState,
        syncedEmbeddedSuggestions?: boolean,
    ): Promise<IPullRequests[]> {
        return this.pullRequestsRepository.findByOrganizationAndRepositoryWithStatusAndSyncedWithIssuesFlag(
            organizationId,
            repository,
            status,
            syncedEmbeddedSuggestions,
        );
    }

    //#endregion

    //#region Add
    async addFileToPullRequest(
        pullRequestNumber: number,
        repositoryName: string,
        newFile: Omit<IFile, 'id'>,
        organizationAndTeamData: OrganizationAndTeamData,
    ): Promise<PullRequestsEntity | null> {
        return this.pullRequestsRepository.addFileToPullRequest(
            pullRequestNumber,
            repositoryName,
            newFile,
            organizationAndTeamData,
        );
    }

    async addSuggestionToFile(
        fileId: string,
        newSuggestion: Omit<ISuggestion, 'id'>,
        pullRequestNumber: number,
        repositoryName: string,
        organizationAndTeamData: OrganizationAndTeamData,
    ): Promise<PullRequestsEntity | null> {
        return this.pullRequestsRepository.addSuggestionToFile(
            fileId,
            newSuggestion,
            pullRequestNumber,
            repositoryName,
            organizationAndTeamData,
        );
    }

    bulkApplyFileChanges(
        prUuid: string,
        organizationId: string,
        ops: FileBulkOp[],
    ): Promise<BulkApplyResult> {
        return this.pullRequestsRepository.bulkApplyFileChanges(
            prUuid,
            organizationId,
            ops,
        );
    }

    computeFileTotals(prUuid: string, organizationId: string) {
        return this.pullRequestsRepository.computeFileTotals(
            prUuid,
            organizationId,
        );
    }

    refreshFileTotalsIfStale(prUuid: string, organizationId: string) {
        return this.pullRequestsRepository.refreshFileTotalsIfStale(
            prUuid,
            organizationId,
        );
    }

    computeEmbeddedPatchBytes(prUuid: string, organizationId: string) {
        return this.pullRequestsRepository.computeEmbeddedPatchBytes(
            prUuid,
            organizationId,
        );
    }

    newSubDocumentId(): string {
        return this.pullRequestsRepository.newSubDocumentId();
    }

    newSuggestionId(): string {
        return this.pullRequestsRepository.newSuggestionId();
    }

    async findRecentByRepositoryId(
        organizationId: string,
        repositoryId: string,
        limit: number = 10,
    ): Promise<PullRequestsEntity[]> {
        return this.pullRequestsRepository.findRecentByRepositoryId(
            organizationId,
            repositoryId,
            limit,
        );
    }

    async addPrLevelSuggestions(
        pullRequestNumber: number,
        repositoryId: string,
        repositoryName: string,
        prLevelSuggestions: ISuggestionByPR[],
        organizationAndTeamData: OrganizationAndTeamData,
    ): Promise<PullRequestsEntity | null> {
        try {
            // Resolved by ID first, with the name as a guarded fallback: a
            // name hit is only taken when the stored row carries no id, or this
            // repository's, so it stays safe in the #2059 case where two
            // repositories of one organization share a name - while a legacy
            // document that has no id is still appended to instead of missed
            // (#2076 review).
            const existingPR = await this.findExistingPullRequest(
                pullRequestNumber,
                { id: repositoryId, name: repositoryName },
                organizationAndTeamData,
            );

            if (!existingPR) {
                this.logger.warn({
                    message: `PR not found when trying to add PR level suggestions`,
                    context: PullRequestsService.name,
                    metadata: {
                        pullRequestNumber,
                        repositoryId,
                        repositoryName,
                        organizationAndTeamData,
                    },
                });
                return null;
            }

            // Appended atomically to the document the identity lookup
            // resolved: nothing is re-read between that decision and the
            // write, so a concurrent writer's append survives (#2076 review).
            return this.appendPrLevelSuggestions(
                existingPR,
                prLevelSuggestions,
            );
        } catch (error) {
            this.logger.error({
                message: `Failed to add PR level suggestions to PR#${pullRequestNumber}`,
                context: PullRequestsService.name,
                error,
                metadata: {
                    pullRequestNumber,
                    repositoryId,
                    repositoryName,
                    suggestionsCount: prLevelSuggestions.length,
                    organizationAndTeamData,
                },
            });
            return null;
        }
    }

    async update(
        pullRequest: PullRequestsEntity,
        updateData: Partial<IPullRequests>,
    ): Promise<PullRequestsEntity | null> {
        return this.pullRequestsRepository.update(pullRequest, updateData);
    }

    async updateIfLifecycleUnchanged(
        pullRequest: PullRequestsEntity,
        expected: StoredPullRequestLifecycle,
        updateData: Partial<IPullRequests>,
    ): Promise<PullRequestsEntity | null> {
        return this.pullRequestsRepository.updateIfLifecycleUnchanged(
            pullRequest,
            expected,
            updateData,
        );
    }

    async findLifecycle(
        pullRequest: PullRequestsEntity,
    ): Promise<StoredPullRequestLifecycle | null> {
        return this.pullRequestsRepository.findLifecycle(pullRequest);
    }

    async appendPrLevelSuggestions(
        pullRequest: PullRequestsEntity,
        suggestions: ISuggestionByPR[],
    ): Promise<PullRequestsEntity | null> {
        return this.pullRequestsRepository.appendPrLevelSuggestions(
            pullRequest,
            suggestions,
        );
    }

    async updateFile(
        fileId: string,
        updateData: Partial<IFile>,
        organizationAndTeamData: OrganizationAndTeamData,
    ): Promise<PullRequestsEntity | null> {
        return this.pullRequestsRepository.updateFile(
            fileId,
            updateData,
            organizationAndTeamData,
        );
    }

    async updateSuggestion(
        suggestionId: string,
        updateData: Partial<ISuggestion>,
        organizationAndTeamData: OrganizationAndTeamData,
        options?: UpdateSuggestionOptions,
    ): Promise<PullRequestsEntity | null> {
        return this.pullRequestsRepository.updateSuggestion(
            suggestionId,
            updateData,
            organizationAndTeamData,
            options,
        );
    }

    async updateSuggestionsOfPullRequest(
        writes: SuggestionWrite[],
        organizationAndTeamData: OrganizationAndTeamData,
        options: { pullRequestId?: string; projection?: string[] },
    ): Promise<PullRequestsEntity | null> {
        return this.pullRequestsRepository.updateSuggestionsOfPullRequest(
            writes,
            organizationAndTeamData,
            options,
        );
    }

    async updateSyncedSuggestionsFlag(
        pullRequestNumbers: number[],
        repositoryId: string,
        organizationId: string,
        synced: boolean,
    ): Promise<void> {
        return this.pullRequestsRepository.updateSyncedSuggestionsFlag(
            pullRequestNumbers,
            repositoryId,
            organizationId,
            synced,
        );
    }

    async updateSyncedWithIssuesFlag(
        prNumber: number,
        repositoryId: string,
        organizationId: string,
        synced: boolean,
    ): Promise<void> {
        return this.pullRequestsRepository.updateSyncedWithIssuesFlag(
            prNumber,
            repositoryId,
            organizationId,
            synced,
        );
    }
    //#endregion

    //#region Save Full PR Structure
    async aggregateAndSaveDataStructure(
        pullRequest: any,
        repository: any,
        changedFiles: Array<any>,
        prioritizedSuggestions: Array<ISuggestion>,
        unusedSuggestions: Array<ISuggestion>,
        platformType: PlatformType,
        organizationAndTeamData: OrganizationAndTeamData,
        commits: ICommit[],
        prLevelSuggestions?: ISuggestionByPR[],
        options?: SaveDataStructureOptions,
    ): Promise<IPullRequests | null> {
        // Gate from issue #1107 / fix A. Very large PRs hit the BSON
        // 16MB document cap and waste the worker on every webhook
        // event because the save never completes. Bail out early
        // with a single warn so the worker can move on to the next
        // job. The user-facing pipeline still gets a `null` (same
        // shape as a timeout) so all downstream code paths already
        // handle this.
        const fileCount = changedFiles?.length ?? 0;
        if (fileCount > PullRequestsService.MAX_FILES_PER_SAVE) {
            this.logger.warn({
                message: `PR#${pullRequest?.number} has ${fileCount} changed files (> ${PullRequestsService.MAX_FILES_PER_SAVE}); skipping aggregateAndSaveDataStructure`,
                context: PullRequestsService.name,
                metadata: {
                    pullRequestNumber: pullRequest?.number,
                    repositoryName: repository?.name,
                    changedFilesCount: fileCount,
                    threshold: PullRequestsService.MAX_FILES_PER_SAVE,
                },
            });
            return null;
        }

        try {
            return await this.withTimeout(
                this.aggregateAndSaveInternal(
                    pullRequest,
                    repository,
                    changedFiles,
                    prioritizedSuggestions,
                    unusedSuggestions,
                    platformType,
                    organizationAndTeamData,
                    commits,
                    prLevelSuggestions,
                    options,
                ),
                PullRequestsService.SAVE_TIMEOUT_MS,
                `aggregateAndSaveDataStructure (PR#${pullRequest?.number})`,
            );
        } catch (error) {
            this.logger.error({
                message: `Timeout or error in aggregateAndSaveDataStructure for PR#${pullRequest?.number}`,
                context: PullRequestsService.name,
                error: error,
                metadata: {
                    pullRequestNumber: pullRequest?.number,
                    repositoryName: repository?.name,
                    timeoutMs: PullRequestsService.SAVE_TIMEOUT_MS,
                },
            });
            return null;
        }
    }

    private async aggregateAndSaveInternal(
        pullRequest: any,
        repository: any,
        changedFiles: Array<any>,
        prioritizedSuggestions: Array<ISuggestion>,
        unusedSuggestions: Array<ISuggestion>,
        platformType: PlatformType,
        organizationAndTeamData: OrganizationAndTeamData,
        commits: ICommit[],
        prLevelSuggestions?: ISuggestionByPR[],
        options?: SaveDataStructureOptions,
    ): Promise<IPullRequests | null> {
        const organizationId = organizationAndTeamData?.organizationId;

        if (!organizationId) {
            this.logger.error({
                message: `organizationId is missing in organizationAndTeamData for PR #${pullRequest?.number}`,
                context: PullRequestsService.name,
                metadata: {
                    organizationAndTeamData,
                    repositoryName: repository?.name,
                    pullRequestNumber: pullRequest?.number,
                },
            });
            return null;
        }

        const enrichedPullRequest = {
            ...pullRequest,
            organizationId,
            commits,
        };

        // Sometimes gitlab sends an array of ids instead of assignees and reviewers
        const shouldGetAssigneesFromIds =
            !enrichedPullRequest.assignees && enrichedPullRequest.assignee_ids;
        if (shouldGetAssigneesFromIds) {
            const foundAssignees = await this.getUsers(
                organizationAndTeamData,
                enrichedPullRequest.assignee_ids,
            );
            enrichedPullRequest.assignees = foundAssignees;
        }

        const shouldGetReviewersFromIds =
            (!enrichedPullRequest.reviewers ||
                !enrichedPullRequest.requested_reviewers) &&
            enrichedPullRequest.reviewer_ids;
        if (shouldGetReviewersFromIds) {
            const foundReviewers = await this.getUsers(
                organizationAndTeamData,
                enrichedPullRequest.reviewer_ids,
            );
            enrichedPullRequest.reviewers = foundReviewers;
        }

        // Pre-flight user batch fetch: warms the Redis cache used by
        // `getUserByUsername` in a single GraphQL call (GitHub only).
        // The downstream extractUser/extractUsers (both in the update
        // branch below and in initializeCodeReviewStructure via the
        // initial branch) read from that cache, so this collapses up
        // to 1+N+M parallel REST calls into 1 GraphQL request per save.
        await this.prefetchUsersForExtraction(
            [
                enrichedPullRequest.user,
                enrichedPullRequest.reviewers ??
                    enrichedPullRequest.requested_reviewers,
                enrichedPullRequest.assignees ??
                    enrichedPullRequest.participants,
            ],
            organizationAndTeamData,
            platformType,
        );

        // Identity is the repository ID — the column the unique index
        // (`number_1_repository.id_1_organizationId_1`) already enforces — not
        // the repository name (see `findExistingPullRequest`). The name is only
        // a fallback: for a provider that hands us no id, and for a stored
        // document whose id column is absent or differently formatted.
        const existingPR = await this.findExistingPullRequest(
            pullRequest?.number,
            repository,
            organizationAndTeamData,
            options?.filesUnchanged
                ? PullRequestsService.LIFECYCLE_LOOKUP_PROJECTION
                : PullRequestsService.SAVE_LOOKUP_PROJECTION,
        );

        if (!existingPR) {
            return this.handleInitialPullRequest(
                enrichedPullRequest,
                repository,
                changedFiles,
                prioritizedSuggestions,
                unusedSuggestions,
                platformType,
                organizationAndTeamData,
                prLevelSuggestions,
                options?.reopened === true,
                options?.filesPending === true,
            );
        }

        const user = await this.extractUser(
            pullRequest.user,
            organizationAndTeamData,
            platformType,
            pullRequest?.number,
        );
        const reviewers = await this.extractUsers(
            (pullRequest.reviewers || pullRequest?.requested_reviewers) ??
                enrichedPullRequest.reviewers,
            organizationAndTeamData,
            platformType,
            pullRequest?.number,
        );
        const assignees = await this.extractUsers(
            (pullRequest.assignees || pullRequest?.participants) ??
                enrichedPullRequest.assignees,
            organizationAndTeamData,
            platformType,
            pullRequest?.number,
        );

        const fields: Partial<IPullRequests> = {
            // Reflect how the last review ran; only overwrite when the caller
            // passed it (review path) so a plain webhook update doesn't clear it.
            ...(pullRequest.heavy !== undefined
                ? { heavy: pullRequest.heavy }
                : {}),
            updatedAt: new Date().toISOString(),
            user,
            reviewers,
            assignees,
            // An event that fetched nothing carries no commits: the stored
            // ones stay.
            ...(options?.filesUnchanged
                ? {}
                : { commits: enrichedPullRequest.commits }),
            ...this.filesPendingToWrite(existingPR, options),
            isDraft: enrichedPullRequest.isDraft ?? false,
            repository: {
                id:
                    repository.id?.toString() ||
                    existingPR.repository?.id ||
                    '',
                name: repository.name || existingPR.repository?.name || '',
                fullName:
                    this.extractRepoFullName(pullRequest) ||
                    existingPR.repository?.fullName ||
                    '',
                language:
                    repository.language ||
                    existingPR.repository?.language ||
                    '',
                url: repository.url || existingPR.repository?.url || '',
                createdAt:
                    existingPR.repository?.createdAt ||
                    new Date().toISOString(),
                updatedAt: new Date().toISOString(),
            },
        };

        // The review passes the PR as it was when it started: a close or
        // merge stored meanwhile must not be overwritten.
        const updatedPr = options?.keepStoredState
            ? await this.update(existingPR, fields)
            : await this.writeWithLifecycle(
                  existingPR,
                  fields,
                  (stored) =>
                      this.lifecycleToWrite(
                          pullRequest,
                          stored,
                          repository,
                          platformType,
                          organizationAndTeamData,
                          options?.reopened === true,
                      ),
                  pullRequest?.number,
              );

        if (prLevelSuggestions && prLevelSuggestions.length > 0) {
            // Append to the record the identity lookup already resolved rather
            // than looking it up again by repository name: in the #2059 scenario
            // two repositories of one organization share a name, and a name
            // lookup can return the OTHER repository's document, splitting this
            // save's suggestions onto a foreign record (#2076 review).
            //
            // Appended in one atomic statement, targeted at the document the
            // identity lookup already resolved. A re-read followed by a
            // whole-array `$set` dropped whatever a concurrent writer (the
            // review stage, or a second webhook) appended between the read and
            // the write, and re-resolving by name could land on another
            // repository's record (#2076 review). Appending stays non-fatal:
            // the main save is already committed, so a rejection here is logged
            // and the event still reported as handled.
            try {
                await this.appendPrLevelSuggestions(
                    existingPR,
                    prLevelSuggestions,
                );
            } catch (error) {
                this.logger.error({
                    message: 'Failed to append PR level suggestions',
                    context: PullRequestsService.name,
                    error,
                    metadata: {
                        pullRequestNumber: pullRequest?.number,
                        repositoryId: existingPR.repository?.id,
                        suggestionsCount: prLevelSuggestions.length,
                        organizationId: organizationAndTeamData?.organizationId,
                        teamId: organizationAndTeamData?.teamId,
                    },
                });
            }
        }

        // A close, an assignment, a label: the files did not change, so there
        // is nothing to rewrite. Re-saving them from the stored copy rewrote
        // every file (and blanked what the review recorded on each).
        if (options?.filesUnchanged) {
            await this.repairStaleTotals(existingPR, organizationAndTeamData);
            return updatedPr;
        }

        return this.handleExistingPullRequest(
            existingPR,
            enrichedPullRequest,
            repository,
            changedFiles,
            prioritizedSuggestions,
            unusedSuggestions,
            organizationAndTeamData,
            options?.onWriteErrors,
        );
    }

    private async initializeCodeReviewStructure(
        pullRequest: any,
        repository: any,
        platformType: PlatformType,
        organizationAndTeamData: OrganizationAndTeamData,
    ): Promise<Partial<IPullRequests>> {
        try {
            return {
                title: pullRequest.title || '',
                status: await this.identifyPullRequestStatus(pullRequest),
                merged: this.extractMergedStatus(pullRequest),
                heavy: pullRequest.heavy ?? false,
                number: pullRequest.number,
                url: pullRequest.url || '',
                baseBranchRef: this.extractBaseBranchRef(pullRequest),
                headBranchRef: this.extractHeadBranchRef(pullRequest),
                repository: {
                    id: repository.id?.toString() || '',
                    name: repository.name || '',
                    fullName: this.extractRepoFullName(pullRequest),
                    language: repository.language || '',
                    url: repository.url || '',
                    createdAt: new Date().toISOString(),
                    updatedAt: new Date().toISOString(),
                },
                openedAt: this.extractOpenedAt(pullRequest),
                closedAt: this.extractClosedAt(pullRequest),
                files: [],
                createdAt: new Date().toISOString(),
                updatedAt: new Date().toISOString(),
                totalAdded: 0,
                totalDeleted: 0,
                totalChanges: 0,
                provider: platformType,
                user:
                    (await this.extractUser(
                        pullRequest.user,
                        organizationAndTeamData,
                        platformType,
                        pullRequest?.number,
                    )) || null,
                reviewers:
                    (await this.extractUsers(
                        pullRequest.reviewers,
                        organizationAndTeamData,
                        platformType,
                        pullRequest?.number,
                    )) || [],
                assignees:
                    (await this.extractUsers(
                        pullRequest.assignees,
                        organizationAndTeamData,
                        platformType,
                        pullRequest?.number,
                    )) || [],
                organizationId: pullRequest.organizationId,
                commits: Array.isArray(pullRequest.commits)
                    ? [...pullRequest.commits]
                    : [],
                syncedEmbeddedSuggestions: false,
                syncedWithIssues: false,
                prLevelSuggestions: [],
                isDraft: pullRequest.isDraft ?? false,
            };
        } catch (error) {
            this.logger.log({
                message: `Failed to initialize code review structure for PR#${pullRequest?.number}`,
                context: PullRequestsService.name,
                error: error,
                metadata: {
                    pullRequestId: pullRequest.id,
                    repositoryName: repository.name,
                },
            });
        }
    }

    /**
     * The state an event writes over a stored PR.
     *
     * Webhook jobs run in parallel, so an event sent before a close can be
     * saved after it: a push then a quick merge sends `synchronize` and
     * `closed` seconds apart, and the synchronize, which fetches files first,
     * wrote its `open` last. So only an event that changes the state writes
     * it: a close or merge always; `open` only on a reopen, or over a stored
     * close the provider says no longer holds (Azure and Bitbucket send no
     * reopen of their own, and a reopen event can be lost too).
     */
    private async lifecycleToWrite(
        pullRequest: any,
        existingPR: StoredPullRequestLifecycle,
        repository: any,
        platformType: PlatformType,
        organizationAndTeamData: OrganizationAndTeamData,
        reopened: boolean,
    ): Promise<Partial<IPullRequests>> {
        const incoming = {
            status: await this.identifyPullRequestStatus(pullRequest),
            merged: this.extractMergedStatus(pullRequest),
            closedAt: this.extractClosedAt(pullRequest),
        };
        const storedMerged = existingPR?.merged === true;
        const storedClosed =
            existingPR?.status === PullRequestState.CLOSED || storedMerged;
        const askProvider = () =>
            this.providerStateOf(
                pullRequest?.number,
                repository,
                platformType,
                organizationAndTeamData,
            );

        if (incoming.status !== PullRequestState.OPENED) {
            if (storedClosed) {
                // Any later event on a closed PR (a comment, a label, the
                // completion again) may carry less than what is stored: a
                // merge and its date are never taken back.
                return {
                    status: PullRequestState.CLOSED,
                    merged: storedMerged || incoming.merged,
                    // A merge's date is final. Otherwise the later close
                    // counts (a PR reopened and closed again, with the reopen
                    // lost or not saved), taken only from the event's own
                    // close date: GitLab's update time on a label is not
                    // when the PR closed.
                    closedAt: storedMerged
                        ? existingPR?.closedAt || incoming.closedAt || ''
                        : laterDate(
                              existingPR?.closedAt,
                              // A GitLab label on a merged MR carries the
                              // merge only as its state: its date then
                              // stands for the merge's.
                              this.ownCloseDate(pullRequest) ||
                                  (incoming.merged ? incoming.closedAt : ''),
                          ) ||
                          incoming.closedAt ||
                          '',
                };
            }
            // A merge is final. A close without one can be stale: a PR
            // closed and reopened seconds apart can have the close saved
            // last. Skipped only when the provider clearly says open; when it
            // cannot tell, the close is written (the reconciliation reopens
            // nothing, but it closes what is open).
            if (!incoming.merged && (await askProvider()) === 'open') {
                return {};
            }
            return incoming;
        }

        // Already open: writing `open` again could only undo a close stored
        // since the PR was read. A merged PR does not reopen.
        if (!storedClosed || storedMerged) {
            return {};
        }

        // An `open` over a stored close: events arrive out of order (a
        // `synchronize` or `reopened` sent before a close can land after it),
        // so the provider decides. When it cannot tell, an explicit reopen
        // is trusted: a wrong open is closed again by the reconciliation, a
        // wrong close would stay.
        const remote = await askProvider();
        return remote === 'open' || (remote === 'unknown' && reopened)
            ? incoming
            : {};
    }

    private static readonly LIFECYCLE_WRITE_ATTEMPTS = 3;

    /**
     * Writes the event with the lifecycle decided from the stored one, only
     * while that is still what is stored. Events of one PR run in parallel and
     * the save waits on user lookups and the provider: when another event
     * changed the lifecycle meanwhile, the stored one is read again and the
     * decision made again from it.
     */
    private async writeWithLifecycle(
        existingPR: PullRequestsEntity,
        fields: Partial<IPullRequests>,
        decide: (
            stored: StoredPullRequestLifecycle,
        ) => Promise<Partial<IPullRequests>>,
        prNumber: number,
    ): Promise<PullRequestsEntity | null> {
        let stored: StoredPullRequestLifecycle = {
            status: existingPR.status,
            merged: existingPR.merged,
            closedAt: existingPR.closedAt,
        };
        for (
            let attempt = 1;
            attempt <= PullRequestsService.LIFECYCLE_WRITE_ATTEMPTS;
            attempt++
        ) {
            const lifecycle = await decide(stored);
            // Guarded even with nothing to change: a decision to leave the
            // state alone was made from `stored` too (a reopen that found the
            // PR open must see a close saved while it waited).
            const written = await this.updateIfLifecycleUnchanged(
                existingPR,
                stored,
                { ...lifecycle, ...fields },
            );
            if (written) {
                return written;
            }
            const fresh = await this.findLifecycle(existingPR);
            if (!fresh) {
                return null;
            }
            stored = fresh;
        }

        this.logger.warn({
            message: `PR#${prNumber} state kept changing while it was saved; its state was left as stored`,
            context: PullRequestsService.name,
            metadata: {
                prUuid: existingPR.uuid,
                organizationId: existingPR.organizationId,
            },
        });
        return Object.keys(fields).length
            ? this.update(existingPR, fields)
            : existingPR;
    }

    /**
     * What the provider says about the PR now. `unknown` when it cannot be
     * read (the adapters answer `null` for errors and rate limits), when it
     * answers about another repository, or with a state no adapter mapped.
     */
    private async providerStateOf(
        prNumber: number,
        repository: any,
        platformType: PlatformType,
        organizationAndTeamData: OrganizationAndTeamData,
    ): Promise<'open' | 'closed' | 'unknown'> {
        let remote: Awaited<
            ReturnType<CodeManagementService['getPullRequest']>
        > = null;
        let error: unknown;
        try {
            remote = await this.codeManagement.getPullRequest(
                {
                    organizationAndTeamData,
                    repository: {
                        id: repository?.id?.toString(),
                        name: repository?.name,
                        fullName: repository?.fullName,
                    },
                    prNumber,
                    stateOnly: true,
                },
                platformType,
            );
        } catch (thrown) {
            error = thrown;
        }

        if (remote && answersForRepository(remote, repository?.id)) {
            if (remote.state === PullRequestState.OPENED) return 'open';
            if (
                remote.state === PullRequestState.CLOSED ||
                remote.state === PullRequestState.MERGED ||
                !!remote.merged_at
            ) {
                return 'closed';
            }
        }

        this.logger.warn({
            message: `Could not confirm the state of PR#${prNumber} on the provider`,
            context: PullRequestsService.name,
            ...(error instanceof Error && { error }),
            metadata: {
                repositoryId: repository?.id,
                answeredRepositoryId: remote?.base?.repo?.id,
                answeredState: remote?.state,
                organizationAndTeamData,
            },
        });
        return 'unknown';
    }

    private async identifyPullRequestStatus(pullRequest: any): Promise<string> {
        if (
            pullRequest.state === 'open' ||
            pullRequest.state === 'opened' ||
            pullRequest.state === 'OPEN' ||
            pullRequest.status === 'active'
        ) {
            return PullRequestState.OPENED;
        } else if (
            pullRequest.state === 'close' ||
            pullRequest.state === 'closed' ||
            pullRequest.state === 'DECLINED' ||
            pullRequest.state === 'SUPERSEDED' ||
            pullRequest.state === 'merge' ||
            pullRequest.state === 'merged' ||
            pullRequest.state === 'MERGED' ||
            pullRequest.status === 'completed' ||
            pullRequest.status === 'abandoned'
        ) {
            return PullRequestState.CLOSED;
        } else {
            return PullRequestState.OPENED;
        }
    }

    private async addFilesToStructure(
        baseStructure: Partial<IPullRequests>,
        changedFiles: Array<any>,
        prioritizedSuggestions: Array<ISuggestion>,
        unusedSuggestions: Array<ISuggestion>,
    ): Promise<Partial<IPullRequests>> {
        try {
            // The diff is stored with the file from the first save, under the
            // same budget the later saves apply. Stored without it, the next
            // event of the pull request found every file changed and rewrote
            // each one, one update per file on the same document.
            let remainingTotalPatchBudget = MAX_TOTAL_EMBEDDED_PATCH_BYTES;
            baseStructure.files = changedFiles?.map((file) => {
                const budgeted = budgetPatchForPersist(
                    PullRequestsService.sanitizePatchForPersist(
                        file.filename,
                        file.patch,
                    ),
                    remainingTotalPatchBudget,
                );
                remainingTotalPatchBudget -= budgeted.consumed;
                return {
                    id: uuidv4(),
                    sha: file.sha,
                    path: file.filename,
                    filename: file.filename.split('/').pop() || '',
                    previousName: file.previous_filename || '',
                    status: file.status,
                    createdAt: new Date().toISOString(),
                    updatedAt: new Date().toISOString(),
                    suggestions: this.getSuggestionsForFile(
                        file.filename,
                        prioritizedSuggestions,
                        unusedSuggestions,
                    ),
                    added: file.additions ?? 0,
                    deleted: file.deletions ?? 0,
                    changes: file.changes ?? 0,
                    patch: budgeted.patch,
                    patchTruncated: !!budgeted.truncated,
                };
            });

            const { totalAdded, totalDeleted, totalChanges } =
                this.generateTotalFileMetrics(baseStructure.files);

            baseStructure.totalAdded = totalAdded;
            baseStructure.totalDeleted = totalDeleted;
            baseStructure.totalChanges = totalChanges;

            return baseStructure;
        } catch (error) {
            this.logger.log({
                message: `Failed to add files to structure for PR#${baseStructure?.number}`,
                context: PullRequestsService.name,
                error: error,
                metadata: {
                    filesCount: changedFiles.length,
                },
            });
        }
    }

    /** Mirror of normalizeRepoPath (code-review): strip leading slashes,
     * backslashes → /, trim. Kept local to avoid a platformData → code-review
     * layer dependency. */
    private normalizeRepoPath(path?: string): string {
        return String(path || '')
            .replace(/^\/+/, '')
            .replace(/\\/g, '/')
            .trim();
    }

    private getSuggestionsForFile(
        filePath: string,
        prioritizedSuggestions: Array<ISuggestion>,
        unusedSuggestions: Array<ISuggestion>,
    ): Array<ISuggestion> {
        try {
            if (
                prioritizedSuggestions.length <= 0 &&
                unusedSuggestions.length <= 0
            ) {
                return [];
            }

            const allSuggestions = [
                ...prioritizedSuggestions,
                ...unusedSuggestions,
            ];

            const filteredSuggestions = allSuggestions
                .filter((suggestion) => {
                    // Normalize both sides: an exact-string match silently
                    // dropped (never persisted) any finding whose relevantFile
                    // differed only in path shape (leading slash, backslashes,
                    // whitespace) from the changed file's path.
                    const matches =
                        this.normalizeRepoPath(suggestion.relevantFile) ===
                        this.normalizeRepoPath(filePath);
                    return matches;
                })
                .map((suggestion) => ({
                    ...suggestion,
                    createdAt: new Date().toISOString(),
                    updatedAt: new Date().toISOString(),
                }));

            return filteredSuggestions;
        } catch (error) {
            this.logger.log({
                message: `Failed to get suggestions for file ${filePath}`,
                context: PullRequestsService.name,
                error: error,
                metadata: {
                    filePath,
                    totalSuggestions:
                        prioritizedSuggestions.length +
                        unusedSuggestions.length,
                },
            });
        }
    }

    /**
     * The stored PR this save must UPDATE, or null when it is a PR we have not
     * seen before.
     *
     * Identity is the repository ID — the column the unique index
     * (`number_1_repository.id_1_organizationId_1`) already enforces — not the
     * repository name: two repositories in one organization can share a name
     * across owners or providers, and matching on the name merged their records
     * (#2059).
     *
     * The name is the fallback, used in two cases: a provider that hands us no
     * id at all, and an id lookup that MISSED because the stored document
     * carries no id (or a different representation of it) — retrying by name
     * before creating keeps those documents updated instead of duplicated.
     * With neither an id nor a name there is nothing to bound the query to, so
     * the name lookup is never issued on its own: `{number, organizationId}`
     * alone can match a DIFFERENT repository's PR and contaminate it — the path
     * the previous TypeError used to abort (#2076 review).
     */
    /**
     * The mark of a save that could not read the files: set by that save,
     * cleared by the first one that writes them (an event or the review), and
     * left alone by an event that reads none.
     */
    private filesPendingToWrite(
        existingPR: { filesPending?: boolean },
        options?: SaveDataStructureOptions,
    ): Pick<IPullRequests, 'filesPending'> | Record<string, never> {
        if (options?.filesPending) {
            return { filesPending: true };
        }
        if (!options?.filesUnchanged && existingPR?.filesPending) {
            return { filesPending: false };
        }
        return {};
    }

    /** Whether the stored pull request was saved without its files. */
    async hasPendingFiles(
        pullRequestNumber: number,
        repository: { id?: string | number; name?: string },
        organizationAndTeamData: OrganizationAndTeamData,
    ): Promise<boolean> {
        const stored = await this.findExistingPullRequest(
            pullRequestNumber,
            repository,
            organizationAndTeamData,
            { 'filesPending': 1, 'repository.id': 1 },
        );
        return stored?.filesPending === true;
    }

    private async findExistingPullRequest(
        pullRequestNumber: number,
        repository: any,
        organizationAndTeamData: OrganizationAndTeamData,
        projection?: Record<string, 0 | 1>,
    ): Promise<any> {
        // The write paths store `repository.id?.toString()` on a Mixed path
        // Mongoose does not cast, so a numeric provider id (GitHub webhook
        // `repository.id`, GitLab `project.id`) must be stringified here too or
        // the query never matches the stored value and the id key is a silent
        // no-op (#2076 review).
        const repositoryId = repository?.id ? String(repository.id) : undefined;

        if (repositoryId) {
            const byId =
                await this.pullRequestsRepository.findByNumberAndRepositoryId(
                    pullRequestNumber,
                    repositoryId,
                    organizationAndTeamData,
                    projection,
                );
            if (byId) {
                return byId;
            }
        }

        if (repository?.name) {
            const byName =
                await this.pullRequestsRepository.findByNumberAndRepositoryName(
                    pullRequestNumber,
                    repository.name,
                    organizationAndTeamData,
                    projection,
                );

            // No name hit: this pull request has not been stored yet, which is
            // the normal case, so there is nothing to name. Returning here also
            // keeps the warning below honest - it used to fire on every new
            // pull request, with `storedRepositoryId: undefined`, because a
            // missed name lookup fell through to it (#2076 review).
            if (!byName) {
                return undefined;
            }

            // A name hit is this pull request's document only when the stored
            // row carries no id (a legacy document) or carries THIS repository's
            // id. A non-empty, different id means the row belongs to another
            // repository that merely shares the name; updating it would rewrite
            // its `repository.id` from this payload and hand it this save's
            // suggestions — the cross-repository contamination of #2059
            // (#2076 review).
            const storedId = byName.repository?.id;
            const sameRepository =
                !repositoryId || !storedId || String(storedId) === repositoryId;

            if (sameRepository) {
                return byName;
            }

            // A name hit owned by a DIFFERENT repository is worth naming: two
            // repositories of one organization share a name, this save is about
            // the other one, and the document is left alone on purpose
            // (#2076 review).
            this.logger.warn({
                message:
                    'Skipping the name match for a pull request: the stored document belongs to a different repository id',
                context: PullRequestsService.name,
                metadata: {
                    pullRequestNumber,
                    repositoryId,
                    storedRepositoryId: storedId,
                    organizationAndTeamData,
                },
            });

            return undefined;
        }

        // No identity at all: nothing bounds the query, so nothing is looked
        // up. With an id or a name, a miss is simply a pull request whose
        // review has not been stored yet, which is the normal case rather than
        // something to warn about (#2076 review).
        if (!repositoryId && !repository?.name) {
            this.logger.warn({
                message:
                    'Saving a pull request with no repository id and no repository name; skipping the identity lookup',
                context: PullRequestsService.name,
                metadata: {
                    organizationId: organizationAndTeamData?.organizationId,
                    teamId: organizationAndTeamData?.teamId,
                    number: pullRequestNumber,
                },
            });
        }

        return null;
    }

    private async handleInitialPullRequest(
        pullRequest: any,
        repository: any,
        changedFiles: Array<any>,
        prioritizedSuggestions: Array<ISuggestion>,
        unusedSuggestions: Array<ISuggestion>,
        platformType: PlatformType,
        organizationAndTeamData: OrganizationAndTeamData,
        prLevelSuggestions?: ISuggestionByPR[],
        reopened = false,
        filesPending = false,
    ): Promise<IPullRequests> {
        try {
            this.logger.log({
                message: `Starting pull request data aggregation for PR#${pullRequest?.number}`,
                context: PullRequestsService.name,
                metadata: {
                    pullRequestNumber: pullRequest?.number,
                    repositoryName: repository?.name,
                    filesCount: changedFiles?.length,
                    suggestionsCount:
                        prioritizedSuggestions.length +
                        unusedSuggestions.length,
                },
            });

            let structure = await this.initializeCodeReviewStructure(
                pullRequest,
                repository,
                platformType,
                organizationAndTeamData,
            );

            structure = await this.addFilesToStructure(
                structure,
                changedFiles,
                prioritizedSuggestions,
                unusedSuggestions,
            );

            if (prLevelSuggestions && prLevelSuggestions.length > 0) {
                structure.prLevelSuggestions = prLevelSuggestions;
            }
            if (filesPending) {
                structure.filesPending = true;
            }

            return await this.createWithinDocumentLimit(
                structure as Omit<IPullRequests, 'uuid'>,
            );
        } catch (error) {
            // Detect MongoDB duplicate key error (code 11000)
            const isDuplicateKeyError =
                error?.code === 11000 || error?.name === 'MongoServerError';

            if (isDuplicateKeyError) {
                this.logger.warn({
                    message: `Duplicate key error detected for PR#${pullRequest?.number}. Race condition detected - returning existing PR.`,
                    context: PullRequestsService.name,
                    metadata: {
                        pullRequestNumber: pullRequest?.number,
                        repositoryName: repository?.name,
                        errorCode: error?.code,
                    },
                });

                const existingPR =
                    await this.pullRequestsRepository.findByNumberAndRepositoryId(
                        pullRequest?.number,
                        repository.id,
                        organizationAndTeamData,
                    );

                if (existingPR) {
                    this.logger.log({
                        message: `Returning existing PR#${pullRequest?.number} due to race condition`,
                        context: PullRequestsService.name,
                        metadata: {
                            pullRequestNumber: pullRequest?.number,
                            existingPRId: existingPR.uuid,
                        },
                    });
                    // The event that won the insert may be an older one (an
                    // `opened` saved with the merge): this event's state is
                    // still applied, decided from what is stored.
                    return (
                        (await this.writeWithLifecycle(
                            existingPR,
                            {},
                            (stored) =>
                                this.lifecycleToWrite(
                                    pullRequest,
                                    stored,
                                    repository,
                                    platformType,
                                    organizationAndTeamData,
                                    reopened,
                                ),
                            pullRequest?.number,
                        )) ?? existingPR
                    );
                }
            }

            this.logger.log({
                message: `Failed to process initial pull request data for PR#${pullRequest?.number}`,
                context: PullRequestsService.name,
                error: error,
                metadata: {
                    pullRequestNumber: pullRequest?.number,
                    repositoryName: repository?.name,
                    filesCount: changedFiles?.length,
                    prioritizedSuggestionsCount: prioritizedSuggestions?.length,
                },
            });
            throw error;
        }
    }

    /**
     * The diffs fit their own budget, but with the files' other fields they
     * can still take a new pull request past MongoDB's 16 MB document limit
     * (the insert then fails, and the pull request would never be stored).
     * Such a pull request is stored without its diffs, as before diffs were
     * stored at creation; the next event writes them per file, where one that
     * does not fit fails alone.
     */
    private async createWithinDocumentLimit(
        structure: Omit<IPullRequests, 'uuid'>,
    ): Promise<PullRequestsEntity> {
        if (
            BSON.calculateObjectSize(structure as Record<string, unknown>) <=
            PullRequestsService.MAX_NEW_DOCUMENT_BYTES
        ) {
            return this.create(structure);
        }
        this.logger.warn({
            message: `PR#${structure?.number} is over the document limit with its diffs; storing it without them`,
            context: PullRequestsService.name,
            metadata: {
                pullRequestNumber: structure?.number,
                filesCount: structure?.files?.length,
            },
        });
        return this.create({
            ...structure,
            files: structure.files?.map(
                ({ patch: _patch, patchTruncated: _truncated, ...rest }) => rest,
            ),
        } as Omit<IPullRequests, 'uuid'>);
    }

    /** MongoDB's 16 MB limit, less room for the fields the model adds. */
    private static readonly MAX_NEW_DOCUMENT_BYTES = 16 * 1024 * 1024 - 64 * 1024;

    /**
     * Issue #1107: rewritten to use a single bulkWrite path instead of
     * N+1 sequential round-trips. The previous version called
     * `findFileWithSuggestions` + `updateFile` + per-suggestion
     * `addSuggestionToFile` for every changed file — on a PR with a
     * few thousand files (the report had ~5–10k) that produced tens
     * of thousands of `findOneAndUpdate`s against a Mongo document
     * close to the 16MB cap, and every webhook timed out at 180s.
     *
     * Reuses `existingPR` already loaded by `aggregateAndSaveInternal`
     * so we don't pay for a second read of an already-large doc.
     * Builds all operations in memory (no awaits in the loop) and
     * dispatches them via `bulkApplyFileChanges`, which chunks the
     * writes. Totals are computed in memory from the new view of
     * `files` and written once at the end.
     */
    /**
     * Issue #1107: rewritten to use a single bulkWrite path instead of
     * N+1 sequential round-trips. The previous version called
     * `findFileWithSuggestions` + `updateFile` + per-suggestion
     * `addSuggestionToFile` for every changed file — on a PR with a
     * few thousand files (the report had ~5–10k) that produced tens
     * of thousands of `findOneAndUpdate`s against a Mongo document
     * close to the 16MB cap, and every webhook timed out at 180s.
     *
     * Defensive behavior added beyond the raw rewrite:
     *  - Reuses `existingPR` already loaded by
     *    `aggregateAndSaveInternal`, avoiding a second read of an
     *    already-large doc.
     *  - Skips existing files missing `id` or `path` (would cause
     *    silent no-match in positional `$` updates) and logs them.
     *  - De-duplicates `changedFiles` by `filename`, since two
     *    update ops targeting the same `files.$.id` in one chunk
     *    can race; first occurrence wins.
     *  - Inspects the `BulkApplyResult` and re-throws when there
     *    were write errors so callers see the failure instead of a
     *    silently partial save.
     *  - Re-derives totals via a server-side aggregation
     *    (`computeFileTotals`) so they are ground truth and never
     *    drift from the actual sub-documents.
     */
    /**
     * Whether writing `fields` and the budgeted patch over `stored` changes
     * the file. `updatedAt` is left out: it only records the write itself.
     */
    private static fileIsUnchanged(
        stored: IFile,
        fields: Partial<IFile> | Record<string, unknown>,
        budgeted: { patch: string; truncated?: boolean },
    ): boolean {
        const f = fields as Partial<IFile>;
        const value = (v: unknown, empty: unknown) =>
            JSON.stringify(
                v === undefined || v === null || v === '' ? empty : v,
                (_key, nested) =>
                    nested &&
                    typeof nested === 'object' &&
                    !Array.isArray(nested)
                        ? Object.fromEntries(
                              Object.entries(nested).sort(([a], [b]) =>
                                  a.localeCompare(b),
                              ),
                          )
                        : nested,
            );
        const same = (a: unknown, b: unknown, empty: unknown) =>
            value(a, empty) === value(b, empty);
        return (
            same(stored.patch, budgeted.patch, '') &&
            !!stored.patchTruncated === !!budgeted.truncated &&
            same(stored.status, f.status, '') &&
            same(stored.added, f.added, 0) &&
            same(stored.deleted, f.deleted, 0) &&
            same(stored.changes, f.changes, 0) &&
            same(stored.reviewMode, f.reviewMode, '') &&
            same(stored.codeReviewModelUsed, f.codeReviewModelUsed, '')
        );
    }

    private async handleExistingPullRequest(
        existingPR: PullRequestsEntity,
        pullRequest: any,
        repository: any,
        changedFiles: Array<any>,
        prioritizedSuggestions: Array<ISuggestion>,
        unusedSuggestions: Array<ISuggestion>,
        organizationAndTeamData: OrganizationAndTeamData,
        onWriteErrors?: (count: number) => void,
    ): Promise<IPullRequests | null> {
        try {
            if (!existingPR?.uuid) {
                this.logger.error({
                    message: `handleExistingPullRequest received existingPR without uuid for PR#${pullRequest?.number}`,
                    context: PullRequestsService.name,
                    metadata: {
                        pullRequestNumber: pullRequest?.number,
                        repositoryName: repository?.name,
                    },
                });
                return null;
            }

            const organizationId =
                organizationAndTeamData?.organizationId ??
                (existingPR as any)?.organizationId;
            if (!organizationId) {
                // No org context => can't safely scope writes. Bail
                // rather than risk a cross-tenant filter mismatch.
                this.logger.error({
                    message: `handleExistingPullRequest missing organizationId for PR#${pullRequest?.number}`,
                    context: PullRequestsService.name,
                    metadata: {
                        pullRequestNumber: pullRequest?.number,
                        prUuid: existingPR.uuid,
                    },
                });
                return null;
            }

            const existingByPath = new Map<string, IFile>();
            let skippedInvalidExistingFiles = 0;
            for (const f of existingPR.files ?? []) {
                if (!f?.path || !f?.id) {
                    skippedInvalidExistingFiles += 1;
                    continue;
                }
                existingByPath.set(f.path, f);
            }
            if (skippedInvalidExistingFiles > 0) {
                this.logger.warn({
                    message: `Skipped ${skippedInvalidExistingFiles} existing files missing id/path on PR#${pullRequest?.number}`,
                    context: PullRequestsService.name,
                    metadata: {
                        pullRequestNumber: pullRequest?.number,
                        prUuid: existingPR.uuid,
                        skippedCount: skippedInvalidExistingFiles,
                    },
                });
            }

            // Seed the aggregate diff budget with the bytes the document
            // already carries from prior syncs, so the whole `pullRequests`
            // document — not just this batch — stays under MongoDB's 16 MB
            // BSON ceiling. Measured in UTF-8 bytes (the unit BSON/Mongo use),
            // never in JS string length: a CJK-heavy diff measured in UTF-16
            // code units understates its real footprint ~3× (#1841).
            const existingEmbeddedPatchBytes =
                existingPR.files?.reduce(
                    (sum, f) =>
                        sum + utf8ByteLength((f as { patch?: string }).patch),
                    0,
                ) ?? 0;
            let remainingTotalPatchBudget = Math.max(
                0,
                MAX_TOTAL_EMBEDDED_PATCH_BYTES - existingEmbeddedPatchBytes,
            );

            // Patch-bearing updateFile payloads, kept aside so the post-write
            // verification pass below can re-budget *only* these. Re-emitting
            // the non-idempotent addFile/addSuggestions ops on a retry would
            // duplicate sub-documents.
            const patchUpdates: Array<{
                fileId: string;
                rawPatch: string;
                fields: Partial<
                    Omit<
                        IFile,
                        'id' | 'suggestions' | 'patch' | 'patchTruncated'
                    >
                >;
            }> = [];

            const budgetPatchUpdates = (
                budget: number,
            ): { updateOps: FileBulkOp[]; consumed: number } => {
                let remaining = budget;
                const updateOps: FileBulkOp[] = [];
                for (const pu of patchUpdates) {
                    const budgeted = budgetPatchForPersist(
                        pu.rawPatch,
                        remaining,
                    );
                    remaining -= budgeted.consumed;
                    updateOps.push({
                        kind: 'updateFile',
                        fileId: pu.fileId,
                        data: {
                            ...pu.fields,
                            patch: budgeted.patch,
                            // Always write the flag explicitly: a file that
                            // was truncated on an earlier sync must not keep a
                            // stale `true` once its patch fits again (#1841).
                            patchTruncated: !!budgeted.truncated,
                        },
                    });
                }
                return { updateOps, consumed: budget - remaining };
            };

            const ops: FileBulkOp[] = [];
            const seenInBatch = new Set<string>();
            let duplicateChangedFiles = 0;
            let skippedInvalidChangedFiles = 0;
            let newFilesCount = 0;
            let totalNewSuggestions = 0;
            // Bytes of patch written by *this* batch (sum of `consumed`).
            let ourPatchBytes = 0;
            // Patch bytes contributed by each op slot in `ops`, so the
            // post-write enforcement pass can reconcile `ourPatchBytes`
            // against the ops that actually landed: a patch op that was
            // rejected in the bulk write (its opIndex appears in
            // `bulkResult.errors`) never persisted its bytes, so counting
            // them as embedded would inflate the retry budget by exactly
            // the failed bytes (#1841).
            const patchBytesByOpIndex = new Map<number, number>();

            for (const file of changedFiles ?? []) {
                const filename: string | undefined = file?.filename;
                if (!filename) {
                    skippedInvalidChangedFiles += 1;
                    continue;
                }
                if (seenInBatch.has(filename)) {
                    duplicateChangedFiles += 1;
                    continue;
                }
                seenInBatch.add(filename);

                const newSuggestionsForFile = this.getSuggestionsForFile(
                    filename,
                    prioritizedSuggestions,
                    unusedSuggestions,
                ).map((s) => ({
                    ...s,
                    id: s.id || this.pullRequestsRepository.newSuggestionId(),
                }));

                const existing = existingByPath.get(filename);

                if (existing) {
                    // Cap the union of embedded diffs so this PR document stays
                    // well under MongoDB's 16 MB BSON ceiling. Shares a running
                    // aggregate budget across all files in the batch, seeded by
                    // the bytes already embedded on existing files. Oversized
                    // diffs are truncated (with a visible marker) or dropped,
                    // never failing the review (#1841).
                    //
                    // updateFile *replaces* `files.$.patch` ($set), so the
                    // bytes the old patch contributed to the seed must be
                    // re-credited before the replacement is billed — otherwise
                    // the same file is charged twice and later files get
                    // needlessly truncated/dropped (#1841).
                    remainingTotalPatchBudget += utf8ByteLength(
                        (existing as { patch?: string }).patch,
                    );
                    const rawPatch =
                        PullRequestsService.sanitizePatchForPersist(
                            filename,
                            file.patch,
                        );
                    const fields: Partial<
                        Omit<
                            IFile,
                            'id' | 'suggestions' | 'patch' | 'patchTruncated'
                        >
                    > = {
                        status: file.status ?? '',
                        added: file.additions ?? 0,
                        deleted: file.deletions ?? 0,
                        changes: file.changes ?? 0,
                        // How the file was last reviewed. Only the review
                        // knows it; a webhook save (files from the Git API)
                        // keeps the stored value instead of blanking it.
                        reviewMode:
                            file.reviewMode ?? existing.reviewMode ?? '',
                        codeReviewModelUsed:
                            file.codeReviewModelUsed ??
                            existing.codeReviewModelUsed ??
                            '',
                        updatedAt: new Date().toISOString(),
                    };
                    const budgeted = budgetPatchForPersist(
                        rawPatch,
                        remainingTotalPatchBudget,
                    );
                    remainingTotalPatchBudget -= budgeted.consumed;

                    // The file as stored already: writing it again only cost
                    // a rewrite of the whole document (one per file, every
                    // event). Its patch keeps its place in the budget, and it
                    // is not ours to tighten in the enforcement pass below.
                    if (
                        PullRequestsService.fileIsUnchanged(
                            existing,
                            fields,
                            budgeted,
                        )
                    ) {
                        if (newSuggestionsForFile.length > 0) {
                            ops.push({
                                kind: 'addSuggestions',
                                fileId: existing.id,
                                suggestions: newSuggestionsForFile,
                            });
                            totalNewSuggestions += newSuggestionsForFile.length;
                        }
                        continue;
                    }

                    patchUpdates.push({
                        fileId: existing.id,
                        rawPatch,
                        fields,
                    });
                    ourPatchBytes += budgeted.consumed;

                    // Record the op slot that carries this patch payload so
                    // the post-write enforcement pass can tell which patch
                    // ops persisted vs. were rejected (#1841).
                    patchBytesByOpIndex.set(ops.length, budgeted.consumed);

                    ops.push({
                        kind: 'updateFile',
                        fileId: existing.id,
                        data: {
                            ...fields,
                            patch: budgeted.patch,
                            // Explicit, not conditional: a file whose patch is
                            // no longer capped must clear any stale flag (#1841).
                            patchTruncated: !!budgeted.truncated,
                        },
                    });

                    if (newSuggestionsForFile.length > 0) {
                        ops.push({
                            kind: 'addSuggestions',
                            fileId: existing.id,
                            suggestions: newSuggestionsForFile,
                        });
                        totalNewSuggestions += newSuggestionsForFile.length;
                    }
                } else {
                    // A new file carries its diff from the start, like a file
                    // of a new pull request: without it the next event finds
                    // the file changed and rewrites it. Its bytes are ours, so
                    // the enforcement pass below may shrink it like any patch
                    // update of this batch.
                    const rawPatch =
                        PullRequestsService.sanitizePatchForPersist(
                            filename,
                            file.patch,
                        );
                    const budgeted = budgetPatchForPersist(
                        rawPatch,
                        remainingTotalPatchBudget,
                    );
                    remainingTotalPatchBudget -= budgeted.consumed;
                    const newFileId =
                        this.pullRequestsRepository.newSubDocumentId();
                    if (rawPatch) {
                        patchUpdates.push({
                            fileId: newFileId,
                            rawPatch,
                            fields: {},
                        });
                        ourPatchBytes += budgeted.consumed;
                        patchBytesByOpIndex.set(ops.length, budgeted.consumed);
                    }

                    const newFile: IFile = {
                        id: newFileId,
                        path: filename,
                        sha: file.sha,
                        filename: filename.split('/').pop() || '',
                        previousName: file.previous_filename || '',
                        status: file.status,
                        createdAt: new Date().toISOString(),
                        updatedAt: new Date().toISOString(),
                        suggestions: newSuggestionsForFile,
                        added: file.additions ?? 0,
                        deleted: file.deletions ?? 0,
                        changes: file.changes ?? 0,
                        patch: budgeted.patch,
                        patchTruncated: !!budgeted.truncated,
                    } as IFile;

                    ops.push({ kind: 'addFile', file: newFile });
                    newFilesCount += 1;
                    totalNewSuggestions += newSuggestionsForFile.length;
                }
            }

            let bulkResult: BulkApplyResult = {
                attempted: 0,
                modified: 0,
                errors: [],
            };

            if (ops.length > 0) {
                bulkResult =
                    await this.pullRequestsRepository.bulkApplyFileChanges(
                        existingPR.uuid,
                        organizationId,
                        ops,
                    );
            }

            // Reconcile `ourPatchBytes` with what actually landed, so it counts
            // only bytes that were truly persisted. A patch op that the bulk
            // write rejected (its opIndex is in the error result) never mixed
            // into the document, so it must be excluded from the retry-budget
            // math below — otherwise we'd hand ourselves a budget inflated by
            // exactly the failed bytes and re-write past the ceiling the
            // enforcement pass exists to keep (#1841).
            //
            // This applies ONLY to the initial write: a rejected INITIAL op
            // truly never contributed bytes. It deliberately does NOT apply
            // to retries — a rejected retry op leaves the (larger) patch the
            // initial write embedded still in the document and still ours, so
            // subtracting its bytes would understate our ownership (see below).
            const reconcileFailedPatchBytes = (
                errors: Array<{ opIndex: number }>,
                bytesByOpIndex: Map<number, number>,
            ) => {
                let failedPatchBytes = 0;
                for (const e of errors) {
                    failedPatchBytes += bytesByOpIndex.get(e.opIndex) ?? 0;
                }
                ourPatchBytes = Math.max(0, ourPatchBytes - failedPatchBytes);
            };

            reconcileFailedPatchBytes(bulkResult.errors, patchBytesByOpIndex);

            // A file whose addition was rejected is not on the document, so a
            // retry below could not write its patch. Left in the list it would
            // still take its share of the tightened budget and cut the patches
            // of the files that are there.
            const failedAddIds = new Set<string>();
            for (const e of bulkResult.errors) {
                const op = ops[e.opIndex];
                if (op?.kind === 'addFile') {
                    failedAddIds.add(op.file.id);
                }
            }
            if (failedAddIds.size > 0) {
                for (let i = patchUpdates.length - 1; i >= 0; i--) {
                    if (failedAddIds.has(patchUpdates[i].fileId)) {
                        patchUpdates.splice(i, 1);
                    }
                }
            }
            // Only the initial write carries suggestions; the retries below
            // rewrite patches alone.
            if (bulkResult.errors.length > 0) {
                onWriteErrors?.(bulkResult.errors.length);
            }

            // Enforce the aggregate embedded-diff ceiling against ground truth
            // *after* the write. The in-memory seed above comes from a read of
            // `existingPR.files` that can be stale — two syncs firing at once
            // each see the same "remaining" budget and can both spend it,
            // overshooting the cap even though each individual write looked
            // safe (#1841). So we re-read the real byte total server-side and,
            // if the document is over the cap, shrink and re-write only our
            // patch updates (bounded retries). Files we did not touch, and
            // patches added by a concurrent writer, are never rewritten.
            if (patchUpdates.length > 0) {
                const MAX_BUDGET_ENFORCEMENT_PASSES = 3;
                for (
                    let pass = 0;
                    pass < MAX_BUDGET_ENFORCEMENT_PASSES;
                    pass++
                ) {
                    let embeddedNow: number;
                    try {
                        embeddedNow =
                            await this.pullRequestsRepository.computeEmbeddedPatchBytes(
                                existingPR.uuid,
                                organizationId,
                            );
                    } catch (error) {
                        this.logger.warn({
                            message: `Skipped embedded-diff ceiling verification for PR#${pullRequest?.number}`,
                            context: PullRequestsService.name,
                            error,
                            metadata: {
                                pullRequestNumber: pullRequest?.number,
                                prUuid: existingPR.uuid,
                                organizationId,
                            },
                        });
                        break;
                    }

                    const overflow =
                        embeddedNow - MAX_TOTAL_EMBEDDED_PATCH_BYTES;
                    if (overflow <= 0) {
                        break; // under the cap — settled
                    }
                    if (ourPatchBytes <= 0) {
                        // The overflow is not ours to reclaim (a concurrent
                        // writer or a pre-existing oversized document). Log and
                        // leave it rather than thrash.
                        this.logger.warn({
                            message: `pullRequests doc for PR#${pullRequest?.number} is over the embedded-diff ceiling but this batch owns none of it`,
                            context: PullRequestsService.name,
                            metadata: {
                                pullRequestNumber: pullRequest?.number,
                                prUuid: existingPR.uuid,
                                embeddedPatchBytes: embeddedNow,
                                maxTotalPatchBytes:
                                    MAX_TOTAL_EMBEDDED_PATCH_BYTES,
                                organizationId,
                            },
                        });
                        break;
                    }

                    // Keep every embedded byte that is not ours; hand our
                    // patches the remainder. Always strictly shrinks because
                    // `embeddedNow > MAX` implies `tightened < ourPatchBytes`.
                    const tightened = Math.max(
                        0,
                        MAX_TOTAL_EMBEDDED_PATCH_BYTES -
                            (embeddedNow - ourPatchBytes),
                    );
                    if (tightened >= ourPatchBytes) {
                        break; // cannot make progress
                    }

                    const { updateOps, consumed } =
                        budgetPatchUpdates(tightened);
                    if (updateOps.length === 0) {
                        break;
                    }
                    ourPatchBytes = consumed;

                    this.logger.warn({
                        message: `Embedded-diff ceiling exceeded after write for PR#${pullRequest?.number}; retrying with a tighter budget`,
                        context: PullRequestsService.name,
                        metadata: {
                            pullRequestNumber: pullRequest?.number,
                            prUuid: existingPR.uuid,
                            embeddedPatchBytes: embeddedNow,
                            tightenedBudgetBytes: tightened,
                            organizationId,
                        },
                    });

                    const retryResult =
                        await this.pullRequestsRepository.bulkApplyFileChanges(
                            existingPR.uuid,
                            organizationId,
                            updateOps,
                        );
                    // Deliberately do NOT subtract the retry's rejected bytes
                    // from `ourPatchBytes`. A retry overwrites a patch that the
                    // initial write of this same batch already embedded — the
                    // larger original is still in the document and still ours.
                    // Subtracting the rejected retry bytes understates our
                    // ownership, shrinks `tightened` on the next pass, and if
                    // it reaches 0 the loop bails out at the `ourPatchBytes`
                    // guard with the doc still over the ceiling — a regression.
                    // `ourPatchBytes = consumed` above therefore stays as is;
                    // only the initial write reconciles failed ops (those truly
                    // never contributed bytes).
                    bulkResult = {
                        attempted: bulkResult.attempted + retryResult.attempted,
                        modified: bulkResult.modified + retryResult.modified,
                        errors: [...bulkResult.errors, ...retryResult.errors],
                    };
                }
            }

            if (bulkResult.errors.length > 0) {
                // Don't silently swallow — log every failure and
                // surface a single error so the caller sees it.
                // Totals are still recomputed below from ground
                // truth so the doc is left in a consistent state.
                this.logger.error({
                    message: `bulkApplyFileChanges had ${bulkResult.errors.length} write error(s) for PR#${pullRequest?.number}`,
                    context: PullRequestsService.name,
                    metadata: {
                        pullRequestNumber: pullRequest?.number,
                        prUuid: existingPR.uuid,
                        attempted: bulkResult.attempted,
                        modified: bulkResult.modified,
                        errorSample: bulkResult.errors.slice(0, 5),
                    },
                });
            }

            this.logger.log({
                message: `handleExistingPullRequest bulk-applied changes for PR#${pullRequest?.number}`,
                context: PullRequestsService.name,
                metadata: {
                    pullRequestNumber: pullRequest?.number,
                    repositoryName: repository?.name,
                    changedFilesCount: changedFiles?.length ?? 0,
                    bulkOpsCount: ops.length,
                    bulkAttempted: bulkResult.attempted,
                    bulkModified: bulkResult.modified,
                    bulkErrors: bulkResult.errors.length,
                    newFilesCount,
                    newSuggestionsCount: totalNewSuggestions,
                    duplicateChangedFiles,
                    skippedInvalidChangedFiles,
                    skippedInvalidExistingFiles,
                },
            });

            // Ground-truth totals from server-side aggregation —
            // never trust an in-memory projection here, because
            // partial chunk failures or concurrent writes from
            // another webhook could leave the projection wrong.
            // The totals sum the files' counts; with no file written they are
            // what is stored.
            const fileWritten = ops.some(
                (op) => op.kind === 'updateFile' || op.kind === 'addFile',
            );
            if (!fileWritten) {
                await this.repairStaleTotals(existingPR, {
                    organizationId,
                });
                return existingPR;
            }

            const { totalAdded, totalDeleted, totalChanges } =
                await this.pullRequestsRepository.computeFileTotals(
                    existingPR.uuid,
                    organizationId,
                );

            const updatedPr = await this.update(existingPR, {
                totalAdded,
                totalDeleted,
                totalChanges,
                updatedAt: new Date().toISOString(),
            });

            return updatedPr;
        } catch (error) {
            this.logger.log({
                message: `Failed to process existing pull request for PR#${pullRequest?.number}`,
                context: PullRequestsService.name,
                error: error,
                metadata: {
                    pullRequestNumber: pullRequest?.number,
                    repositoryName: repository?.name,
                    changedFilesCount: changedFiles?.length,
                },
            });
            return null;
        }
    }

    /**
     * A save that writes no file skips the totals step, so totals an earlier
     * save left stale (its totals step failed) are repaired here, writing
     * only when they differ. Never fails the save.
     */
    private async repairStaleTotals(
        existingPR: { uuid?: string; number?: number },
        organizationAndTeamData: Pick<
            OrganizationAndTeamData,
            'organizationId'
        >,
    ): Promise<void> {
        if (!existingPR?.uuid || !organizationAndTeamData?.organizationId) {
            return;
        }
        try {
            await this.pullRequestsRepository.refreshFileTotalsIfStale(
                existingPR.uuid,
                organizationAndTeamData.organizationId,
            );
        } catch (error) {
            this.logger.warn({
                message: `Could not refresh the totals of PR#${existingPR.number}`,
                context: PullRequestsService.name,
                error,
                metadata: {
                    organizationId: organizationAndTeamData.organizationId,
                },
            });
        }
    }

    async extractUser(
        data: any,
        organizationAndTeamData: OrganizationAndTeamData,
        platformType: PlatformType,
        prNumber: number,
    ): Promise<IPullRequestUser | null> {
        try {
            const rawEmail = data?.email ?? data?.uniqueName;

            /**
             *  used to extract data from bitbucket participants,
             *  so we can build the assignee array properly.
             */
            if (data?.role) {
                const usernameForLookup =
                    data?.login || data?.username || data?.nickname || '';
                // Only call getUserByUsername if we have a non-empty username
                const completeUser = usernameForLookup
                    ? await this.codeManagement.getUserByUsername(
                          {
                              organizationAndTeamData,
                              username: usernameForLookup,
                          },
                          platformType,
                      )
                    : null;

                return {
                    id: String(data?.user?.uuid?.replace(/[{}]/g, '') || ''),
                    username: data?.user?.nickname || '',
                    name: data?.user?.display_name || '',
                    email: completeUser?.email || null,
                };
            }

            if (!data?.email && !data?.uniqueName) {
                const usernameForLookup =
                    data?.login ||
                    data?.username ||
                    data?.nickname ||
                    data?.descriptor ||
                    '';
                // Only call getUserByUsername if we have a non-empty username
                const completeUser = usernameForLookup
                    ? await this.codeManagement.getUserByUsername(
                          {
                              organizationAndTeamData,
                              username: usernameForLookup,
                          },
                          platformType,
                      )
                    : null;

                return {
                    id: String(data?.id || data?.uuid || ''),
                    username:
                        data?.login ||
                        data?.username ||
                        data?.nickname ||
                        completeUser?.principalName ||
                        '',
                    name: this.extractUserName(data, completeUser),
                    email:
                        completeUser?.email ||
                        completeUser?.mailAddress ||
                        null,
                };
            }

            // Gitlab returns [REDACTED] instead of a valid email, so we can search for it by name.
            if (!this.isValidEmail(rawEmail)) {
                const completeUser =
                    await this.codeManagement.getUserByEmailOrName(
                        {
                            userName: data?.name || '',
                            organizationAndTeamData,
                        },
                        platformType,
                    );

                // Found no one (the host may refuse the credential): keep
                // the author the webhook names.
                if (!completeUser) {
                    return {
                        id: String(data?.id ?? ''),
                        username: data?.username || data?.login || '',
                        name: data?.name || '',
                        email: null,
                    };
                }

                return {
                    id: String(completeUser.id),
                    username:
                        completeUser?.login ||
                        completeUser?.username ||
                        completeUser?.nickname ||
                        '',
                    name:
                        completeUser?.name ||
                        completeUser?.actor?.display_name ||
                        '',
                    email: completeUser?.email || null,
                };
            }

            return {
                id: String(data?.id || data?.uuid || ''),
                username:
                    data?.login ||
                    data?.username ||
                    data?.nickname ||
                    data?.uniqueName ||
                    '',
                name: data?.actor?.display_name || data?.displayName || '',
                email: this.isValidEmail(rawEmail) ? rawEmail : null,
            };
        } catch (error) {
            this.logger.log({
                message: `Failed to extract user for PR#${prNumber}`,
                context: PullRequestsService.name,
                error: error,
                metadata: {
                    pullRequestNumber: prNumber,
                    organizationAndTeamData,
                },
            });
            return null;
        }
    }

    async extractUsers(
        data: any,
        organizationAndTeamData: OrganizationAndTeamData,
        platformType: PlatformType,
        prNumber: number,
    ): Promise<Array<IPullRequestUser>> {
        try {
            if (!data || !data.length) {
                return [];
            }

            if (data) {
                // Use Promise.all to handle the asynchronous extractUser calls
                // If were dealing with the participants array remove any object that is not an active participant
                return Promise.all(
                    data.map(async (user: any) => {
                        if (user.role && user.role != 'PARTICIPANT') {
                            return;
                        }
                        return this.extractUser(
                            user,
                            organizationAndTeamData,
                            platformType,
                            prNumber,
                        );
                    }),
                ).then((results) =>
                    results.filter((user) => user != undefined),
                );
            }
        } catch (error) {
            this.logger.log({
                message: `Failed to extract users for PR#${prNumber}`,
                context: PullRequestsService.name,
                error: error,
                metadata: {
                    pullRequestNumber: prNumber,
                    organizationAndTeamData,
                },
            });
            return [];
        }
    }

    /**
     * Pre-flight: batch-fetch user data for all candidate user inputs
     * (author + reviewers + assignees) via the platform's batch API
     * (GitHub GraphQL today) and warm the `getUserByUsername` Redis
     * cache. The per-user extractUser/extractUsers calls that follow
     * then hit cache instead of fanning out N parallel REST round-trips.
     *
     * Opportunistic: silent no-op for non-GitHub platforms (the
     * CodeManagementService wrapper returns null) and on any batch
     * failure. The fallback path — per-user REST via extractUser — is
     * always available.
     */
    private async prefetchUsersForExtraction(
        inputs: Array<any | undefined>,
        organizationAndTeamData: OrganizationAndTeamData,
        platformType: PlatformType,
    ): Promise<void> {
        try {
            const usernames = new Set<string>();

            // Mirror the discriminator from extractUser: only users
            // whose branch would call `getUserByUsername` are worth
            // pre-fetching. Users with a valid email skip the lookup
            // entirely and would just add noise to the batch.
            const visit = (data: any) => {
                if (!data) return;
                const needsLookup =
                    data?.role || (!data?.email && !data?.uniqueName);
                if (!needsLookup) return;

                const login =
                    data?.login ||
                    data?.username ||
                    data?.nickname ||
                    data?.descriptor ||
                    '';
                if (typeof login === 'string' && login.length > 0) {
                    usernames.add(login);
                }
            };

            for (const input of inputs) {
                if (!input) continue;
                if (Array.isArray(input)) {
                    for (const u of input) visit(u);
                } else {
                    visit(input);
                }
            }

            if (usernames.size === 0) return;

            await this.codeManagement.getUsersByUsername(
                {
                    organizationAndTeamData,
                    usernames: Array.from(usernames),
                },
                platformType,
            );
        } catch (err) {
            this.logger.warn({
                message:
                    'User batch prefetch failed — falling back to per-user enrichment',
                context: PullRequestsService.name,
                error: err,
                metadata: { organizationAndTeamData, platformType },
            });
        }
    }

    private isValidEmail(email?: string): boolean {
        if (!email) {
            return false;
        }

        const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
        return emailRegex.test(email);
    }

    private extractBaseBranchRef(pullRequest: any): string {
        return (
            pullRequest?.base?.ref ||
            pullRequest?.target_branch ||
            pullRequest?.destination?.branch ||
            ''
        );
    }

    private extractMergedStatus(pullRequest: any): boolean {
        return (
            pullRequest?.merged === true ||
            pullRequest?.state === 'merged' ||
            pullRequest?.state === 'MERGED' ||
            pullRequest?.action === 'merge' ||
            // Azure: a completed PR is a merged one.
            pullRequest?.status === 'completed' ||
            // GitHub sends only `closed`; the merge is in `merged_at`.
            !!pullRequest?.merged_at
        );
    }

    private extractHeadBranchRef(pullRequest: any): string {
        return (
            pullRequest?.head?.ref ||
            pullRequest?.source_branch ||
            pullRequest?.source?.branch ||
            ''
        );
    }

    private extractOpenedAt(pullRequest: any): string {
        return (
            pullRequest?.created_at ||
            pullRequest?.created_on ||
            pullRequest?.creationDate ||
            ''
        );
    }

    /**
     * When the event says the PR closed: its close date, or GitLab's update
     * time on a close or merge. Empty for an event that only touched a
     * closed PR.
     */
    private ownCloseDate(pullRequest: any): string {
        return (
            pullRequest?.closed_at ||
            asIsoDate(pullRequest?.closedDate) ||
            pullRequest?.merged_at ||
            (['close', 'merge'].includes(pullRequest?.action)
                ? pullRequest?.updated_at || ''
                : '')
        );
    }

    private extractClosedAt(pullRequest: any): string {
        const closedStatus = [
            'MERGED',
            'DECLINED',
            'SUPERSEDED',
            'merge',
            'merged',
            'close',
        ];

        // bitbucket && gitlab
        if (
            closedStatus.includes(pullRequest?.state) ||
            closedStatus.includes(pullRequest?.action)
        ) {
            return (
                pullRequest?.updated_at ||
                pullRequest?.updated_on ||
                // Bitbucket Data Center: epoch milliseconds.
                asIsoDate(pullRequest?.closedDate) ||
                asIsoDate(pullRequest?.updatedDate) ||
                ''
            );
        }

        return (
            pullRequest.closed_at ||
            asIsoDate(pullRequest.closedDate) ||
            pullRequest.merged_at ||
            ''
        );
    }

    private extractRepoFullName(pullRequest: any): string {
        return (
            pullRequest?.repository?.full_name ||
            pullRequest?.repository?.path_with_namespace ||
            pullRequest?.base?.repo?.fullName ||
            pullRequest?.target?.path_with_namespace ||
            pullRequest?.destination?.repository?.full_name ||
            ''
        );
    }

    private generateTotalFileMetrics(files: Array<IFile>) {
        if (!files || !files.length) {
            return {
                totalAdded: 0,
                totalDeleted: 0,
                totalChanges: 0,
            };
        }

        const totalAdded = files.reduce(
            (acc, file) => acc + (file.added ?? 0),
            0,
        );
        const totalDeleted = files.reduce(
            (acc, file) => acc + (file.deleted ?? 0),
            0,
        );
        const totalChanges = files.reduce(
            (acc, file) => acc + (file.changes ?? 0),
            0,
        );

        return {
            totalAdded,
            totalDeleted,
            totalChanges,
        };
    }

    private async getUsers(
        organizationAndTeamData: OrganizationAndTeamData,
        userIds: Array<string>,
    ) {
        const foundUsers = await Promise.all(
            userIds.map(async (id) => {
                const foundUser = await this.codeManagement.getUserById({
                    organizationAndTeamData,
                    userId: id,
                });
                return foundUser
                    ? {
                          id: String(foundUser.id),
                          username: foundUser.username,
                          name: foundUser.name,
                      }
                    : null;
            }),
        );

        return foundUsers.filter((user) => user !== null);
    }

    private extractUserName(
        data: any | null | undefined,
        completeUser: any,
    ): string {
        return (
            data?.name ||
            data?.display_name ||
            data?.displayName ||
            completeUser?.name ||
            completeUser?.display_name ||
            completeUser?.displayName ||
            ''
        );
    }

    //#endregion
}
