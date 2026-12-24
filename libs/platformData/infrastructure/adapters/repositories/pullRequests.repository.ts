import pLimit from 'p-limit';
import type {
    SuggestionWrite,
    UpdateSuggestionOptions,
    KodyChangeRequestFinding,
    KodyChangeRequestRecord,
} from '@libs/platformData/domain/pullRequests/interfaces/pullRequests.interface';
import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import * as crypto from 'crypto';
import { Model } from 'mongoose';
import mongoose from 'mongoose';
import {
    KODY_CHANGE_REQUEST_INDEX,
    OPEN_PULL_REQUESTS_INDEX,
    PULL_REQUEST_TITLE_INDEX,
    PullRequestsModel,
} from './schemas/pullRequests.model';

import {
    mapSimpleModelsToEntities,
    mapSimpleModelToEntity,
} from '@libs/core/infrastructure/repositories/mappers';
import { OrganizationAndTeamData } from '@libs/core/infrastructure/config/types/general/organizationAndTeamData';
import { Repository } from '@libs/core/infrastructure/config/types/general/codeReview.type';
import { PullRequestState } from '@libs/core/domain/enums';
import {
    BulkApplyError,
    BulkApplyResult,
    FileBulkOp,
    IPullRequestsRepository,
    OpenPullRequestToReconcile,
    StoredPullRequestLifecycle,
} from '@libs/platformData/domain/pullRequests/contracts/pullRequests.repository';
import {
    IApprovalReasonDeliveryFailure,
    ApprovalReasonDeliveryGuard,
    IFile,
    IPullRequests,
    IPullRequestUserMapping,
    IPullRequestWithDeliveredSuggestions,
    IPullRequestWithKodyChangeRequest,
    ISuggestion,
    ISuggestionByPR,
    SuggestionCountsBySeverity,
} from '@libs/platformData/domain/pullRequests/interfaces/pullRequests.interface';
import { PullRequestsEntity } from '@libs/platformData/domain/pullRequests/entities/pullRequests.entity';
import { DeliveryStatus } from '@libs/platformData/domain/pullRequests/enums/deliveryStatus.enum';
import { ImplementationStatus } from '@libs/platformData/domain/pullRequests/enums/implementationStatus.enum';
import { clampPatchForPersistWithFlag } from '@libs/platformData/domain/pullRequests/utils/diff-budget';
import { UNRESOLVED_RANK_BONUS } from '@libs/platformData/domain/pullRequests/deep-link-rank';
import { ANALYTICS_READ_PREFERENCE } from '@libs/core/infrastructure/database/mongo/read-preference';
import type {
    CustomAgentFindingsScope,
    CustomAgentSuggestionRow,
    UnfollowedCitationRow,
} from '@libs/platformData/domain/pullRequests/interfaces/custom-agent-findings.interface';
import {
    customAgentScopeMatch,
    suggestionRowsPipeline,
    unfollowedCitationsPipeline,
} from './custom-agent-findings.pipelines';
import {
    MONGO_LONG_QUERY_MAX_TIME_MS,
    MONGO_QUERY_MAX_TIME_MS,
} from '@libs/core/infrastructure/database/mongo/query-timeout';

// Bounds findSuggestionsByPRAndFilenames / findPrLevelSuggestionsByPR in the
// aggregation itself, instead of fetching a whole PR's suggestion history and
// discarding most of it in JS.
const PER_FILE_HISTORY_LIMIT = 5;

/**
 * mongod's answer to a `hint` naming an index the collection does not have
 * ("hint provided does not correspond to an existing index", code 2).
 */
function isUnknownIndexHint(error: unknown): boolean {
    const message = (error as { message?: string } | null)?.message ?? '';
    return /hint provided does not correspond to an existing index/i.test(
        message,
    );
}

/**
 * The (repository, number) pairs grouped by repository. One read per
 * repository with `number: { $in }` fetches exactly the pairs asked on the
 * unique (number, repository.id, organizationId) index. `$in` on both keys
 * admits the whole numbers x repositories cross product, and PR numbers repeat
 * across repositories; one `$or` branch per pair is the shape that hit
 * maxIndexedOrSolutionsReached (prod: 98s avg, 155s max).
 */
function numbersByRepository(
    pairs: Array<{ repositoryId: string; number: number }>,
): Array<[string, number[]]> {
    const groups = new Map<string, Set<number>>();
    for (const { repositoryId, number } of pairs) {
        const key = String(repositoryId);
        if (!groups.has(key)) groups.set(key, new Set());
        groups.get(key)!.add(number);
    }
    // At most 100 numbers per read, so one read stays bounded however many
    // PRs of a repository are asked for.
    const reads: Array<[string, number[]]> = [];
    for (const [repositoryId, numbers] of groups) {
        const list = [...numbers];
        for (let i = 0; i < list.length; i += 100) {
            reads.push([repositoryId, list.slice(i, i + 100)]);
        }
    }
    return reads;
}

/**
 * Reads per repository in flight at once, for one dashboard call. The approval
 * cron reads one at a time: it already runs teams side by side, and its reads
 * go to the primary.
 */
const PAIR_READ_CONCURRENCY = 5;

/**
 * Runs one read per (repository, numbers) entry, a few at a time, and returns
 * their results in entry order.
 */
async function readEachRepository<T>(
    reads: Array<[string, number[]]>,
    read: (repositoryId: string, numbers: number[]) => Promise<T[]>,
    concurrency = PAIR_READ_CONCURRENCY,
): Promise<T[]> {
    const limit = pLimit(concurrency);
    // A failed read fails the call: the queued reads would only add load to a
    // cluster that is already failing, so none starts after one fails.
    let failed = false;
    try {
        const results = await Promise.all(
            reads.map(([repositoryId, numbers]) =>
                limit(async () => {
                    if (failed) return [];
                    try {
                        return await read(repositoryId, numbers);
                    } catch (error) {
                        failed = true;
                        throw error;
                    }
                }),
            ),
        );
        return results.flat();
    } catch (error) {
        limit.clearQueue();
        throw error;
    }
}

/** A pull request that is neither merged nor closed. */
const OPEN_PULL_REQUEST_MATCH = {
    merged: { $ne: true },
    status: { $nin: ['closed'] },
} as const;

/** The part of a mongoose query `withIndexHint` drives. */
type HintableQuery<T> = {
    hint(indexName: string): HintableQuery<T>;
    maxTimeMS(ms: number): { exec(): Promise<T> };
};

/**
 * Conditions on a stored suggestion (under `prefix`, e.g. an array filter
 * identifier) that hold only while it is in the state a write was decided
 * from. Fixed locations only grow, so a size equal to the one read means
 * none were added since; 0 also matches none stored. `implementationCheck:
 * null` matches a record stored as null or not stored at all.
 */
function suggestionGuard(
    prefix: string,
    guard: { locationsSize?: number; recordIsNull?: boolean },
): Record<string, unknown> {
    const locations = `${prefix}implementationCheck.implementedLocations`;
    const size = guard.locationsSize;
    return {
        ...(size === undefined
            ? {}
            : size > 0
              ? { [locations]: { $size: size } }
              : {
                    $or: [
                        { [locations]: { $size: 0 } },
                        { [locations]: { $exists: false } },
                    ],
                }),
        ...(guard.recordIsNull
            ? { [`${prefix}implementationCheck`]: null }
            : {}),
    };
}

@Injectable()
export class PullRequestsRepository implements IPullRequestsRepository {
    constructor(
        @InjectModel(PullRequestsModel.name)
        private readonly pullRequestsModel: Model<PullRequestsModel>,
    ) {}

    /** The raw collection, for this repository's own reads only. */
    private getNativeCollection() {
        return this.pullRequestsModel.db.collection('pullRequests');
    }

    async findSuggestionCommentId(scope: {
        organizationId: string;
        repositoryId: string;
        prNumber: number;
        suggestionId: string;
    }): Promise<number | null> {
        const pr = (await this.getNativeCollection().findOne(
            {
                'number': scope.prNumber,
                'organizationId': scope.organizationId,
                'repository.id': scope.repositoryId,
                'files.suggestions.id': scope.suggestionId,
            },
            {
                projection: {
                    '_id': 0,
                    'files.suggestions.id': 1,
                    'files.suggestions.comment.id': 1,
                },
            },
        )) as {
            files?: Array<{
                suggestions?: Array<{ id?: string; comment?: { id?: number } }>;
            }>;
        } | null;
        const commentId = pr?.files
            ?.flatMap((f) => f.suggestions ?? [])
            .find((s) => s.id === scope.suggestionId)?.comment?.id;
        return typeof commentId === 'number' && Number.isSafeInteger(commentId)
            ? commentId
            : null;
    }

    async findCustomAgentSuggestionRows(
        scope: CustomAgentFindingsScope,
    ): Promise<CustomAgentSuggestionRow[]> {
        const match = customAgentScopeMatch(scope);
        const [fileRows, prLevelRows] = await Promise.all([
            this.aggregateAnalytics<CustomAgentSuggestionRow>(
                suggestionRowsPipeline(match, 'files.suggestions'),
            ),
            this.aggregateAnalytics<CustomAgentSuggestionRow>(
                suggestionRowsPipeline(match, 'prLevelSuggestions'),
            ),
        ]);
        return [...fileRows, ...prLevelRows];
    }

    findUnfollowedCustomAgentCitations(
        scope: CustomAgentFindingsScope,
    ): Promise<UnfollowedCitationRow[]> {
        return this.aggregateAnalytics<UnfollowedCitationRow>(
            unfollowedCitationsPipeline(customAgentScopeMatch(scope)),
        );
    }

    /** An analytics aggregation: on the analytics member, bounded, spilling to disk. */
    private aggregateAnalytics<T>(pipeline: object[]): Promise<T[]> {
        return this.getNativeCollection()
            .aggregate<T>(pipeline, {
                allowDiskUse: true,
                readPreference: ANALYTICS_READ_PREFERENCE,
                maxTimeMS: MONGO_QUERY_MAX_TIME_MS,
            })
            .toArray();
    }

    async setApprovalReasonDeliveryFailure(
        organizationId: string,
        repositoryId: string,
        prNumber: number,
        failure: IApprovalReasonDeliveryFailure | null,
        guard?: ApprovalReasonDeliveryGuard,
    ): Promise<boolean> {
        // A repair belongs to the original attempt. Advancing its watermark
        // to the repair time could suppress a newer publication still in flight.
        const eventAt =
            guard?.expectedFailure?.occurredAt ??
            failure?.occurredAt ??
            guard?.notAfter ??
            new Date().toISOString();
        const expected = guard?.expectedFailure;
        const result = await this.pullRequestsModel.updateOne(
            {
                organizationId,
                'repository.id': repositoryId,
                'number': prNumber,
                '$and': [
                    {
                        $or: [
                            {
                                approvalReasonDeliveryUpdatedAt: {
                                    $exists: false,
                                },
                            },
                            {
                                approvalReasonDeliveryUpdatedAt: {
                                    $lte: eventAt,
                                },
                            },
                        ],
                    },
                    {
                        $or: [
                            { approvalReasonDeliveryFailure: null },
                            {
                                'approvalReasonDeliveryFailure.occurredAt': {
                                    $exists: false,
                                },
                            },
                            {
                                'approvalReasonDeliveryFailure.occurredAt': {
                                    $lte: eventAt,
                                },
                            },
                        ],
                    },
                ],
                ...(expected
                    ? Object.fromEntries(
                          Object.entries(expected)
                              .filter(([, value]) => value !== undefined)
                              .map(([key, value]) => [
                                  `approvalReasonDeliveryFailure.${key}`,
                                  value,
                              ]),
                      )
                    : {}),
            },
            {
                $set: {
                    approvalReasonDeliveryFailure: failure,
                    approvalReasonDeliveryUpdatedAt: eventAt,
                },
            },
        );
        return result.matchedCount > 0;
    }

    async recordKodyChangeRequest(
        organizationId: string,
        repositoryId: string,
        prNumber: number,
        request: KodyChangeRequestRecord,
    ): Promise<boolean> {
        const result = await this.pullRequestsModel.updateOne(
            {
                organizationId,
                'repository.id': repositoryId,
                'number': prNumber,
            },
            {
                $set: { 'kodyChangeRequest.requestedAt': request.requestedAt },
                $addToSet: {
                    'kodyChangeRequest.commentIds': {
                        $each: request.commentIds,
                    },
                    'kodyChangeRequest.suggestionIds': {
                        $each: request.suggestionIds,
                    },
                    'kodyChangeRequest.findingComments': {
                        $each: request.findingComments,
                    },
                },
            },
        );
        return result.matchedCount > 0;
    }

    async addKodyChangeRequestSummary(
        organizationId: string,
        repositoryId: string,
        prNumber: number,
        requestedAt: string,
        summaryCommentId: string,
    ): Promise<boolean> {
        const result = await this.pullRequestsModel.updateOne(
            {
                organizationId,
                'repository.id': repositoryId,
                'number': prNumber,
                'kodyChangeRequest.requestedAt': requestedAt,
            },
            {
                $addToSet: {
                    'kodyChangeRequest.summaryCommentIds': summaryCommentId,
                },
            },
        );
        return result.matchedCount > 0;
    }

    async clearKodyChangeRequest(
        organizationId: string,
        repositoryId: string,
        prNumber: number,
        requestedAt: string,
    ): Promise<boolean> {
        const result = await this.pullRequestsModel.updateOne(
            {
                organizationId,
                'repository.id': repositoryId,
                'number': prNumber,
                'kodyChangeRequest.requestedAt': requestedAt,
            },
            // Unset, not null: the partial index and the list below key on
            // the field existing.
            { $unset: { kodyChangeRequest: '' } },
        );
        return result.modifiedCount > 0;
    }

    async findOpenPullRequestsToReconcile(
        organizationId: string,
        repositoryIds: string[],
        checkedBefore: Date,
        limit: number,
    ): Promise<OpenPullRequestToReconcile[]> {
        if (!repositoryIds.length || limit <= 0) {
            return [];
        }

        // The open-PR index reaches the organization's open slice; the rest
        // filters and sorts that slice, which is small.
        const rows = await this.withIndexHint(OPEN_PULL_REQUESTS_INDEX, () =>
            this.pullRequestsModel
                .find(
                    {
                        organizationId,
                        ...OPEN_PULL_REQUEST_MATCH,
                        'repository.id': { $in: repositoryIds },
                        '$or': [
                            { stateCheckedAt: { $exists: false } },
                            { stateCheckedAt: null },
                            { stateCheckedAt: { $lt: checkedBefore } },
                        ],
                    },
                    {
                        '_id': 0,
                        'number': 1,
                        'repository.id': 1,
                        'updatedAt': 1,
                    },
                )
                .sort({ stateCheckedAt: 1 })
                .limit(limit)
                .lean(),
        );

        return rows
            .filter((row: any) => row?.number != null && row?.repository?.id)
            .map((row: any) => ({
                number: row.number as number,
                repositoryId: String(row.repository.id),
                ...(row.updatedAt instanceof Date && {
                    observedUpdatedAt: row.updatedAt,
                }),
            }));
    }

    async closeReconciledPullRequest(
        organizationId: string,
        repositoryId: string,
        prNumber: number,
        state: {
            merged: boolean;
            closedAt: string;
            checkedAt: Date;
            observedUpdatedAt?: Date;
        },
    ): Promise<boolean> {
        // Matching open and unchanged since read: a close a webhook stored
        // meanwhile stays as it is, and so does a reopen stored after the
        // provider answered. `updatedAt` moves, so readers that follow it
        // (the analytics ingestion) see the close.
        const result = await this.pullRequestsModel.updateOne(
            {
                organizationId,
                'repository.id': repositoryId,
                'number': prNumber,
                ...OPEN_PULL_REQUEST_MATCH,
                ...(state.observedUpdatedAt && {
                    updatedAt: state.observedUpdatedAt,
                }),
            },
            {
                $set: {
                    status: PullRequestState.CLOSED,
                    merged: state.merged,
                    closedAt: state.closedAt,
                    stateCheckedAt: state.checkedAt,
                },
            },
        );
        return result.modifiedCount > 0;
    }

    async markPullRequestStateChecked(
        organizationId: string,
        repositoryId: string,
        prNumbers: number[],
        checkedAt: Date,
    ): Promise<void> {
        if (!prNumbers.length) {
            return;
        }
        // Nothing about the PR changed: `updatedAt` stays, or every check
        // would send the PR through the analytics ingestion again.
        await this.pullRequestsModel.updateMany(
            {
                organizationId,
                'repository.id': repositoryId,
                'number': { $in: prNumbers },
            },
            { $set: { stateCheckedAt: checkedAt } },
            { timestamps: false },
        );
    }

    async hasOpenKodyChangeRequest(
        organizationId: string,
        repositoryId: string,
        prNumber: number,
        requestedAt: string,
    ): Promise<boolean> {
        const found = await this.pullRequestsModel.exists({
            organizationId,
            'repository.id': repositoryId,
            'number': prNumber,
            'status': PullRequestState.OPENED,
            'kodyChangeRequest.requestedAt': requestedAt,
        });
        return found !== null;
    }

    async findOpenPullRequestsWithKodyChangeRequest(
        organizationId: string,
    ): Promise<IPullRequestWithKodyChangeRequest[]> {
        return this.withIndexHint(KODY_CHANGE_REQUEST_INDEX, () =>
            this.pullRequestsModel
                .find(
                    {
                        organizationId,
                        'kodyChangeRequest.requestedAt': { $exists: true },
                        'status': PullRequestState.OPENED,
                    },
                    {
                        '_id': 0,
                        'number': 1,
                        'provider': 1,
                        'repository.id': 1,
                        'repository.name': 1,
                        'kodyChangeRequest': 1,
                    },
                )
                .lean<IPullRequestWithKodyChangeRequest[]>(),
        );
    }

    async findKodyChangeRequestFindings(
        organizationId: string,
        repositoryId: string,
        prNumber: number,
        suggestionIds: string[],
    ): Promise<KodyChangeRequestFinding[]> {
        if (!suggestionIds.length) return [];
        return this.pullRequestsModel
            .aggregate<KodyChangeRequestFinding>([
                {
                    $match: {
                        organizationId,
                        'repository.id': repositoryId,
                        'number': prNumber,
                    },
                },
                { $unwind: '$files' },
                { $unwind: '$files.suggestions' },
                { $match: { 'files.suggestions.id': { $in: suggestionIds } } },
                {
                    $project: {
                        _id: 0,
                        suggestionId: '$files.suggestions.id',
                        commentId: {
                            $toString: '$files.suggestions.comment.id',
                        },
                        implementationStatus:
                            '$files.suggestions.implementationStatus',
                    },
                },
            ])
            .option({ maxTimeMS: MONGO_QUERY_MAX_TIME_MS })
            .exec();
    }

    //#region Create
    async create(
        suggestion: Omit<IPullRequests, 'uuid'>,
    ): Promise<PullRequestsEntity> {
        const saved = await this.pullRequestsModel.create(suggestion as any);
        return mapSimpleModelToEntity(saved, PullRequestsEntity);
    }
    //#endregion

    //#region Get/Find
    async findById(uuid: string): Promise<PullRequestsEntity | null> {
        const doc = await this.pullRequestsModel
            .findOne({ uuid })
            .lean()
            .exec();
        return doc ? mapSimpleModelToEntity(doc, PullRequestsEntity) : null;
    }

    async findOne(
        filter?: Partial<IPullRequests>,
        projection?: Record<string, 0 | 1>,
    ): Promise<PullRequestsEntity | null> {
        const doc = await this.pullRequestsModel
            .findOne(filter as any, projection)
            .lean()
            .exec();
        return doc ? mapSimpleModelToEntity(doc, PullRequestsEntity) : null;
    }

    async find(filter?: Partial<IPullRequests>): Promise<PullRequestsEntity[]> {
        const docs = await this.pullRequestsModel
            .find(filter as any)
            .lean()
            .exec();
        return mapSimpleModelsToEntities(docs, PullRequestsEntity);
    }

    async findPRNumbersByTitleAndOrganization(
        title: string,
        organizationId: string,
        repositoryIds?: string[],
    ): Promise<Array<{ number: number; repositoryId: string }>> {
        // The title is user input from the PR list search box: match it as
        // literal text. Unescaped, `fix(api` throws, `.*` matches everything
        // and a crafted pattern can backtrack for the whole maxTimeMS budget.
        const literal = title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const filter: any = {
            organizationId,
            title: { $regex: literal, $options: 'i' },
        };

        if (repositoryIds?.length) {
            filter['repository.id'] = { $in: repositoryIds };
        }

        // The title lives in no other index, so this used to fetch every PR
        // document of the organization — files and patches included — to test
        // its title, once per search. The title index holds every field the
        // query reads, so with `_id` projected out the documents are never
        // loaded. Hinted: the planner prefers an index that leads with the
        // repository, which brings the fetch back.
        const results = await this.withIndexHint(PULL_REQUEST_TITLE_INDEX, () =>
            this.pullRequestsModel
                .find(filter, {
                    'number': 1,
                    'repository.id': 1,
                    '_id': 0,
                })
                .lean(),
        );

        return results.map((doc: any) => ({
            number: doc.number,
            repositoryId: doc.repository?.id || '',
        }));
    }

    // Cap on PR numbers returned for a repository scope. Feeds a Mongo `$in`
    // in the Token Usage read, so an unbounded list would risk a huge query /
    // BSON-size blowup. The newest PRs (most likely to have usage in the
    // window) are kept. Backed by the compound index on
    // {organizationId, 'repository.id', createdAt, number} (pullRequests.model).
    static readonly REPO_PR_NUMBERS_CAP = 10_000;

    async findNumbersByRepositoryId(
        organizationId: string,
        repositoryId: string,
        until?: Date,
    ): Promise<number[]> {
        const filter: any = {
            organizationId,
            'repository.id': repositoryId,
        };
        // No lower bound on purpose: reviews can run on PRs opened long
        // before the queried window (re-reviews), so bounding by createdAt
        // would silently drop their usage. The upper bound is safe — a PR
        // created after the window can't have spans inside it.
        if (until) filter.createdAt = { $lte: until };

        const results = await this.pullRequestsModel
            .find(filter, { number: 1 })
            .sort({ createdAt: -1 })
            .limit(PullRequestsRepository.REPO_PR_NUMBERS_CAP)
            .lean()
            .exec();

        return results.map((doc) => doc.number);
    }

    async findByNumberAndRepositoryName(
        pullRequestNumber: number,
        repositoryName: string,
        organizationAndTeamData: OrganizationAndTeamData,
        projection?: Record<string, 0 | 1>,
    ): Promise<PullRequestsEntity | null> {
        const pullRequest = await this.pullRequestsModel
            .findOne(
                {
                    'number': pullRequestNumber,
                    'repository.name': repositoryName,
                    'organizationId': organizationAndTeamData.organizationId,
                },
                projection,
            )
            .lean();

        return pullRequest
            ? mapSimpleModelToEntity(pullRequest, PullRequestsEntity)
            : null;
    }

    async findByNumberAndRepositoryId(
        pullRequestNumber: number,
        repositoryId: string,
        organizationAndTeamData: OrganizationAndTeamData,
        projection?: Record<string, 0 | 1>,
    ): Promise<PullRequestsEntity | null> {
        const pullRequest = await this.pullRequestsModel
            .findOne(
                {
                    'number': pullRequestNumber,
                    'repository.id': repositoryId,
                    'organizationId': organizationAndTeamData.organizationId,
                },
                projection,
            )
            .lean();

        return pullRequest
            ? mapSimpleModelToEntity(pullRequest, PullRequestsEntity)
            : null;
    }

    async findByNumberAndRepositoryIdOptimized(
        pullRequestNumber: number,
        repositoryId: string,
        organizationAndTeamData: OrganizationAndTeamData,
    ): Promise<PullRequestsEntity | null> {
        // Use projection to exclude heavy fields (files.suggestions details)
        const pullRequest = await this.pullRequestsModel
            .findOne(
                {
                    'number': pullRequestNumber,
                    'repository.id': repositoryId,
                    'organizationId': organizationAndTeamData.organizationId,
                },
                {
                    // Exclude suggestion content but keep count
                    'files.suggestions.existingCode': 0,
                    'files.suggestions.improvedCode': 0,
                    'files.suggestions.suggestionContent': 0,
                    'files.suggestions.fullExplanation': 0,
                    'files.suggestions.llmPrompt': 0,
                    'commits': 0,
                    'prLevelSuggestions': 0,
                },
            )
            .lean();

        return pullRequest
            ? mapSimpleModelToEntity(pullRequest, PullRequestsEntity)
            : null;
    }

    async findManyByNumbersAndRepositoryIds(
        criteria: Array<{
            number: number;
            repositoryId: string;
        }>,
        organizationId: string,
    ): Promise<PullRequestsEntity[]> {
        if (!criteria.length) {
            return [];
        }

        // One read per repository: see numbersByRepository.
        const pullRequests = await readEachRepository(
            numbersByRepository(criteria),
            (repositoryId, numbers) =>
                this.pullRequestsModel
                    .find(
                        {
                            organizationId,
                            'number': { $in: numbers },
                            'repository.id': repositoryId,
                        },
                        {
                            // PERF: Exclude heavy fields - suggestion counts come from aggregation
                            // This reduces data transfer from ~3MB to ~50KB per batch
                            files: 0,
                            commits: 0,
                            prLevelSuggestions: 0,
                        },
                    )
                    .lean()
                    .maxTimeMS(MONGO_QUERY_MAX_TIME_MS)
                    .exec(),
        );

        return mapSimpleModelsToEntities(pullRequests, PullRequestsEntity);
    }

    /**
     * PERF: Batch fetch PRs by organization and PR numbers only.
     * Used for token usage by developer queries where repositoryId is not available.
     * Returns only fields needed for developer mapping (number, user, organizationId).
     */
    async findManyByNumbers(
        prNumbers: number[],
        organizationId: string,
    ): Promise<IPullRequestUserMapping[]> {
        if (!prNumbers.length) {
            return [];
        }

        const pullRequests = await this.pullRequestsModel
            .find(
                {
                    organizationId,
                    number: { $in: prNumbers },
                },
                {
                    // Only fetch fields needed for developer mapping
                    number: 1,
                    user: 1,
                    organizationId: 1,
                },
            )
            .maxTimeMS(MONGO_QUERY_MAX_TIME_MS)
            .lean()
            .exec();

        return pullRequests.map((pr) => ({
            number: pr.number,
            user: pr.user,
            organizationId: pr.organizationId,
        }));
    }

    /**
     * PERF: Aggregation query that counts suggestions directly in MongoDB.
     *
     * Instead of transferring ~180k suggestion objects to count SENT vs NOT_SENT,
     * this performs the counting in MongoDB and returns only the totals.
     *
     * Performance improvement:
     * - Before: ~3MB of BSON data per batch of 30 PRs
     * - After: ~1KB of data (just counts)
     *
     * @returns Map keyed by `${repositoryId}_${prNumber}` with counts
     */
    // Counts SENT suggestions of a given severity, tolerant of legacy docs that
    // stored severity capitalized. Used inside the $group of the counts pipeline.
    private sumSentBySeverity(severity: string) {
        return {
            $sum: {
                $cond: [
                    {
                        $and: [
                            {
                                $eq: [
                                    '$files.suggestions.deliveryStatus',
                                    DeliveryStatus.SENT,
                                ],
                            },
                            {
                                $eq: [
                                    {
                                        $toLower: {
                                            $ifNull: [
                                                '$files.suggestions.severity',
                                                '',
                                            ],
                                        },
                                    },
                                    severity,
                                ],
                            },
                        ],
                    },
                    1,
                    0,
                ],
            },
        };
    }

    // A delivered (sent) suggestion is "unresolved" when the author hasn't
    // implemented it: implementationStatus ≠ 'implemented'. A missing field
    // (legacy docs) compares ≠ 'implemented' → counted as unresolved, matching
    // countDeliveredPullRequests' `$ne` semantics so the list and the card agree.
    private unresolvedSentCond(severity?: string) {
        const conds: Record<string, any>[] = [
            {
                $eq: ['$files.suggestions.deliveryStatus', DeliveryStatus.SENT],
            },
            {
                $ne: [
                    '$files.suggestions.implementationStatus',
                    ImplementationStatus.IMPLEMENTED,
                ],
            },
        ];
        if (severity) {
            conds.push({
                $eq: [
                    {
                        $toLower: {
                            $ifNull: ['$files.suggestions.severity', ''],
                        },
                    },
                    severity,
                ],
            });
        }
        return { $sum: { $cond: [{ $and: conds }, 1, 0] } };
    }

    async findSuggestionCountsByNumbersAndRepositoryIds(
        criteria: Array<{
            number: number;
            repositoryId: string;
        }>,
        organizationId: string,
    ): Promise<Map<string, SuggestionCountsBySeverity>> {
        const result = new Map<string, SuggestionCountsBySeverity>();

        if (!criteria.length) {
            return result;
        }

        // One aggregation per repository: see numbersByRepository.
        const aggregationResult = await readEachRepository<any>(
            numbersByRepository(criteria),
            (repositoryId, numbers) =>
                this.pullRequestsModel
                    .aggregate([
                        // Match the PRs we need
                        {
                            $match: {
                                organizationId,
                                'number': { $in: numbers },
                                'repository.id': repositoryId,
                            },
                        },
                        // Only what the counts read. Each `$unwind` below copies the
                        // document once per suggestion, and the whole PR (patches,
                        // every suggestion's text) is most of what it weighs.
                        {
                            $project: {
                                'number': 1,
                                'repository.id': 1,
                                'files.path': 1,
                                'files.suggestions.id': 1,
                                'files.suggestions.deliveryStatus': 1,
                                'files.suggestions.implementationStatus': 1,
                                'files.suggestions.label': 1,
                                'files.suggestions.severity': 1,
                            },
                        },
                        // Unwind files array
                        {
                            $unwind: {
                                path: '$files',
                                preserveNullAndEmptyArrays: true,
                            },
                        },
                        // Unwind suggestions array
                        {
                            $unwind: {
                                path: '$files.suggestions',
                                preserveNullAndEmptyArrays: true,
                            },
                        },
                        // Group by PR and count by deliveryStatus
                        {
                            $group: {
                                _id: {
                                    repositoryId: '$repository.id',
                                    prNumber: '$number',
                                },
                                sent: {
                                    $sum: {
                                        $cond: [
                                            {
                                                $eq: [
                                                    '$files.suggestions.deliveryStatus',
                                                    DeliveryStatus.SENT,
                                                ],
                                            },
                                            1,
                                            0,
                                        ],
                                    },
                                },
                                filtered: {
                                    $sum: {
                                        $cond: [
                                            {
                                                $eq: [
                                                    '$files.suggestions.deliveryStatus',
                                                    DeliveryStatus.NOT_SENT,
                                                ],
                                            },
                                            1,
                                            0,
                                        ],
                                    },
                                },
                                // Delivery failures (Kody tried to post but couldn't) —
                                // kept distinct from `filtered` (a config decision) so
                                // they aren't silently dropped from the totals.
                                failed: {
                                    $sum: {
                                        $cond: [
                                            {
                                                $in: [
                                                    '$files.suggestions.deliveryStatus',
                                                    [
                                                        DeliveryStatus.FAILED,
                                                        DeliveryStatus.FAILED_LINES_MISMATCH,
                                                    ],
                                                ],
                                            },
                                            1,
                                            0,
                                        ],
                                    },
                                },
                                // Superseded by a newer suggestion — counted for
                                // reconciliation, not surfaced as a live signal.
                                replaced: {
                                    $sum: {
                                        $cond: [
                                            {
                                                $eq: [
                                                    '$files.suggestions.deliveryStatus',
                                                    DeliveryStatus.REPLACED,
                                                ],
                                            },
                                            1,
                                            0,
                                        ],
                                    },
                                },
                                // Breakdown of DELIVERED (sent) suggestions by severity —
                                // this powers the "needs attention" signal + severity
                                // filter on the PR list. Severity is $toLower-normalized
                                // because older docs stored it capitalized.
                                critical: this.sumSentBySeverity('critical'),
                                high: this.sumSentBySeverity('high'),
                                medium: this.sumSentBySeverity('medium'),
                                low: this.sumSentBySeverity('low'),
                                // Unresolved (sent + implementationStatus ≠ implemented)
                                // total and by severity — the "Needs attention" signal.
                                unresolved: this.unresolvedSentCond(),
                                ucritical: this.unresolvedSentCond('critical'),
                                uhigh: this.unresolvedSentCond('high'),
                                umedium: this.unresolvedSentCond('medium'),
                                ulow: this.unresolvedSentCond('low'),
                                // Distinct categories (labels) among DELIVERED suggestions
                                // — powers the category filter. null entries (non-sent
                                // rows) are stripped when the map is built.
                                categories: {
                                    $addToSet: {
                                        $cond: [
                                            {
                                                $eq: [
                                                    '$files.suggestions.deliveryStatus',
                                                    DeliveryStatus.SENT,
                                                ],
                                            },
                                            {
                                                $toLower: {
                                                    $ifNull: [
                                                        '$files.suggestions.label',
                                                        '',
                                                    ],
                                                },
                                            },
                                            null,
                                        ],
                                    },
                                },
                                // Deep-link target for the PR-list count
                                // (?file=...&suggestion=...). Every DELIVERED row with a
                                // usable id is pushed with its rank; the winner is picked
                                // in the projection below. Non-sent rows are pushed as
                                // null and stripped there — never slice this array before
                                // that filter runs, or a PR whose first suggestion was
                                // filtered out collapses to [null] and loses its target.
                                //
                                // rank mirrors deepLinkTargetRank() on the in-memory side
                                // (pull-request-metrics.ts): unresolved dominates
                                // severity, and $unwind's arrival order breaks ties.
                                firstSent: {
                                    $push: {
                                        $let: {
                                            vars: {
                                                // Older docs stored severity capitalized.
                                                sev: {
                                                    $toLower: {
                                                        $ifNull: [
                                                            '$files.suggestions.severity',
                                                            '',
                                                        ],
                                                    },
                                                },
                                            },
                                            in: {
                                                $cond: [
                                                    {
                                                        $and: [
                                                            {
                                                                $eq: [
                                                                    '$files.suggestions.deliveryStatus',
                                                                    DeliveryStatus.SENT,
                                                                ],
                                                            },
                                                            // Legacy docs may lack the
                                                            // explicit id — a deep link
                                                            // without one is useless.
                                                            {
                                                                $ne: [
                                                                    {
                                                                        $ifNull:
                                                                            [
                                                                                '$files.suggestions.id',
                                                                                '',
                                                                            ],
                                                                    },
                                                                    '',
                                                                ],
                                                            },
                                                        ],
                                                    },
                                                    {
                                                        id: '$files.suggestions.id',
                                                        filePath: '$files.path',
                                                        rank: {
                                                            $add: [
                                                                {
                                                                    $cond: [
                                                                        {
                                                                            $ne: [
                                                                                '$files.suggestions.implementationStatus',
                                                                                ImplementationStatus.IMPLEMENTED,
                                                                            ],
                                                                        },
                                                                        UNRESOLVED_RANK_BONUS,
                                                                        0,
                                                                    ],
                                                                },
                                                                {
                                                                    $switch: {
                                                                        branches:
                                                                            [
                                                                                {
                                                                                    case: {
                                                                                        $eq: [
                                                                                            '$$sev',
                                                                                            'critical',
                                                                                        ],
                                                                                    },
                                                                                    then: 4,
                                                                                },
                                                                                {
                                                                                    case: {
                                                                                        $eq: [
                                                                                            '$$sev',
                                                                                            'high',
                                                                                        ],
                                                                                    },
                                                                                    then: 3,
                                                                                },
                                                                                {
                                                                                    case: {
                                                                                        $eq: [
                                                                                            '$$sev',
                                                                                            'medium',
                                                                                        ],
                                                                                    },
                                                                                    then: 2,
                                                                                },
                                                                                {
                                                                                    case: {
                                                                                        $eq: [
                                                                                            '$$sev',
                                                                                            'low',
                                                                                        ],
                                                                                    },
                                                                                    then: 1,
                                                                                },
                                                                            ],
                                                                        default: 0,
                                                                    },
                                                                },
                                                            ],
                                                        },
                                                    },
                                                    null,
                                                ],
                                            },
                                        },
                                    },
                                },
                            },
                        },
                        // Project to clean output
                        {
                            $project: {
                                _id: 0,
                                repositoryId: '$_id.repositoryId',
                                prNumber: '$_id.prNumber',
                                sent: 1,
                                filtered: 1,
                                failed: 1,
                                replaced: 1,
                                critical: 1,
                                high: 1,
                                medium: 1,
                                low: 1,
                                unresolved: 1,
                                ucritical: 1,
                                uhigh: 1,
                                umedium: 1,
                                ulow: 1,
                                categories: 1,
                                // Highest-ranked candidate wins. $reduce (not $sortArray)
                                // so this doesn't depend on the server being 5.2+, and
                                // `$gt` is strict, so a tie keeps the earlier row —
                                // document order. The non-sent nulls need no pre-filter:
                                // a null's `rank` is missing, which never compares $gt a
                                // real rank, and the `$$value == null` arm only fires
                                // until the first real candidate lands.
                                firstSent: {
                                    $reduce: {
                                        input: '$firstSent',
                                        initialValue: null,
                                        in: {
                                            $cond: [
                                                {
                                                    $or: [
                                                        {
                                                            $eq: [
                                                                '$$value',
                                                                null,
                                                            ],
                                                        },
                                                        {
                                                            $gt: [
                                                                '$$this.rank',
                                                                '$$value.rank',
                                                            ],
                                                        },
                                                    ],
                                                },
                                                '$$this',
                                                '$$value',
                                            ],
                                        },
                                    },
                                },
                            },
                        },
                    ])
                    .option({ maxTimeMS: MONGO_QUERY_MAX_TIME_MS })
                    .exec(),
        );

        // Build the result map
        for (const row of aggregationResult) {
            const key = `${row.repositoryId}_${row.prNumber}`;
            result.set(key, {
                sent: row.sent || 0,
                filtered: row.filtered || 0,
                failed: row.failed || 0,
                replaced: row.replaced || 0,
                unresolved: row.unresolved || 0,
                unresolvedBySeverity: {
                    critical: row.ucritical || 0,
                    high: row.uhigh || 0,
                    medium: row.umedium || 0,
                    low: row.ulow || 0,
                },
                bySeverity: {
                    critical: row.critical || 0,
                    high: row.high || 0,
                    medium: row.medium || 0,
                    low: row.low || 0,
                },
                categories: Array.isArray(row.categories)
                    ? row.categories.filter(
                          (c: unknown): c is string =>
                              typeof c === 'string' && c.length > 0,
                      )
                    : [],
                // `rank` is an internal tie-breaker — don't leak it past the
                // repository boundary.
                firstSentSuggestion: row.firstSent
                    ? {
                          id: row.firstSent.id,
                          filePath: row.firstSent.filePath,
                      }
                    : null,
            });
        }

        return result;
    }

    // Keys of still-open PRs opened on/after `since` (ISO string). Used by the
    // daily-digest to compute "awaiting review" = opened today but with no Kody
    // execution yet. openedAt is stored as an ISO-8601 string, so a lexicographic
    // $gte against an ISO cutoff is a correct range compare.
    async findOpenPullRequestKeysOpenedSince(
        since: string,
        organizationId: string,
        repositoryIds?: string[],
    ): Promise<Array<{ number: number; repositoryId: string }>> {
        const match: Record<string, any> = {
            organizationId,
            openedAt: { $gte: since },
            ...OPEN_PULL_REQUEST_MATCH,
        };

        if (repositoryIds?.length) {
            match['repository.id'] = { $in: repositoryIds };
        }

        const rows = await this.pullRequestsModel
            .find(match, { 'number': 1, 'repository.id': 1, '_id': 0 })
            .lean()
            .exec();

        return rows
            .filter((r: any) => r?.number != null && r?.repository?.id)
            .map((r: any) => ({
                number: r.number,
                repositoryId: r.repository.id,
            }));
    }

    // Everyone who opened a PR on these repositories since `since`, keyed by
    // the provider's user id: the same id a license seat carries, so the
    // member list and the seat prune can match on it.
    async findPullRequestAuthorsOpenedSince(
        since: string,
        organizationId: string,
        repositoryIds: string[],
    ): Promise<Array<{ id: string; name: string; username: string }>> {
        if (!repositoryIds.length) {
            return [];
        }

        const rows = await this.pullRequestsModel
            .aggregate([
                {
                    $match: {
                        organizationId,
                        'repository.id': { $in: repositoryIds },
                        // A PR is stored after it opens, so createdAt >=
                        // openedAt: this only bounds the index scan, openedAt
                        // still decides the result.
                        'createdAt': { $gte: new Date(since) },
                        'openedAt': { $gte: since },
                        'user.id': { $nin: [null, ''] },
                    },
                },
                {
                    $group: {
                        _id: '$user.id',
                        name: { $first: '$user.name' },
                        username: { $first: '$user.username' },
                    },
                },
            ])
            .option({ maxTimeMS: MONGO_QUERY_MAX_TIME_MS })
            .exec();

        return rows.map((r: any) => ({
            id: String(r._id),
            name: r.name ?? '',
            username: r.username ?? '',
        }));
    }

    // Display labels for git ids from any PR the organization ever stored, the
    // most recent first. Names seat holders the member list no longer has; it
    // must never feed membership, since an old PR proves nothing about access.
    async findPullRequestAuthorLabelsByIds(
        organizationId: string,
        userIds: string[],
    ): Promise<Array<{ id: string; name: string; username: string }>> {
        if (!userIds.length) {
            return [];
        }

        const rows = await this.pullRequestsModel
            .aggregate([
                {
                    $match: {
                        organizationId,
                        'user.id': { $in: userIds },
                    },
                },
                { $sort: { createdAt: -1 } },
                {
                    $group: {
                        _id: '$user.id',
                        name: { $first: '$user.name' },
                        username: { $first: '$user.username' },
                    },
                },
            ])
            .option({ maxTimeMS: MONGO_QUERY_MAX_TIME_MS })
            .exec();

        return rows.map((r: any) => ({
            id: String(r._id),
            name: r.name ?? '',
            username: r.username ?? '',
        }));
    }

    async hasStoredPullRequests(
        organizationId: string,
        repositoryIds: string[],
    ): Promise<boolean> {
        if (!repositoryIds.length) {
            return false;
        }

        const doc = await this.pullRequestsModel
            .findOne(
                { organizationId, 'repository.id': { $in: repositoryIds } },
                { _id: 1 },
            )
            .lean()
            .maxTimeMS(MONGO_QUERY_MAX_TIME_MS)
            .exec();

        return !!doc;
    }

    // Distinct PR authors (by display name) for the org/team repo scope — powers
    // the Author search autocomplete. Optional `search` narrows by a
    // case-insensitive substring of name/username; results are ordered by PR
    // count (most active first) and capped. Only authors with a non-empty
    // display name are returned, since the list filters on the exact name.
    async findDistinctAuthorsByRepositoryIds(
        organizationId: string,
        repositoryIds: string[] | undefined,
        search?: string,
        limit = 20,
    ): Promise<
        Array<{
            id: string;
            name: string;
            username: string;
            count: number;
        }>
    > {
        const match: Record<string, any> = { organizationId };
        if (repositoryIds?.length) {
            match['repository.id'] = { $in: repositoryIds };
        }
        const trimmed = search?.trim();
        if (trimmed) {
            const escaped = trimmed.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            const rx = new RegExp(escaped, 'i');
            match.$or = [{ 'user.name': rx }, { 'user.username': rx }];
        }

        const rows = await this.pullRequestsModel
            .aggregate([
                { $match: match },
                {
                    $group: {
                        // Group by the git identity — username is the stable key;
                        // fall back to name when a provider omits it.
                        _id: { $ifNull: ['$user.username', '$user.name'] },
                        name: { $first: '$user.name' },
                        username: { $first: '$user.username' },
                        userId: { $first: '$user.id' },
                        count: { $sum: 1 },
                    },
                },
                // Exact-name filtering means an author with no display name can't
                // be selected — drop them from the suggestions.
                { $match: { name: { $nin: [null, ''] } } },
                { $sort: { count: -1, name: 1 } },
                // Cap generously — the caller caches the full list once per team
                // and filters in memory, so this runs rarely (not per keystroke).
                { $limit: Math.max(1, Math.min(limit, 500)) },
            ])
            .option({ maxTimeMS: MONGO_QUERY_MAX_TIME_MS })
            .exec();

        // Author email is deliberately NOT returned: the autocomplete only
        // shows name/username and matching is done server-side, so surfacing it
        // would leak colleague emails to any user with Read PullRequests.
        return rows.map((r: any) => ({
            id: r.userId != null ? String(r.userId) : '',
            name: r.name ?? '',
            username: r.username ?? '',
            count: r.count ?? 0,
        }));
    }

    // Walks `idx_org_user_id_createdAt_for_seat_labels` and stops at `limit`,
    // so the answer costs at most `limit` index keys and no document. Loading
    // the author's PRs to take `.length` read every one of them, patches
    // included, for a number the license check only compares with 1.
    async countByAuthor(
        organizationId: string,
        authorId: string,
        limit: number,
    ): Promise<number> {
        return this.pullRequestsModel
            .countDocuments(
                { organizationId, 'user.id': String(authorId) },
                { limit },
            )
            .maxTimeMS(MONGO_QUERY_MAX_TIME_MS)
            .exec();
    }

    // Counts DISTINCT PRs that delivered ≥1 suggestion, optionally narrowed by
    // severity (lowercased) and/or author email. Powers the "Needs attention"
    // (severities critical/high) and "Mine" (authorEmail) segment facets.
    async countDeliveredPullRequests(
        organizationId: string,
        repositoryIds: string[] | undefined,
        opts: {
            severities?: string[];
            authorEmail?: string;
            // Only count a PR when it still has a delivered suggestion the dev
            // hasn't addressed (implementationStatus ≠ 'implemented'). Powers the
            // "Needs attention" facet — a PR with everything resolved shouldn't
            // count. Freshness caveat: implementationStatus is only as current as
            // the last verification pass.
            unresolvedOnly?: boolean;
            // Only count PRs that are still open (not merged, not closed) — a
            // stale suggestion on a merged PR isn't actionable.
            openOnly?: boolean;
        },
    ): Promise<number> {
        const filter = this.buildDeliveredPullRequestsFilter(
            organizationId,
            repositoryIds,
            opts,
        );
        const count = () => this.pullRequestsModel.countDocuments(filter);

        if (!opts.openOnly) {
            return count().maxTimeMS(MONGO_QUERY_MAX_TIME_MS).exec();
        }

        // Open PRs are a small slice of an organization's history, and the
        // open-PR index reaches exactly that slice. Left to choose, the planner
        // also tries the delivered-suggestion index, which leads to every PR
        // that ever delivered a suggestion; on a large organization that trial
        // alone outran the time limit ("error while multiplanner was selecting
        // best plan"), so the count failed before it started.
        return this.withIndexHint(OPEN_PULL_REQUESTS_INDEX, count);
    }

    /**
     * Keys of the organization's open pull requests, optionally only those
     * that still carry a delivered suggestion nobody applied — the same PRs
     * `countDeliveredPullRequests({ openOnly, unresolvedOnly })` counts.
     *
     * The Reviews list uses it to turn "needs attention" and "open" from a
     * walk over the team's whole review history (fetch a page of executions,
     * load their PRs, throw most away, repeat) into a lookup of exactly these
     * PRs. `truncated` means there are more than `limit`, in which case the
     * keys are not the whole set and must not be used to narrow anything.
     */
    async findOpenPullRequestKeys(
        organizationId: string,
        repositoryIds: string[] | undefined,
        opts: { unresolvedOnly?: boolean; limit: number },
    ): Promise<{
        keys: Array<{ number: number; repositoryId: string }>;
        truncated: boolean;
    }> {
        let filter: Record<string, any>;
        if (opts.unresolvedOnly) {
            // The count's own filter, so the two cannot drift apart.
            filter = this.buildDeliveredPullRequestsFilter(
                organizationId,
                repositoryIds,
                { openOnly: true, unresolvedOnly: true },
            );
        } else {
            filter = { organizationId, ...OPEN_PULL_REQUEST_MATCH };
            if (repositoryIds?.length) {
                filter['repository.id'] = { $in: repositoryIds };
            }
        }

        const rows = await this.withIndexHint(OPEN_PULL_REQUESTS_INDEX, () =>
            this.pullRequestsModel
                .find(filter, { 'number': 1, 'repository.id': 1, '_id': 0 })
                .limit(opts.limit + 1)
                .lean(),
        );

        const keys = rows
            .filter((row: any) => row?.number != null && row?.repository?.id)
            .map((row: any) => ({
                number: row.number as number,
                repositoryId: String(row.repository.id),
            }));

        return {
            keys: keys.slice(0, opts.limit),
            truncated: rows.length > opts.limit,
        };
    }

    /**
     * Runs a query with an index hint, and without it on a deployment that
     * does not have the index (its build has not finished, or failed): the
     * same query, the planner's choice.
     */
    private async withIndexHint<T>(
        indexName: string,
        build: () => HintableQuery<T>,
    ): Promise<T> {
        const run = (hint?: string) => {
            const query = build();
            return (hint ? query.hint(hint) : query)
                .maxTimeMS(MONGO_QUERY_MAX_TIME_MS)
                .exec();
        };

        try {
            return await run(indexName);
        } catch (error) {
            if (!isUnknownIndexHint(error)) {
                throw error;
            }

            return run();
        }
    }

    private buildDeliveredPullRequestsFilter(
        organizationId: string,
        repositoryIds: string[] | undefined,
        opts: {
            severities?: string[];
            authorEmail?: string;
            unresolvedOnly?: boolean;
            openOnly?: boolean;
        },
    ): Record<string, any> {
        const filter: Record<string, any> = { organizationId };
        if (repositoryIds?.length) {
            filter['repository.id'] = { $in: repositoryIds };
        }
        if (opts.authorEmail) {
            filter.$expr = {
                $eq: [
                    { $toLower: { $ifNull: ['$user.email', ''] } },
                    opts.authorEmail.toLowerCase(),
                ],
            };
        }
        if (opts.openOnly) {
            Object.assign(filter, OPEN_PULL_REQUEST_MATCH);
        }

        // Count each qualifying PR once, WITHOUT $unwind of files×suggestions —
        // that explosion turned a distinct-PR count into a multi-second
        // collection scan at scale. A PR qualifies when it carries a delivered
        // suggestion; when severity/unresolved conditions are given they must
        // ALL hold on the SAME suggestion, so they go inside a nested
        // $elemMatch. Severity is stored lowercase, matching the already-
        // lowercased `opts.severities`. Backed by the
        // {organizationId, 'files.suggestions.deliveryStatus'} index.
        const suggestionMatch: Record<string, any> = {
            deliveryStatus: DeliveryStatus.SENT,
        };
        if (opts.severities?.length) {
            suggestionMatch.severity = { $in: opts.severities };
        }
        if (opts.unresolvedOnly) {
            // not_implemented OR partially_implemented — anything the dev hasn't
            // fully applied. Missing field (legacy docs) is treated as
            // unresolved via $ne.
            suggestionMatch.implementationStatus = {
                $ne: ImplementationStatus.IMPLEMENTED,
            };
        }

        if (opts.severities?.length || opts.unresolvedOnly) {
            filter.files = {
                $elemMatch: { suggestions: { $elemMatch: suggestionMatch } },
            };
        } else {
            filter['files.suggestions.deliveryStatus'] = DeliveryStatus.SENT;
        }

        return filter;
    }

    async findFileWithSuggestions(
        prnumber: number,
        repositoryName: string,
        filePath: string,
        organizationAndTeamData: OrganizationAndTeamData,
    ): Promise<IFile | null> {
        const result = await this.pullRequestsModel
            .aggregate([
                {
                    $match: {
                        'number': prnumber,
                        'repository.name': repositoryName,
                        'organizationId':
                            organizationAndTeamData.organizationId,
                    },
                },
                {
                    $unwind: '$files',
                },
                {
                    $match: {
                        'files.path': filePath,
                    },
                },
                {
                    $replaceRoot: {
                        newRoot: '$files',
                    },
                },
            ])
            .option({ maxTimeMS: MONGO_QUERY_MAX_TIME_MS })
            .exec();

        return result[0] || null;
    }

    async findSuggestionsByPRAndFilename(
        prNumber: number,
        repoFullName: string,
        filename: string,
        organizationAndTeamData: OrganizationAndTeamData,
    ): Promise<ISuggestion[]> {
        const result = await this.pullRequestsModel
            .aggregate([
                {
                    $match: {
                        'number': prNumber,
                        'repository.fullName': repoFullName,
                        'organizationId':
                            organizationAndTeamData.organizationId,
                    },
                },
                {
                    $unwind: '$files',
                },
                {
                    $match: {
                        'files.path': filename,
                    },
                },
                {
                    $project: {
                        suggestions: '$files.suggestions',
                    },
                },
                {
                    $unwind: '$suggestions',
                },
                {
                    $replaceRoot: {
                        newRoot: '$suggestions',
                    },
                },
            ])
            .option({ maxTimeMS: MONGO_QUERY_MAX_TIME_MS })
            .exec();

        return result;
    }

    async findSuggestionsByPRAndFilenames(
        prNumber: number,
        repoFullName: string,
        filenames: readonly string[],
        organizationId: string,
        deliveryStatus: DeliveryStatus,
    ): Promise<ISuggestion[]> {
        if (!filenames.length) {
            return [];
        }

        const result = await this.pullRequestsModel
            .aggregate([
                {
                    $match: {
                        'number': prNumber,
                        'repository.fullName': repoFullName,
                        'organizationId': organizationId,
                    },
                },
                {
                    $unwind: '$files',
                },
                {
                    $match: {
                        'files.path': { $in: filenames as string[] },
                    },
                },
                // `files.suggestions` accumulates one entry per review round —
                // an actively-iterated PR can carry dozens of stale entries
                // per file. Filter to the requested deliveryStatus, sort, and
                // cap to the most recent PER_FILE_HISTORY_LIMIT BEFORE
                // unwinding, so the aggregation cost stays bounded by files
                // changed in THIS round instead of growing with round count.
                // Order matters: filter-then-sort-then-slice, so a
                // never-sent suggestion buried among the newest entries can
                // never push out an older SENT one (that would silently
                // shrink the decision history the caller sees).
                //
                // `files.suggestions` is $push'ed per-file by addFileToPullRequest
                // with no guaranteed `suggestions` key (see IFile / the $push
                // call), and the old bare $unwind silently dropped a document
                // missing it (same reasoning as this file's preserveNullAndEmptyArrays
                // unwinds elsewhere). $filter/$sortArray on a missing field
                // resolve to null, and $slice on null throws — so a PR whose
                // matched file has no `suggestions` array would make this whole
                // aggregation throw instead of degrading to "no history".
                // $ifNull guards that.
                {
                    $addFields: {
                        'files.suggestions': {
                            $slice: [
                                {
                                    $sortArray: {
                                        input: {
                                            $filter: {
                                                input: {
                                                    $ifNull: [
                                                        '$files.suggestions',
                                                        [],
                                                    ],
                                                },
                                                as: 'suggestion',
                                                cond: {
                                                    $eq: [
                                                        '$$suggestion.deliveryStatus',
                                                        deliveryStatus,
                                                    ],
                                                },
                                            },
                                        },
                                        sortBy: { createdAt: -1 },
                                    },
                                },
                                PER_FILE_HISTORY_LIMIT,
                            ],
                        },
                    },
                },
                {
                    $unwind: '$files.suggestions',
                },
                {
                    $replaceRoot: {
                        newRoot: '$files.suggestions',
                    },
                },
            ])
            .option({ maxTimeMS: MONGO_QUERY_MAX_TIME_MS })
            .exec();

        return result;
    }

    async findSuggestionsOnPR(
        prNumber: number,
        repoFullName: string,
        organizationId: string,
        deliveryStatus: DeliveryStatus,
        limit: number,
    ): Promise<ISuggestion[]> {
        return this.pullRequestsModel
            .aggregate([
                {
                    $match: {
                        'number': prNumber,
                        'repository.fullName': repoFullName,
                        'organizationId': organizationId,
                    },
                },
                { $unwind: '$files' },
                { $unwind: '$files.suggestions' },
                {
                    $match: {
                        'files.suggestions.deliveryStatus': deliveryStatus,
                    },
                },
                { $replaceRoot: { newRoot: '$files.suggestions' } },
                { $sort: { createdAt: -1 } },
                { $limit: limit },
            ])
            .option({ maxTimeMS: MONGO_QUERY_MAX_TIME_MS })
            .exec();
    }

    async findPrLevelSuggestionsByPR(
        prNumber: number,
        repoFullName: string,
        organizationId: string,
        deliveryStatus: DeliveryStatus,
        limit: number = PER_FILE_HISTORY_LIMIT,
    ): Promise<ISuggestionByPR[]> {
        const result = await this.pullRequestsModel
            .aggregate([
                {
                    $match: {
                        'number': prNumber,
                        'repository.fullName': repoFullName,
                        'organizationId': organizationId,
                    },
                },
                // Same accumulation risk as findSuggestionsByPRAndFilenames,
                // but on the top-level prLevelSuggestions array (one entry
                // per review round, no per-file bound to begin with) — cap it
                // the same way, before unwinding. prLevelSuggestions has no
                // schema default either and only exists on PRs that ever had
                // a PR-level finding, so guard the same way with $ifNull.
                {
                    $addFields: {
                        prLevelSuggestions: {
                            $slice: [
                                {
                                    $sortArray: {
                                        input: {
                                            $filter: {
                                                input: {
                                                    $ifNull: [
                                                        '$prLevelSuggestions',
                                                        [],
                                                    ],
                                                },
                                                as: 'suggestion',
                                                cond: {
                                                    $eq: [
                                                        '$$suggestion.deliveryStatus',
                                                        deliveryStatus,
                                                    ],
                                                },
                                            },
                                        },
                                        sortBy: { createdAt: -1 },
                                    },
                                },
                                limit,
                            ],
                        },
                    },
                },
                {
                    $unwind: '$prLevelSuggestions',
                },
                {
                    $replaceRoot: {
                        newRoot: '$prLevelSuggestions',
                    },
                },
            ])
            .option({ maxTimeMS: MONGO_QUERY_MAX_TIME_MS })
            .exec();

        return result;
    }

    async findSuggestionsByPR(
        organizationId: string,
        prNumber: number,
        deliveryStatus: DeliveryStatus,
    ): Promise<ISuggestion[]> {
        const result = await this.pullRequestsModel
            .aggregate([
                {
                    $match: {
                        number: prNumber,
                        organizationId: organizationId,
                    },
                },
                {
                    $unwind: '$files',
                },
                {
                    $unwind: '$files.suggestions',
                },
                {
                    $match: {
                        'files.suggestions.deliveryStatus': deliveryStatus,
                    },
                },
                {
                    $replaceRoot: {
                        newRoot: '$files.suggestions',
                    },
                },
            ])
            .option({ maxTimeMS: MONGO_QUERY_MAX_TIME_MS })
            .exec();

        return result;
    }

    async findSuggestionsByRuleId(
        ruleId: string,
        organizationId: string,
    ): Promise<ISuggestion[]> {
        const fileSuggestions = await this.pullRequestsModel
            .aggregate([
                {
                    // Pre-filter to PRs that reference this rule BEFORE the
                    // files×suggestions unwind — otherwise every PR in the org
                    // is exploded just to surface the few carrying the rule.
                    // Backed by {organizationId, files.suggestions.brokenKodyRulesIds}.
                    $match: {
                        'organizationId': organizationId,
                        'files.suggestions.brokenKodyRulesIds': ruleId,
                    },
                },
                {
                    $unwind: '$files',
                },
                {
                    $unwind: '$files.suggestions',
                },
                {
                    $match: {
                        'files.suggestions.deliveryStatus': DeliveryStatus.SENT,
                        'files.suggestions.brokenKodyRulesIds': ruleId,
                    },
                },
                {
                    $addFields: {
                        'files.suggestions.prNumber': '$number',
                        'files.suggestions.prTitle': '$title',
                        'files.suggestions.prUrl': '$url',
                        'files.suggestions.repositoryId': '$repository.id',
                        'files.suggestions.repositoryFullName':
                            '$repository.fullName',
                    },
                },
                {
                    $replaceRoot: {
                        newRoot: '$files.suggestions',
                    },
                },
            ])
            .option({ maxTimeMS: MONGO_QUERY_MAX_TIME_MS })
            .exec();

        const prLevelSuggestions = await this.pullRequestsModel
            .aggregate([
                {
                    // Same pre-filter for PR-level suggestions: keep only PRs
                    // that reference the rule before unwinding.
                    $match: {
                        'organizationId': organizationId,
                        'prLevelSuggestions.brokenKodyRulesIds': ruleId,
                    },
                },
                {
                    $unwind: '$prLevelSuggestions',
                },
                {
                    $match: {
                        'prLevelSuggestions.deliveryStatus':
                            DeliveryStatus.SENT,
                        'prLevelSuggestions.brokenKodyRulesIds': ruleId,
                    },
                },
                {
                    $addFields: {
                        'prLevelSuggestions.prNumber': '$number',
                        'prLevelSuggestions.prTitle': '$title',
                        'prLevelSuggestions.prUrl': '$url',
                        'prLevelSuggestions.repositoryId': '$repository.id',
                        'prLevelSuggestions.repositoryFullName':
                            '$repository.fullName',
                    },
                },
                {
                    $replaceRoot: {
                        newRoot: '$prLevelSuggestions',
                    },
                },
            ])
            .option({ maxTimeMS: MONGO_QUERY_MAX_TIME_MS })
            .exec();

        return [...fileSuggestions, ...prLevelSuggestions];
    }

    async findPullRequestsWithDeliveredSuggestions(
        organizationId: string,
        prNumbers: number[],
        status: string | string[],
        pullRequestRefs?: Array<{ repositoryId: string; number: number }>,
        includeAgentComments = false,
        signal?: AbortSignal,
    ): Promise<IPullRequestWithDeliveredSuggestions[]> {
        const statusFilter = Array.isArray(status) ? { $in: status } : status;

        const read = (match: Record<string, unknown>) => {
            signal?.throwIfAborted();
            return this.pullRequestsModel
                .aggregate([
                    { $match: { ...match, status: statusFilter } },
                    // Keep only what the stages below read before unwinding: each
                    // `$unwind` copies the document once per element, and a full PR
                    // (patches, every suggestion's content) is the dominant cost of
                    // this query (prod: ~33 runs/min from CheckIfPRCanBeApproved).
                    {
                        $project: {
                            'number': 1,
                            'organizationId': 1,
                            'status': 1,
                            'provider': 1,
                            'url': 1,
                            'repository.id': 1,
                            'repository.name': 1,
                            ...(includeAgentComments && {
                                'prLevelSuggestions.id': 1,
                                'prLevelSuggestions.comment': 1,
                                'prLevelSuggestions.deliveryStatus': 1,
                                'prLevelSuggestions.customAgent.id': 1,
                            }),
                            'files.suggestions.id': 1,
                            'files.suggestions.deliveryStatus': 1,
                            'files.suggestions.comment': 1,
                            'files.suggestions.implementationStatus': 1,
                            'approvalReasonDeliveryFailure': 1,
                        },
                    },
                    // A summary is one reaction target, even with N file findings.
                    // Keep it out of the approval reader that shares this query.
                    ...(includeAgentComments
                        ? [
                              {
                                  $set: {
                                      files: {
                                          $concatArrays: [
                                              { $ifNull: ['$files', []] },
                                              [
                                                  {
                                                      suggestions: {
                                                          $filter: {
                                                              input: {
                                                                  $ifNull: [
                                                                      '$prLevelSuggestions',
                                                                      [],
                                                                  ],
                                                              },
                                                              as: 'summary',
                                                              cond: {
                                                                  $ne: [
                                                                      {
                                                                          $ifNull:
                                                                              [
                                                                                  '$$summary.customAgent.id',
                                                                                  null,
                                                                              ],
                                                                      },
                                                                      null,
                                                                  ],
                                                              },
                                                          },
                                                      },
                                                  },
                                              ],
                                          ],
                                      },
                                      prLevelSuggestions: '$$REMOVE',
                                  },
                              },
                          ]
                        : []),
                    {
                        $unwind: '$files',
                    },
                    {
                        $unwind: '$files.suggestions',
                    },
                    {
                        $match: {
                            'files.suggestions.deliveryStatus': {
                                $in: [true, 'sent', 'implemented'],
                            },
                            'files.suggestions.comment.id': {
                                $exists: true,
                                $ne: null,
                            },
                        },
                    },
                    {
                        $group: {
                            _id: '$_id',
                            number: { $first: '$number' },
                            organizationId: { $first: '$organizationId' },
                            status: { $first: '$status' },
                            repositoryId: { $first: '$repository.id' },
                            repositoryName: { $first: '$repository.name' },
                            provider: { $first: '$provider' },
                            url: { $first: '$url' },
                            approvalReasonDeliveryFailure: {
                                $first: '$approvalReasonDeliveryFailure',
                            },
                            suggestions: {
                                $push: {
                                    id: '$files.suggestions.id',
                                    deliveryStatus:
                                        '$files.suggestions.deliveryStatus',
                                    ...(includeAgentComments && {
                                        // Only the PR projection above includes customAgent.
                                        prLevel: {
                                            $ne: [
                                                {
                                                    $ifNull: [
                                                        '$files.suggestions.customAgent.id',
                                                        null,
                                                    ],
                                                },
                                                null,
                                            ],
                                        },
                                    }),
                                    comment: '$files.suggestions.comment',
                                    implementationStatus:
                                        '$files.suggestions.implementationStatus',
                                },
                            },
                        },
                    },
                    {
                        $project: {
                            _id: 1,
                            number: 1,
                            organizationId: 1,
                            status: 1,
                            repository: {
                                id: '$repositoryId',
                                name: '$repositoryName',
                            },
                            provider: 1,
                            url: 1,
                            suggestions: 1,
                            approvalReasonDeliveryFailure: 1,
                        },
                    },
                ])
                .option({
                    maxTimeMS: MONGO_QUERY_MAX_TIME_MS,
                    ...(signal && { signal }),
                })
                .exec() as Promise<IPullRequestWithDeliveredSuggestions[]>;
        };

        // A PR number alone also matches every other repository's PR with
        // that number, each one a whole document fetched and unwound for
        // nothing; `$in` on the repositories too still admits the cross
        // product. With the pairs, one read per repository walks the unique
        // (number, repository.id, organizationId) index (see
        // numbersByRepository), one at a time: the approval cron reads the
        // primary and already runs teams side by side.
        if (!pullRequestRefs?.length) {
            return read({ organizationId, number: { $in: prNumbers } });
        }
        return readEachRepository(
            numbersByRepository(pullRequestRefs),
            (repositoryId, numbers) =>
                read({
                    'organizationId': organizationId,
                    'number': { $in: numbers },
                    'repository.id': repositoryId,
                }),
            1,
        );
    }

    async findPullRequestsWithoutDeliveredSuggestionsForApproval(
        organizationId: string,
        prRefs: Array<{ repositoryId: string; pullRequestNumber: number }>,
        status: string,
    ): Promise<IPullRequestWithDeliveredSuggestions[]> {
        const uniqueRefs = [
            ...new Map(
                prRefs
                    .filter(
                        (ref) =>
                            ref.repositoryId &&
                            Number.isInteger(ref.pullRequestNumber),
                    )
                    .map((ref) => [
                        `${ref.repositoryId}:${ref.pullRequestNumber}`,
                        ref,
                    ]),
            ).values(),
        ];

        // One read per repository (see numbersByRepository): the unique
        // (organizationId, repository.id, number) index means each read
        // matches at most the numbers it asks for.
        const groups = numbersByRepository(
            uniqueRefs.map((ref) => ({
                repositoryId: ref.repositoryId,
                number: ref.pullRequestNumber,
            })),
        );
        return readEachRepository<IPullRequestWithDeliveredSuggestions>(
            groups,
            async (repositoryId, numbers) => {
                const docs = await this.pullRequestsModel
                    .find(
                        {
                            organizationId,
                            status,
                            'number': { $in: numbers },
                            'repository.id': repositoryId,
                            '$nor': [
                                {
                                    files: {
                                        $elemMatch: {
                                            suggestions: {
                                                $elemMatch: {
                                                    'deliveryStatus': {
                                                        $in: [
                                                            true,
                                                            'sent',
                                                            'implemented',
                                                        ],
                                                    },
                                                    'comment.id': {
                                                        $exists: true,
                                                        $ne: null,
                                                    },
                                                },
                                            },
                                        },
                                    },
                                },
                            ],
                        },
                        {
                            'number': 1,
                            'organizationId': 1,
                            'status': 1,
                            'provider': 1,
                            'repository.id': 1,
                            'repository.name': 1,
                            'approvalReasonDeliveryFailure': 1,
                        },
                    )
                    .sort({ _id: 1 })
                    .limit(numbers.length)
                    .lean()
                    .maxTimeMS(MONGO_QUERY_MAX_TIME_MS)
                    .exec();
                return docs.map((doc) => ({
                    _id: String(doc._id),
                    number: doc.number,
                    organizationId: doc.organizationId,
                    status: doc.status,
                    provider: doc.provider,
                    approvalReasonDeliveryFailure:
                        doc.approvalReasonDeliveryFailure,
                    repository: {
                        id: doc.repository.id,
                        name: doc.repository.name,
                    },
                    suggestions: [],
                }));
            },
            1,
        );
    }

    async findByOrganizationAndRepositoryWithStatusAndSyncedFlag(
        organizationId: string,
        repository: Pick<Repository, 'id' | 'fullName'>,
        status?: PullRequestState,
        syncedEmbeddedSuggestions?: boolean,
        batchSize: number = 50,
    ): Promise<PullRequestsEntity[]> {
        if (!organizationId || !repository?.id) {
            throw new Error('Missing organizationId or repositoryId');
        }

        const matchStage: Record<string, any> = {
            organizationId,
            'repository.id': repository.id.toString(),
        };

        if (syncedEmbeddedSuggestions !== undefined) {
            matchStage.syncedEmbeddedSuggestions = {
                $ne: !syncedEmbeddedSuggestions,
            };
        }

        if (status) {
            matchStage.status = status;
        }

        /* ---------- regex para validar UUID no $expr/$regexMatch ---------- */
        const UUID_REGEX =
            '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-' +
            '[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$';

        const pipeline = [
            { $match: matchStage },
            {
                $addFields: {
                    files: {
                        $filter: {
                            input: { $ifNull: ['$files', []] },
                            as: 'file',
                            cond: {
                                $gt: [
                                    {
                                        $size: {
                                            $ifNull: ['$$file.suggestions', []],
                                        },
                                    },
                                    0,
                                ],
                            },
                        },
                    },
                },
            },
            { $match: { $expr: { $gt: [{ $size: '$files' }, 0] } } },
            {
                $addFields: {
                    files: {
                        $map: {
                            input: '$files',
                            as: 'f',
                            in: {
                                id: '$$f.id',
                                sha: '$$f.sha',
                                path: '$$f.path',
                                filename: '$$f.filename',
                                status: '$$f.status',

                                suggestions: {
                                    $filter: {
                                        input: '$$f.suggestions',
                                        as: 's',
                                        cond: {
                                            $and: [
                                                { $ne: ['$$s.id', null] },
                                                { $ne: ['$$s.id', ''] },
                                                {
                                                    $regexMatch: {
                                                        input: '$$s.id',
                                                        regex: UUID_REGEX,
                                                    },
                                                },
                                            ],
                                        },
                                    },
                                },
                            },
                        },
                    },
                },
            },
            {
                $project: {
                    '_id': 1,
                    'uuid': 1,
                    'number': 1,
                    'organizationId': 1,
                    'syncedEmbeddedSuggestions': 1,
                    'repository.id': 1,
                    'repository.fullName': 1,
                    'files': 1,
                },
            },
        ];

        const cursor = this.pullRequestsModel
            .aggregate(pipeline)
            .allowDiskUse(true)
            .option({ maxTimeMS: MONGO_LONG_QUERY_MAX_TIME_MS })
            .cursor({ batchSize });

        const result: PullRequestsEntity[] = [];
        for await (const pr of cursor) {
            result.push(mapSimpleModelToEntity(pr, PullRequestsEntity));
        }

        return result;
    }

    async findByOrganizationAndRepositoryWithStatusAndSyncedWithIssuesFlag(
        organizationId: string,
        repository: Pick<Repository, 'id' | 'fullName'>,
        status?: PullRequestState,
        syncedWithIssues?: boolean,
        batchSize: number = 50,
    ): Promise<PullRequestsEntity[]> {
        if (!organizationId || !repository?.id) {
            throw new Error('Missing organizationId or repositoryId');
        }

        const matchStage: Record<string, any> = {
            organizationId,
            'repository.id': repository.id.toString(),
        };

        if (syncedWithIssues !== undefined) {
            matchStage.syncedWithIssues = {
                $ne: !syncedWithIssues,
            };
        }

        if (status) {
            matchStage.status = status;
        }

        /* ---------- regex para validar UUID no $expr/$regexMatch ---------- */
        const UUID_REGEX =
            '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-' +
            '[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$';

        const pipeline = [
            { $match: matchStage },
            {
                $addFields: {
                    files: {
                        $filter: {
                            input: '$files',
                            as: 'file',
                            cond: {
                                $gt: [{ $size: '$$file.suggestions' }, 0],
                            },
                        },
                    },
                },
            },
            { $match: { $expr: { $gt: [{ $size: '$files' }, 0] } } },
            {
                $addFields: {
                    files: {
                        $map: {
                            input: '$files',
                            as: 'f',
                            in: {
                                id: '$$f.id',
                                sha: '$$f.sha',
                                path: '$$f.path',
                                filename: '$$f.filename',
                                status: '$$f.status',

                                suggestions: {
                                    $filter: {
                                        input: '$$f.suggestions',
                                        as: 's',
                                        cond: {
                                            $and: [
                                                { $ne: ['$$s.id', null] },
                                                { $ne: ['$$s.id', ''] },
                                                {
                                                    $regexMatch: {
                                                        input: '$$s.id',
                                                        regex: UUID_REGEX,
                                                    },
                                                },
                                            ],
                                        },
                                    },
                                },
                            },
                        },
                    },
                },
            },
            {
                $project: {
                    '_id': 1,
                    'uuid': 1,
                    'number': 1,
                    'organizationId': 1,
                    'syncedEmbeddedSuggestions': 1,
                    'repository.id': 1,
                    'repository.fullName': 1,
                    'files': 1,
                },
            },
        ];

        const cursor = this.pullRequestsModel
            .aggregate(pipeline)
            .allowDiskUse(true)
            .option({ maxTimeMS: MONGO_LONG_QUERY_MAX_TIME_MS })
            .cursor({ batchSize });

        const result: PullRequestsEntity[] = [];
        for await (const pr of cursor) {
            result.push(mapSimpleModelToEntity(pr, PullRequestsEntity));
        }

        return result;
    }

    //#endregion

    //#region Add
    async addFileToPullRequest(
        pullRequestNumber: number,
        repositoryName: string,
        newFile: Omit<IFile, 'id'>,
        organizationAndTeamData: OrganizationAndTeamData,
    ): Promise<PullRequestsEntity | null> {
        const doc = await this.pullRequestsModel
            .findOneAndUpdate(
                {
                    'number': pullRequestNumber,
                    'repository.name': repositoryName,
                    'organizationId': organizationAndTeamData.organizationId,
                },
                {
                    $push: {
                        files: {
                            ...newFile,
                            id: new mongoose.Types.ObjectId().toString(),
                        },
                    },
                },
                {
                    returnDocument: 'after',
                },
            )
            .exec();

        return doc ? mapSimpleModelToEntity(doc, PullRequestsEntity) : null;
    }

    /**
     * Issue #1107: `handleExistingPullRequest` used to iterate
     * `changedFiles` serially, calling `findFileWithSuggestions`
     * + `updateFile` + N × `addSuggestionToFile` per file. A PR with
     * a few thousand files produced ~21k sequential round-trips on
     * a Mongo document that's also approaching the 16MB cap — every
     * webhook event timed out at 180s and the next event repeated
     * the same expensive path. This method collapses everything to
     * a single read followed by a few `bulkWrite` calls.
     *
     * Accepts domain-level ops so the contract doesn't leak Mongo
     * types. Chunks at 200 so any single command stays well under
     * the 16MB per-request limit even when ops carry large payloads.
     */
    async bulkApplyFileChanges(
        prUuid: string,
        organizationId: string,
        ops: FileBulkOp[],
    ): Promise<BulkApplyResult> {
        if (ops.length === 0) {
            return { attempted: 0, modified: 0, errors: [] };
        }
        if (!organizationId) {
            throw new Error(
                'bulkApplyFileChanges requires organizationId for tenant isolation',
            );
        }

        // File updates are applied together (below); file additions and
        // suggestion pushes keep one bulk op each. Every op remembers its
        // index in `ops`, which is what `errors[].opIndex` reports.
        const otherOps: Array<{
            opIndex: number;
            op: mongoose.mongo.AnyBulkWriteOperation<PullRequestsModel>;
        }> = [];
        const fileAdds: Array<{ opIndex: number; file: IFile }> = [];
        const fileUpdates: Array<{
            opIndex: number;
            fileId: string;
            fields: Record<string, unknown>;
        }> = [];
        ops.forEach((op, opIndex) => {
            if (op.kind === 'updateFile') {
                fileUpdates.push({
                    opIndex,
                    fileId: op.fileId,
                    fields: this.fileUpdateFields(op.data),
                });
                return;
            }
            if (op.kind === 'addFile') {
                fileAdds.push({
                    opIndex,
                    file: PullRequestsRepository.clampFilePatch(op.file),
                });
                return;
            }
            otherOps.push({
                opIndex,
                op: this.translateFileBulkOp(prUuid, organizationId, op),
            });
        });

        const CHUNK_SIZE = 200;
        let modified = 0;
        const errors: BulkApplyError[] = [];

        // Updates of the stored files go first, then additions, then
        // suggestion pushes. An update that shrinks patches then frees its
        // room before the additions take theirs, so the document is never
        // larger mid-call than before it or after it. Updates and
        // suggestions only target files that were already stored.
        modified += await this.applyFileUpdates(
            prUuid,
            organizationId,
            fileUpdates,
            errors,
        );

        modified += await this.applyFileAdds(
            prUuid,
            organizationId,
            fileAdds,
            errors,
        );

        for (let i = 0; i < otherOps.length; i += CHUNK_SIZE) {
            const chunk = otherOps.slice(i, i + CHUNK_SIZE);
            try {
                // ordered: false — one bad op doesn't stop the rest,
                // and every op is self-contained (adds a file or
                // pushes suggestions onto an existing file by id).
                const res = await this.pullRequestsModel.bulkWrite(
                    chunk.map((c) => c.op),
                    { ordered: false },
                );
                modified +=
                    (res?.modifiedCount ?? 0) + (res?.upsertedCount ?? 0);
            } catch (err: unknown) {
                // MongoBulkWriteError still carries the partial result
                // on `err.result` plus `err.writeErrors[]`. With
                // ordered:false the unaffected ops in the chunk
                // commit even when a few fail — we surface the
                // failures up the stack instead of swallowing them.
                const e = err as {
                    result?: { modifiedCount?: number };
                    writeErrors?: Array<{
                        index?: number;
                        code?: number;
                        errmsg?: string;
                    }>;
                    message?: string;
                };
                modified += e?.result?.modifiedCount ?? 0;
                const writeErrors = e?.writeErrors ?? [];
                if (writeErrors.length === 0) {
                    for (const c of chunk) {
                        errors.push({
                            opIndex: c.opIndex,
                            code: undefined,
                            message: e?.message ?? 'bulkWrite failed',
                        });
                    }
                } else {
                    for (const we of writeErrors) {
                        errors.push({
                            opIndex: chunk[we.index ?? 0]?.opIndex ?? i,
                            code: we.code,
                            message: we.errmsg ?? 'write error',
                        });
                    }
                }
            }
        }

        return { attempted: ops.length, modified, errors };
    }

    /**
     * Writes file updates as few statements on the pull request document,
     * each one a pipeline that merges the new fields into the matching
     * files. One update per file rewrote the whole document once per file:
     * on a pull request with thousands of files and megabytes of embedded
     * diffs, that was thousands of rewrites of a multi-megabyte document for
     * one event. A file id that is no longer on the document is skipped, as
     * the positional update skipped it. Suggestions pushed by another writer
     * meanwhile are kept: the pipeline merges into the stored file, it does
     * not replace it.
     *
     * Each statement carries at most `FILE_STATEMENT_MAX_FILES` files and
     * `FILE_STATEMENT_MAX_BYTES` of payload, so it runs about as long as one
     * positional update did. A longer statement loses every write conflict
     * to the other writers of the document (suggestions, another event) and
     * is retried until it times out. A failed statement reports every op it
     * carried. Returns how many updates were applied.
     */
    private async applyFileUpdates(
        prUuid: string,
        organizationId: string,
        fileUpdates: Array<{
            opIndex: number;
            fileId: string;
            fields: Record<string, unknown>;
        }>,
        errors: BulkApplyError[],
    ): Promise<number> {
        if (fileUpdates.length === 0) {
            return 0;
        }
        const groups = PullRequestsRepository.groupByPayload(
            fileUpdates,
            (update) => update.fields,
        );

        let applied = 0;
        for (const group of groups) {
            // Two updates of one file in a group: the later one wins, as it
            // did when they ran one after the other.
            const fieldsById = new Map<string, Record<string, unknown>>();
            for (const update of group) {
                fieldsById.set(update.fileId, {
                    ...(fieldsById.get(update.fileId) ?? {}),
                    ...update.fields,
                });
            }
            const ids = [...fieldsById.keys()];
            const values = ids.map((id) => fieldsById.get(id));
            try {
                const res = await this.pullRequestsModel
                    .updateOne(
                        { _id: prUuid, organizationId } as Record<
                            string,
                            unknown
                        >,
                        [
                            {
                                $set: {
                                    files: {
                                        $map: {
                                            input: { $ifNull: ['$files', []] },
                                            as: 'f',
                                            in: {
                                                $let: {
                                                    vars: {
                                                        i: {
                                                            $indexOfArray: [
                                                                {
                                                                    $literal:
                                                                        ids,
                                                                },
                                                                '$$f.id',
                                                            ],
                                                        },
                                                    },
                                                    in: {
                                                        $cond: [
                                                            {
                                                                $eq: [
                                                                    '$$i',
                                                                    -1,
                                                                ],
                                                            },
                                                            '$$f',
                                                            {
                                                                $mergeObjects: [
                                                                    '$$f',
                                                                    {
                                                                        $arrayElemAt:
                                                                            [
                                                                                {
                                                                                    // Values as data: a
                                                                                    // patch line starting
                                                                                    // with `$` is not an
                                                                                    // expression.
                                                                                    $literal:
                                                                                        values,
                                                                                },
                                                                                '$$i',
                                                                            ],
                                                                    },
                                                                ],
                                                            },
                                                        ],
                                                    },
                                                },
                                            },
                                        },
                                    },
                                },
                            },
                        ],
                        { updatePipeline: true },
                    )
                    .exec();
                if ((res?.modifiedCount ?? 0) > 0) {
                    applied += group.length;
                }
            } catch (err: unknown) {
                const e = err as { code?: number; message?: string };
                for (const update of group) {
                    errors.push({
                        opIndex: update.opIndex,
                        code: e?.code,
                        message: e?.message ?? 'file update failed',
                    });
                }
            }
        }
        return applied;
    }

    /**
     * Adds files as few `$push` statements on the pull request document. One
     * `$push` per file rewrote the whole document once per file, the same
     * cost as one update per file. A failed statement reports every op it
     * carried. Returns how many files were added.
     */
    private async applyFileAdds(
        prUuid: string,
        organizationId: string,
        fileAdds: Array<{ opIndex: number; file: IFile }>,
        errors: BulkApplyError[],
    ): Promise<number> {
        let added = 0;
        for (const group of PullRequestsRepository.groupByPayload(
            fileAdds,
            (add) => add.file,
        )) {
            try {
                const res = await this.pullRequestsModel
                    .updateOne(
                        { _id: prUuid, organizationId } as Record<
                            string,
                            unknown
                        >,
                        {
                            $push: {
                                files: {
                                    $each: group.map((add) => add.file),
                                },
                            },
                        } as any,
                    )
                    .exec();
                if ((res?.modifiedCount ?? 0) > 0) {
                    added += group.length;
                }
            } catch (err: unknown) {
                const e = err as { code?: number; message?: string };
                for (const add of group) {
                    errors.push({
                        opIndex: add.opIndex,
                        code: e?.code,
                        message: e?.message ?? 'file add failed',
                    });
                }
            }
        }
        return added;
    }

    /**
     * Size of one file statement. On a document of 3000 files and 8 MB of
     * diffs, a statement of 100 files takes about as long as one positional
     * update of one file; a statement of 1500 files took over ten times
     * that and, with another writer on the document, never committed.
     */
    private static readonly FILE_STATEMENT_MAX_FILES = 100;
    private static readonly FILE_STATEMENT_MAX_BYTES = 256_000;

    /**
     * Cuts items into groups of at most `FILE_STATEMENT_MAX_FILES` items and
     * `FILE_STATEMENT_MAX_BYTES` of BSON.
     */
    private static groupByPayload<T>(
        items: T[],
        payloadOf: (item: T) => object,
    ): T[][] {
        const groups: T[][] = [];
        let current: T[] = [];
        let currentBytes = 0;
        for (const item of items) {
            const bytes = mongoose.mongo.BSON.calculateObjectSize(
                payloadOf(item) as Record<string, unknown>,
            );
            if (
                current.length > 0 &&
                (current.length >=
                    PullRequestsRepository.FILE_STATEMENT_MAX_FILES ||
                    currentBytes + bytes >
                        PullRequestsRepository.FILE_STATEMENT_MAX_BYTES)
            ) {
                groups.push(current);
                current = [];
                currentBytes = 0;
            }
            current.push(item);
            currentBytes += bytes;
        }
        if (current.length > 0) {
            groups.push(current);
        }
        return groups;
    }

    /**
     * The same last-resort clamp a file update gets (#1841): no added file
     * embeds a patch past `MAX_PATCH_BYTES_PER_FILE`, and a cut patch is
     * marked truncated.
     */
    private static clampFilePatch(file: IFile): IFile {
        const copy = { ...file } as IFile & { patch?: string };
        if (typeof copy.patch === 'string') {
            const clamped = clampPatchForPersistWithFlag(copy.patch);
            copy.patch = clamped.patch;
            if (clamped.truncated) {
                copy.patchTruncated = true;
            }
        }
        return copy;
    }

    /**
     * Server-side aggregation that returns totals derived from the
     * current `files` array without transferring the array itself.
     *
     * Used by `handleExistingPullRequest` to recompute
     * `totalAdded/totalDeleted/totalChanges` from ground truth after
     * a `bulkApplyFileChanges` run, so the totals can never drift
     * from the actual sub-documents even if a chunk partially failed.
     */
    async computeFileTotals(
        prUuid: string,
        organizationId: string,
    ): Promise<{
        totalAdded: number;
        totalDeleted: number;
        totalChanges: number;
    }> {
        if (!organizationId) {
            throw new Error(
                'computeFileTotals requires organizationId for tenant isolation',
            );
        }
        // Aggregation does NOT auto-cast string → ObjectId the way
        // standard query operators do, so build the ObjectId here.
        // The id may not be a valid 24-char hex (e.g. legacy data or
        // tests that synthesize uuids); fall back to string match
        // rather than throwing.
        const match: Record<string, unknown> = {
            organizationId,
            ...(mongoose.Types.ObjectId.isValid(prUuid)
                ? { _id: new mongoose.Types.ObjectId(prUuid) }
                : { _id: prUuid }),
        };
        const result = await this.pullRequestsModel
            .aggregate<{
                totalAdded: number;
                totalDeleted: number;
                totalChanges: number;
            }>([
                { $match: match },
                {
                    $project: {
                        _id: 0,
                        totalAdded: {
                            $sum: { $ifNull: ['$files.added', 0] },
                        },
                        totalDeleted: {
                            $sum: { $ifNull: ['$files.deleted', 0] },
                        },
                        totalChanges: {
                            $sum: { $ifNull: ['$files.changes', 0] },
                        },
                    },
                },
            ])
            .option({ maxTimeMS: MONGO_QUERY_MAX_TIME_MS })
            .exec();
        const row = result?.[0];
        return {
            totalAdded: row?.totalAdded ?? 0,
            totalDeleted: row?.totalDeleted ?? 0,
            totalChanges: row?.totalChanges ?? 0,
        };
    }

    /**
     * The totals as the sum of the stored files, written only when they
     * differ: one update the server evaluates on the PR itself, so a save
     * that writes no file still repairs totals an earlier save left stale
     * (its totals step failed after the file writes), at no write when they
     * are right. A PR with no stored file is left alone: its totals may come
     * from the provider (a backfill stores them without the files), and an
     * empty list proves nothing about them.
     */
    async refreshFileTotalsIfStale(
        prUuid: string,
        organizationId: string,
    ): Promise<boolean> {
        if (!organizationId) {
            throw new Error(
                'refreshFileTotalsIfStale requires organizationId for tenant isolation',
            );
        }
        const sumOf = (field: string) => ({
            $sum: { $ifNull: [`$files.${field}`, 0] },
        });
        const totals = {
            totalAdded: sumOf('added'),
            totalDeleted: sumOf('deleted'),
            totalChanges: sumOf('changes'),
        };
        const result = await this.pullRequestsModel
            .updateOne(
                {
                    organizationId,
                    '_id': mongoose.Types.ObjectId.isValid(prUuid)
                        ? new mongoose.Types.ObjectId(prUuid)
                        : prUuid,
                    'files.0': { $exists: true },
                    '$expr': {
                        $or: Object.entries(totals).map(([key, sum]) => ({
                            $ne: [{ $ifNull: [`$${key}`, 0] }, sum],
                        })),
                    },
                },
                // `$$NOW`: the server's clock, stored as the Date the
                // schema's timestamps hold.
                [{ $set: { ...totals, updatedAt: '$$NOW' } }],
                { updatePipeline: true },
            )
            .exec();
        return result.modifiedCount > 0;
    }

    /**
     * Server-side sum of the UTF-8 bytes actually embedded in
     * `files[].patch` for one PR. Uses `$strLenBytes` (which counts UTF-8
     * bytes, exactly like `Buffer.byteLength` and BSON) so the caller gets
     * ground truth on how close the document is to MongoDB's 16 MB ceiling,
     * without transferring the patches themselves.
     *
     * The service uses this to *enforce* the aggregate embedded-diff budget
     * after a write: the in-memory seed derived from a previously-read
     * `existingPR.files` can be stale under concurrent syncs, so the write is
     * only considered settled once this server-side total is back under the
     * cap (#1841).
     */
    async computeEmbeddedPatchBytes(
        prUuid: string,
        organizationId: string,
    ): Promise<number> {
        if (!organizationId) {
            throw new Error(
                'computeEmbeddedPatchBytes requires organizationId for tenant isolation',
            );
        }
        // Aggregation does NOT auto-cast string → ObjectId the way standard
        // query operators do — mirror `computeFileTotals`.
        const match: Record<string, unknown> = {
            organizationId,
            ...(mongoose.Types.ObjectId.isValid(prUuid)
                ? { _id: new mongoose.Types.ObjectId(prUuid) }
                : { _id: prUuid }),
        };
        const result = await this.pullRequestsModel
            .aggregate<{ embeddedPatchBytes: number }>([
                { $match: match },
                {
                    $project: {
                        _id: 0,
                        embeddedPatchBytes: {
                            $sum: {
                                $map: {
                                    input: { $ifNull: ['$files.patch', []] },
                                    as: 'p',
                                    in: {
                                        $strLenBytes: { $ifNull: ['$$p', ''] },
                                    },
                                },
                            },
                        },
                    },
                },
            ])
            .option({ maxTimeMS: MONGO_QUERY_MAX_TIME_MS })
            .exec();
        return result?.[0]?.embeddedPatchBytes ?? 0;
    }

    /**
     * The fields an `updateFile` op writes on a file, keyed by field name.
     * Webhook payloads never carry the review-owned fields, so blank
     * `reviewMode` / `codeReviewModelUsed` values are dropped rather than
     * written over what a review stored.
     */
    private fileUpdateFields(
        data: Partial<Omit<IFile, 'id' | 'suggestions'>>,
    ): Record<string, unknown> {
        const sanitized = this.sanitizeCodeReviewConfigData(
            data as Partial<{
                reviewMode: unknown;
                codeReviewModelUsed: unknown;
            }> as any,
        );
        const fields: Record<string, unknown> = {};
        // Storage-level clamp escalation is collected in a local flag and
        // applied AFTER the loop: a `patchTruncated: false` entry processed
        // later would otherwise clobber the escalation, leaving a capped
        // diff's sub-document claiming it is complete (#1841).
        let patchWasClamped = false;
        for (const [k, v] of Object.entries(sanitized)) {
            // An undefined field leaves the stored value as it is, as it did
            // in a `$set` (mongoose drops it). Inside the pipeline's literal
            // it would be written as null.
            if (v === undefined) {
                continue;
            }
            // Last-resort per-file clamp: a caller that bypasses the
            // service-level aggregate budget can never embed a single
            // unbounded patch that pushes the document past MongoDB's 16 MB
            // BSON ceiling (#1841). When the clamp actually cuts the patch,
            // `patchTruncated: true` is mirrored so the flag is never stale.
            if (k === 'patch' && typeof v === 'string') {
                const clamped = clampPatchForPersistWithFlag(v);
                fields.patch = clamped.patch;
                patchWasClamped = clamped.truncated;
                continue;
            }
            fields[k] = v;
        }
        if (patchWasClamped) {
            fields.patchTruncated = true;
        }
        return fields;
    }

    private translateFileBulkOp(
        prUuid: string,
        organizationId: string,
        op: Extract<FileBulkOp, { kind: 'addSuggestions' }>,
    ): mongoose.mongo.AnyBulkWriteOperation<PullRequestsModel> {
        // `uuid` is exposed on the entity by the simple-mapper as
        // `_id.toString()`. The doc itself only carries `_id`, so the
        // bulk filter must use `_id` — Mongoose auto-casts the string
        // to ObjectId on the way in. This mirrors `update(...)` above
        // and is the same trick `addFileToPullRequest` uses.
        //
        // `organizationId` is ANDed in for tenant isolation: an
        // ObjectId is globally unique, but defense-in-depth prevents
        // a stale uuid (e.g. from a swapped context) from ever
        // matching a doc that belongs to another tenant.
        const prFilter = {
            _id: prUuid,
            organizationId,
        } as Record<string, unknown>;
        return {
            updateOne: {
                filter: { ...prFilter, 'files.id': op.fileId },
                update: {
                    $push: {
                        'files.$.suggestions': {
                            $each: op.suggestions as any[],
                        },
                    },
                },
            },
        };
    }

    /**
     * Stable ObjectId-shaped generator for file sub-documents. Mongo's native
     * generated ids are unavailable in a shape bulk writes can reference.
     */
    newSubDocumentId(): string {
        return new mongoose.Types.ObjectId().toString();
    }

    /**
     * Generates ids for suggestion sub-documents. The fine-tuning ingest path
     * filters suggestion ids by UUID, so ObjectId hex strings were silently
     * dropped before embedding (#1846).
     */
    newSuggestionId(): string {
        return crypto.randomUUID();
    }

    async addSuggestionToFile(
        fileId: string,
        newSuggestion: Omit<ISuggestion, 'id'> & { id?: string },
        pullRequestNumber: number,
        repositoryName: string,
        organizationAndTeamData: OrganizationAndTeamData,
    ): Promise<PullRequestsEntity | null> {
        const suggestionWithId = {
            ...newSuggestion,
            id: newSuggestion.id || this.newSuggestionId(),
        };

        const doc = await this.pullRequestsModel
            .findOneAndUpdate(
                {
                    'number': pullRequestNumber,
                    'repository.name': repositoryName,
                    'organizationId': organizationAndTeamData.organizationId,
                    'files.id': fileId,
                },
                {
                    $push: {
                        'files.$.suggestions': suggestionWithId,
                    },
                },
                { returnDocument: 'after' },
            )
            .exec();

        return doc ? mapSimpleModelToEntity(doc, PullRequestsEntity) : null;
    }

    async findRecentByRepositoryId(
        organizationId: string,
        repositoryId: string,
        limit: number = 10,
    ): Promise<PullRequestsEntity[]> {
        const docs = await this.pullRequestsModel
            .find({
                'organizationId': organizationId,
                'repository.id': repositoryId,
            })
            .sort({ openedAt: -1, createdAt: -1 })
            .limit(limit)
            .lean()
            .exec();

        return mapSimpleModelsToEntities(docs, PullRequestsEntity);
    }
    //#endregion

    //#region Update
    async update(
        pullRequest: PullRequestsEntity,
        updateData: Omit<Partial<IPullRequests>, 'uuid' | 'id'>,
    ): Promise<PullRequestsEntity | null> {
        // Tenant-scoped: the entity always carries `organizationId`
        // (schema `required: true`), so AND-ing it into the filter
        // closes a defense-in-depth gap without changing the
        // signature for any caller. A stale or swapped entity from
        // another tenant can no longer accidentally write here.
        const filter: Record<string, unknown> = { _id: pullRequest.uuid };
        if (pullRequest.organizationId) {
            filter.organizationId = pullRequest.organizationId;
        }
        // The PR comes back without its files, commits and PR-level
        // suggestions: no caller reads them from here, and they are what makes
        // the document weigh hundreds of KB to MB.
        const doc = await this.pullRequestsModel
            .findOneAndUpdate(
                filter,
                { $set: updateData },
                {
                    returnDocument: 'after',
                    projection: { files: 0, commits: 0, prLevelSuggestions: 0 },
                },
            )
            .lean();
        return doc ? mapSimpleModelToEntity(doc, PullRequestsEntity) : null;
    }

    async updateIfLifecycleUnchanged(
        pullRequest: PullRequestsEntity,
        expected: StoredPullRequestLifecycle,
        updateData: Omit<Partial<IPullRequests>, 'uuid' | 'id'>,
    ): Promise<PullRequestsEntity | null> {
        // A missing field reads as its empty value, so either matches it.
        const same = (value: unknown, empty: unknown) =>
            value === undefined || value === null || value === empty
                ? { $in: [empty, null] }
                : value;
        const filter: Record<string, unknown> = {
            _id: pullRequest.uuid,
            status: same(expected.status, ''),
            merged: same(expected.merged, false),
            closedAt: same(expected.closedAt, ''),
        };
        if (pullRequest.organizationId) {
            filter.organizationId = pullRequest.organizationId;
        }
        const doc = await this.pullRequestsModel
            .findOneAndUpdate(
                filter,
                { $set: updateData },
                {
                    returnDocument: 'after',
                    projection: { files: 0, commits: 0, prLevelSuggestions: 0 },
                },
            )
            .lean();
        return doc ? mapSimpleModelToEntity(doc, PullRequestsEntity) : null;
    }

    async findLifecycle(
        pullRequest: PullRequestsEntity,
    ): Promise<StoredPullRequestLifecycle | null> {
        const filter: Record<string, unknown> = { _id: pullRequest.uuid };
        if (pullRequest.organizationId) {
            filter.organizationId = pullRequest.organizationId;
        }
        const doc = await this.pullRequestsModel
            .findOne(filter, { status: 1, merged: 1, closedAt: 1 })
            .lean<StoredPullRequestLifecycle>()
            .exec();
        return doc
            ? { status: doc.status, merged: doc.merged, closedAt: doc.closedAt }
            : null;
    }

    async appendPrLevelSuggestions(
        pullRequest: PullRequestsEntity,
        suggestions: ISuggestionByPR[],
    ): Promise<PullRequestsEntity | null> {
        // Appended in one statement, targeted at the document the identity
        // lookup resolved: a re-read followed by a whole-array `$set` drops
        // whatever a concurrent writer added between the read and the write,
        // and a target resolved by repository NAME can be another repository's
        // document when two of them share one (#2076 review).
        const filter: Record<string, unknown> = { _id: pullRequest.uuid };
        if (pullRequest.organizationId) {
            filter.organizationId = pullRequest.organizationId;
        }
        const doc = await this.pullRequestsModel.findOneAndUpdate(
            filter,
            {
                $push: { prLevelSuggestions: { $each: suggestions } },
                $set: { updatedAt: new Date().toISOString() },
            },
            { returnDocument: 'after' },
        );
        return doc ? mapSimpleModelToEntity(doc, PullRequestsEntity) : null;
    }

    async updateFile(
        fileId: string,
        updateData: Partial<IFile>,
        organizationAndTeamData: OrganizationAndTeamData,
    ): Promise<PullRequestsEntity | null> {
        const sanitizedUpdateData =
            this.sanitizeCodeReviewConfigData(updateData);

        const doc = await this.pullRequestsModel
            .findOneAndUpdate(
                {
                    'files.id': fileId,
                    'organizationId': organizationAndTeamData.organizationId,
                },
                {
                    $set: Object.entries(sanitizedUpdateData).reduce(
                        (acc, [key, value]) => ({
                            ...acc,
                            [`files.$.${key}`]: value,
                        }),
                        {
                            'files.$.updatedAt': new Date().toISOString(),
                        },
                    ),
                },
                { returnDocument: 'after' },
            )
            .exec();

        return doc ? mapSimpleModelToEntity(doc, PullRequestsEntity) : null;
    }

    private sanitizeCodeReviewConfigData(
        updateData: Partial<IFile>,
    ): Partial<IFile> {
        const sanitizedData: Partial<IFile> = {};

        Object.keys(updateData).forEach((key) => {
            if (key === 'reviewMode') {
                if (
                    updateData.reviewMode &&
                    updateData.reviewMode.toString() !== ''
                ) {
                    sanitizedData.reviewMode = updateData.reviewMode;
                }
            } else if (key === 'codeReviewModelUsed') {
                if (typeof updateData.codeReviewModelUsed === 'object') {
                    const modelUsed: any = {};

                    if (
                        updateData.codeReviewModelUsed.generateSuggestions &&
                        updateData.codeReviewModelUsed.generateSuggestions.toString() !==
                            ''
                    ) {
                        modelUsed.generateSuggestions =
                            updateData.codeReviewModelUsed.generateSuggestions;
                    }

                    if (
                        updateData.codeReviewModelUsed.safeguard &&
                        updateData.codeReviewModelUsed.safeguard.toString() !==
                            ''
                    ) {
                        modelUsed.safeguard =
                            updateData.codeReviewModelUsed.safeguard;
                    }

                    if (Object.keys(modelUsed).length > 0) {
                        sanitizedData.codeReviewModelUsed = modelUsed;
                    }
                }
            } else {
                (sanitizedData as any)[key] = (updateData as any)[key];
            }
        });

        return sanitizedData;
    }

    async updateSuggestion(
        suggestionId: string,
        updateData: Partial<ISuggestion>,
        organizationAndTeamData: OrganizationAndTeamData,
        options?: UpdateSuggestionOptions,
    ): Promise<PullRequestsEntity | null> {
        const path = (key: string) =>
            `files.$[file].suggestions.$[suggestion].${key}`;
        const updateFields = Object.entries(updateData).reduce(
            (acc, [key, value]) => {
                acc[path(key)] = value;
                return acc;
            },
            {},
        );
        // Adding nothing changes nothing, yet still rewrites the document.
        const addToSet = Object.entries(options?.addToSet ?? {}).filter(
            ([, values]) => values?.length,
        );
        const update = {
            ...(Object.keys(updateFields).length ? { $set: updateFields } : {}),
            ...(addToSet.length
                ? {
                      $addToSet: Object.fromEntries(
                          addToSet.map(([key, values]) => [
                              path(key),
                              { $each: values },
                          ]),
                      ),
                  }
                : {}),
            ...(options?.unset?.length
                ? {
                      $unset: Object.fromEntries(
                          options.unset.map((key) => [path(key), '']),
                      ),
                  }
                : {}),
        };

        // With a condition, a suggestion that fails it matches nothing: a
        // concurrent check that already wrote a higher status, more fixed
        // locations or a record where there was none keeps what it wrote.
        const excluded = options?.implementationStatusNotIn;
        const guard = suggestionGuard('', {
            locationsSize: options?.implementedLocationsSize,
            recordIsNull: options?.implementationCheckIsNull,
        });
        const conditions = {
            ...(excluded ? { implementationStatus: { $nin: excluded } } : {}),
            ...guard,
        };
        const suggestionMatch = Object.keys(conditions).length
            ? { id: suggestionId, ...conditions }
            : null;

        // An _id that is not an ObjectId would throw a CastError and lose the
        // write; such a PR is found by the suggestion id alone, as before.
        const pullRequestFilter =
            options?.pullRequestId &&
            mongoose.Types.ObjectId.isValid(options.pullRequestId)
                ? { _id: options.pullRequestId }
                : {};
        const projection = options?.projection?.length
            ? Object.fromEntries(options.projection.map((path) => [path, 1]))
            : options?.returnDocument === false
              ? { _id: 1 }
              : undefined;

        // Nothing to change: the stored suggestion is read, not rewritten
        // (an empty update would still have mongoose bump updatedAt).
        if (!Object.keys(update).length) {
            const found = await this.pullRequestsModel
                .findOne(
                    {
                        ...pullRequestFilter,
                        'files.suggestions': suggestionMatch
                            ? { $elemMatch: suggestionMatch }
                            : { $elemMatch: { id: suggestionId } },
                        'organizationId':
                            organizationAndTeamData.organizationId,
                    },
                    projection,
                )
                .lean()
                .exec();
            return found
                ? mapSimpleModelToEntity(found as any, PullRequestsEntity)
                : null;
        }

        const doc = await this.pullRequestsModel
            .findOneAndUpdate(
                suggestionMatch
                    ? {
                          ...pullRequestFilter,
                          'organizationId':
                              organizationAndTeamData.organizationId,
                          'files.suggestions': { $elemMatch: suggestionMatch },
                      }
                    : {
                          ...pullRequestFilter,
                          'files.suggestions.id': suggestionId,
                          'organizationId':
                              organizationAndTeamData.organizationId,
                      },
                update,
                {
                    arrayFilters: suggestionMatch
                        ? [
                              {
                                  'file.suggestions': {
                                      $elemMatch: suggestionMatch,
                                  },
                              },
                              {
                                  'suggestion.id': suggestionId,
                                  ...(excluded
                                      ? {
                                            'suggestion.implementationStatus': {
                                                $nin: excluded,
                                            },
                                        }
                                      : {}),
                                  ...suggestionGuard('suggestion.', {
                                      locationsSize:
                                          options?.implementedLocationsSize,
                                      recordIsNull:
                                          options?.implementationCheckIsNull,
                                  }),
                              },
                          ]
                        : [
                              { 'file.suggestions.id': suggestionId },
                              { 'suggestion.id': suggestionId },
                          ],
                    returnDocument: 'after',
                    // Callers that only need to know a suggestion was written
                    // skip the whole PR document coming back. Paths asked for
                    // win: dropping them would hand back only the id.
                    ...(projection ? { projection } : {}),
                },
            )
            .exec();

        return doc ? mapSimpleModelToEntity(doc, PullRequestsEntity) : null;
    }

    /**
     * Changes several suggestions of one PR in a single update, so the
     * document is rewritten once instead of once per suggestion. Returns the
     * document after the write, reduced to `projection` (only its `_id` when
     * none is asked for). A write that changes nothing only reads.
     */
    async updateSuggestionsOfPullRequest(
        writes: SuggestionWrite[],
        organizationAndTeamData: OrganizationAndTeamData,
        options: { pullRequestId?: string; projection?: string[] },
    ): Promise<PullRequestsEntity | null> {
        const ids = [...new Set(writes.map((write) => write.id))];
        if (!ids.length) return null;

        const $set: Record<string, unknown> = {};
        const $unset: Record<string, ''> = {};
        const $addToSet: Record<string, { $each: string[] }> = {};
        const arrayFilters: Record<string, unknown>[] = [];
        // Suggestion ids are not legal filter identifiers: each write gets
        // its own by position.
        writes.forEach((write, i) => {
            const at = (name: string) => (key: string) =>
                `files.$[file].suggestions.$[${name}].${key}`;
            const own = at(`s${i}`);
            let used = false;
            for (const [key, value] of Object.entries(write.set ?? {})) {
                $set[own(key)] = value;
                used = true;
            }
            for (const key of write.unset ?? []) {
                $unset[own(key)] = '';
                used = true;
            }
            for (const [key, values] of Object.entries(write.addToSet ?? {})) {
                if (!values?.length) continue;
                $addToSet[own(key)] = { $each: values };
                used = true;
            }
            if (used) {
                arrayFilters.push({
                    [`s${i}.id`]: write.id,
                    ...suggestionGuard(`s${i}.`, {
                        locationsSize: write.locationsSize,
                    }),
                });
            }
            if (write.raise) {
                const raise = at(`r${i}`);
                $set[raise('implementationStatus')] = write.raise.status;
                $set[raise('updatedAt')] = write.raise.updatedAt;
                arrayFilters.push({
                    [`r${i}.id`]: write.id,
                    [`r${i}.implementationStatus`]: {
                        $nin: write.raise.notIn,
                    },
                });
            }
        });

        const pullRequestFilter =
            options.pullRequestId &&
            mongoose.Types.ObjectId.isValid(options.pullRequestId)
                ? { _id: options.pullRequestId }
                : {};
        const filter = {
            ...pullRequestFilter,
            'files.suggestions.id': { $in: ids },
            'organizationId': organizationAndTeamData.organizationId,
        };
        const projection = options.projection?.length
            ? Object.fromEntries(options.projection.map((path) => [path, 1]))
            : { _id: 1 };

        if (!arrayFilters.length) {
            const found = await this.pullRequestsModel
                .findOne(filter, projection)
                .lean()
                .exec();
            return found
                ? mapSimpleModelToEntity(found as any, PullRequestsEntity)
                : null;
        }

        const doc = await this.pullRequestsModel
            .findOneAndUpdate(
                filter,
                {
                    ...(Object.keys($set).length ? { $set } : {}),
                    ...(Object.keys($unset).length ? { $unset } : {}),
                    ...(Object.keys($addToSet).length ? { $addToSet } : {}),
                },
                {
                    arrayFilters: [
                        { 'file.suggestions.id': { $in: ids } },
                        ...arrayFilters,
                    ],
                    returnDocument: 'after',
                    projection,
                },
            )
            .exec();

        return doc ? mapSimpleModelToEntity(doc, PullRequestsEntity) : null;
    }

    async updateSyncedSuggestionsFlag(
        pullRequestNumbers: number[],
        repositoryId: string,
        organizationId: string,
        synced: boolean,
    ): Promise<void> {
        const validNumbers = pullRequestNumbers.filter(
            (n) => typeof n === 'number',
        );

        if (!validNumbers?.length) {
            return null;
        }

        const filter = {
            'number': { $in: validNumbers },
            'repository.id': repositoryId,
            'organizationId': organizationId,
        };

        const update = { $set: { syncedEmbeddedSuggestions: synced } };

        await this.pullRequestsModel.updateMany(filter, update);
    }

    async updateSyncedWithIssuesFlag(
        prNumber: number,
        repositoryId: string,
        organizationId: string,
        synced: boolean,
    ): Promise<void> {
        if (!prNumber) {
            return null;
        }

        const filter = {
            'number': prNumber,
            'repository.id': repositoryId,
            'organizationId': organizationId,
        };

        const update = { $set: { syncedWithIssues: synced } };

        await this.pullRequestsModel.updateOne(filter, update);
    }
    //#endregion
}
