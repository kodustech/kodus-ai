import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';

import { createLogger } from '@libs/core/log/logger';

import {
    BusinessValidationRunModel,
    type RunAuthor,
    type RunComment,
    type RunReference,
    type RunTask,
    type RunNotJudged,
    type RunThinTask,
    type RunTimeout,
} from './validation-run.model';
import type { PullRequestRuns } from './pull-request-view';
import { standingRank } from './run-classification';
import { MONGO_QUERY_MAX_TIME_MS } from '@libs/core/infrastructure/database/mongo/query-timeout';

export interface ValidationRunRecord {
    id: string;
    organizationId: string;
    teamId?: string;
    repositoryId?: string;
    repositoryName?: string;
    pullRequestNumber?: number;
    pullRequestTitle?: string;
    platformType?: string;
    door: string;
    trigger?: string;
    headSha?: string;
    outcome: string;
    skipReason?: string;
    timeout?: RunTimeout;
    notJudged?: RunNotJudged[];
    thinTasks?: RunThinTask[];
    passed?: boolean;
    references: RunReference[];
    attempts: Array<{
        reference: string;
        tracker: string;
        status: string;
        message?: string;
    }>;
    trackers: string[];
    tasks: RunTask[];
    unseenFiles: string[];
    author?: RunAuthor;
    comment?: RunComment;
    checkRunId?: string;
    pendingRecheck?: boolean;
    pendingSince?: Date;
    previewId?: string;
    /** The author the PR's earliest run named, on a run read per PR. */
    firstAuthor?: RunAuthor;
    createdAt: Date;
}

export type NewValidationRun = Omit<ValidationRunRecord, 'id' | 'createdAt'>;

export interface RunFilter {
    teamId?: string;
    repositoryIds?: string[];
    /** The repository the Cockpit's picker chose, as `owner/name` or `name`. */
    repositoryName?: string;
}

/** The most PRs one range reads, newest first: far past a month of a busy org. */
const MAX_PULL_REQUESTS = 10_000;

/**
 * The runs one reader may see. `repositoryIds` is the reader's repository
 * scope: a query that adds its own `repositoryId` condition puts it first,
 * so this one wins.
 */
function scope(organizationId: string, filter: RunFilter) {
    const name = filter.repositoryName?.split('/').pop();
    return {
        organizationId,
        ...(filter.teamId ? { teamId: filter.teamId } : {}),
        ...(filter.repositoryIds?.length
            ? { repositoryId: { $in: filter.repositoryIds } }
            : {}),
        ...(name
            ? {
                  repositoryName: {
                      $in: [...new Set([filter.repositoryName, name])],
                  },
              }
            : {}),
    };
}

/** How a run found its task and where it wrote: what the card and support read, not the Cockpit. */
const TRACKING_FIELDS_LEFT_OUT = {
    references: 0,
    attempts: 0,
    trackers: 0,
    unseenFiles: 0,
    comment: 0,
    checkRunId: 0,
    // previewId stays: a posted preview is a verdict on the PR (standingRank).
} as const;

/** Runs that wrote to the PR: any door but the CLI, or a posted preview. */
const ON_THE_PR = {
    $or: [
        { door: { $ne: 'cli' } },
        { previewId: { $exists: true, $nin: [null, ''] } },
    ],
};

/** How far before a range the standing grouping looks for a PR's verdict. */
const STANDING_LOOKBACK_MS = 90 * 24 * 60 * 60 * 1000;

/** `standingRank` in Mongo: a verdict on the PR 2, a CLI verdict 1, a skip 0. */
const STANDING_RANK = {
    $cond: [
        { $eq: ['$outcome', 'skipped'] },
        0,
        {
            $cond: [
                {
                    $and: [
                        { $eq: ['$door', 'cli'] },
                        { $not: [{ $ifNull: ['$previewId', false] }] },
                    ],
                },
                1,
                2,
            ],
        },
    ],
};

/** Reads and writes business-logic validation runs. Writes never fail a review. */
@Injectable()
export class ValidationRunRepository {
    private readonly logger = createLogger(ValidationRunRepository.name);

    constructor(
        @InjectModel(BusinessValidationRunModel.name)
        private readonly model: Model<BusinessValidationRunModel>,
    ) {}

    async create(run: NewValidationRun): Promise<string | undefined> {
        try {
            const [doc] = await this.model.insertMany([run]);
            return doc ? String(doc._id) : undefined;
        } catch (error) {
            this.logger.warn({
                message: 'Could not record the business validation run',
                context: ValidationRunRepository.name,
                error,
                metadata: {
                    organizationId: run.organizationId,
                    pullRequest: run.pullRequestNumber,
                },
            });
            return undefined;
        }
    }

    async update(
        id: string,
        patch: Partial<
            Pick<
                ValidationRunRecord,
                'comment' | 'checkRunId' | 'tasks' | 'passed' | 'pendingRecheck'
            >
        >,
    ): Promise<void> {
        try {
            await this.model.updateOne({ _id: id }, { $set: patch }).exec();
        } catch (error) {
            this.logger.warn({
                message: 'Could not update the business validation run',
                context: ValidationRunRepository.name,
                error,
                metadata: { id },
            });
        }
    }

    /** Whether a "Test on a pull request" preview was posted already. */
    async previewPosted(
        organizationId: string,
        previewId: string,
    ): Promise<boolean> {
        return !!(await this.model.exists({
            organizationId: { $eq: String(organizationId) },
            previewId: { $eq: String(previewId) },
        }));
    }

    /** The PR's last run that wrote a comment or a verdict: the one a re-check or a reply builds on. */
    async latestForPullRequest(params: {
        organizationId: string;
        repositoryId: string;
        pullRequestNumber: number;
        withComment?: boolean;
        outcome?: string;
    }): Promise<ValidationRunRecord | undefined> {
        const doc = await this.model
            .findOne({
                organizationId: params.organizationId,
                repositoryId: params.repositoryId,
                pullRequestNumber: params.pullRequestNumber,
                ...(params.withComment ? { comment: { $exists: true } } : {}),
                ...(params.outcome ? { outcome: params.outcome } : {}),
            })
            .sort({ createdAt: -1 })
            .lean()
            .exec();
        return doc ? toRecord(doc) : undefined;
    }

    async forPullRequest(params: {
        organizationId: string;
        repositoryId: string;
        pullRequestNumber: number;
    }): Promise<ValidationRunRecord[]> {
        const docs = await this.model
            .find(params)
            .sort({ createdAt: -1 })
            .limit(50)
            .lean()
            .exec();
        return docs.map(toRecord);
    }

    /**
     * What the PR page reads (#2763): the run that stands for the PR's result
     * (`standingRank`), a newer skipped re-check if there is one, how many
     * runs there were, and the last validated one before the standing run,
     * each on `idx_pull_request`.
     */
    async forPullRequestView(params: {
        organizationId: string;
        repositoryId: string;
        pullRequestNumber: number;
    }): Promise<PullRequestRuns> {
        const verdict = {
            createdAt: 1,
            headSha: 1,
            door: 1,
            previewId: 1,
            outcome: 1,
            skipReason: 1,
            timeout: 1,
            notJudged: 1,
            thinTasks: 1,
            passed: 1,
            tasks: 1,
        };
        const newestWhere = (extra: Record<string, unknown> = {}) =>
            this.model
                .findOne({ ...params, ...extra }, verdict)
                .sort({ createdAt: -1 })
                .lean()
                .exec();
        const newest = await newestWhere();
        if (!newest) {
            return { checks: 0 };
        }
        const newestRun = toRecord(newest);
        const rank = standingRank(newestRun);
        const onPr =
            rank === 2
                ? newest
                : await newestWhere({
                      outcome: { $ne: 'skipped' },
                      ...ON_THE_PR,
                  });
        const fromCli =
            onPr || rank === 1
                ? undefined
                : await newestWhere({ outcome: { $ne: 'skipped' } });
        const standing = onPr ?? (rank === 1 ? newest : fromCli) ?? newest;
        // A re-check skipped since the standing run, even when a CLI run
        // came after it: the card says the result above still stands.
        const skippedSince =
            standing === newest
                ? undefined
                : rank === 0
                  ? newest
                  : await newestWhere({
                        outcome: 'skipped',
                        createdAt: { $gt: standing.createdAt },
                    });
        const [checks, previousValidated] = await Promise.all([
            this.model.countDocuments(params).exec(),
            this.model
                .findOne(
                    {
                        ...params,
                        outcome: 'validated',
                        // Progress against the PR's own history: a CLI run
                        // never wrote there.
                        ...(onPr ? ON_THE_PR : {}),
                        createdAt: { $lt: standing.createdAt },
                    } as Record<string, unknown>,
                    { createdAt: 1, tasks: 1 },
                )
                .sort({ createdAt: -1 })
                .lean()
                .exec(),
        ]);
        return {
            latest: toRecord(standing),
            ...(skippedSince ? { skippedSince: toRecord(skippedSince) } : {}),
            ...(previousValidated
                ? { previousValidated: toRecord(previousValidated) }
                : {}),
            checks,
        };
    }

    /**
     * One run of each pull request in a range, grouped in Mongo: what the
     * card and the Cockpit count, one document per PR however many runs it
     * had. The newest, or with `standing` the run that stands for the PR's
     * result (`standingRank`: a skipped re-check doesn't replace a verdict).
     * Each carries `firstAuthor`, the author its earliest run named.
     */
    async latestPerPullRequest(
        organizationId: string,
        range: { from: Date; to?: Date },
        filter: RunFilter = {},
        {
            verdictsOnly = false,
            standing = false,
        }: { verdictsOnly?: boolean; standing?: boolean } = {},
    ): Promise<ValidationRunRecord[]> {
        const docs = await this.model
            .aggregate([
                {
                    $match: {
                        repositoryId: { $exists: true, $ne: null },
                        ...scope(organizationId, filter),
                        createdAt: {
                            // Standing: earlier runs too, so a PR whose
                            // verdict came before the range isn't read off a
                            // skip inside it.
                            $gte: standing
                                ? new Date(
                                      range.from.getTime() -
                                          STANDING_LOOKBACK_MS,
                                  )
                                : range.from,
                            ...(range.to ? { $lte: range.to } : {}),
                        },
                        pullRequestNumber: { $exists: true, $ne: null },
                    },
                },
                // The Cockpit reads verdicts, not how the task was found:
                // what it never reads stays in Mongo.
                ...(verdictsOnly
                    ? [{ $project: TRACKING_FIELDS_LEFT_OUT }]
                    : []),
                { $sort: { createdAt: -1, _id: -1 } },
                {
                    $group: {
                        _id: {
                            repositoryId: '$repositoryId',
                            pullRequestNumber: '$pullRequestNumber',
                        },
                        // Standing: the highest rank, newest within it. An
                        // object's $max compares its fields in order.
                        latest: standing
                            ? {
                                  $max: {
                                      rank: STANDING_RANK,
                                      createdAt: '$createdAt',
                                      run: '$$ROOT',
                                  },
                              }
                            : { $first: '$$ROOT' },
                        authors: {
                            $push: { $ifNull: ['$author', '$$REMOVE'] },
                        },
                    },
                },
                // A PR counts in the range when the run it stands on is in
                // it: a skip after an earlier verdict changed nothing.
                ...(standing
                    ? [{ $match: { 'latest.createdAt': { $gte: range.from } } }]
                    : []),
                {
                    $replaceRoot: {
                        newRoot: {
                            $mergeObjects: [
                                standing ? '$latest.run' : '$latest',
                                {
                                    firstAuthor: {
                                        $arrayElemAt: ['$authors', -1],
                                    },
                                },
                            ],
                        },
                    },
                },
                { $sort: { createdAt: -1, _id: -1 } },
                { $limit: MAX_PULL_REQUESTS },
            ])
            .allowDiskUse(true)
            .option({ maxTimeMS: MONGO_QUERY_MAX_TIME_MS })
            .exec();
        return docs.map(toRecord);
    }

    /**
     * The few runs the card reads besides each PR's newest: the last task
     * read, the last run the tracker failed and the last it answered, the
     * first failure since, and the last issue read. With the newest per PR,
     * they are all `summarizeStatus` needs.
     */
    async statusSignals(
        organizationId: string,
        since: Date,
        filter: RunFilter = {},
    ): Promise<ValidationRunRecord[]> {
        const base = {
            ...scope(organizationId, filter),
            createdAt: { $gte: since },
        };
        const newest = (query: Record<string, unknown>, limit = 1) =>
            this.model
                .find({ ...base, ...query })
                .sort({ createdAt: -1 })
                .limit(limit)
                .lean()
                .exec();
        const unavailable = {
            outcome: 'skipped',
            skipReason: 'tracker_unavailable',
        };
        const [read, failed, answered, issues] = await Promise.all([
            newest({ 'tasks.0': { $exists: true } }),
            newest(unavailable),
            newest({
                $or: [
                    { outcome: { $ne: 'skipped' } },
                    {
                        skipReason: { $ne: 'tracker_unavailable' },
                        attempts: { $elemMatch: { status: { $ne: 'error' } } },
                    },
                ],
            }),
            newest(
                {
                    'references.kind': 'git_issue',
                    'attempts.status': 'found',
                },
                20,
            ),
        ]);
        const lastAnswered = answered[0]?.createdAt;
        const firstFailure = await this.model
            .find({
                ...base,
                ...unavailable,
                ...(lastAnswered
                    ? { createdAt: { $gte: since, $gt: lastAnswered } }
                    : {}),
            })
            .sort({ createdAt: 1 })
            .limit(1)
            .lean()
            .exec();
        return [
            ...read,
            ...failed,
            ...answered,
            ...issues,
            ...firstFailure,
        ].map(toRecord);
    }

    /**
     * Takes one run skipped because a tracker was down (UC-22), so only one
     * worker re-checks it. Runs too fresh to retry, or too old to matter,
     * stay where they are.
     */
    async claimPendingRecheck(window: {
        notBefore: Date;
        notAfter: Date;
    }): Promise<ValidationRunRecord | undefined> {
        const doc = await this.model
            .findOneAndUpdate(
                {
                    pendingRecheck: true,
                    createdAt: { $lte: window.notAfter },
                    // Counted from the first skip; runs recorded before
                    // `pendingSince` count from their own creation.
                    $or: [
                        { pendingSince: { $gte: window.notBefore } },
                        {
                            pendingSince: { $exists: false },
                            createdAt: { $gte: window.notBefore },
                        },
                    ],
                },
                { $set: { pendingRecheck: false } },
                { sort: { createdAt: 1 }, returnDocument: 'after' },
            )
            .lean()
            .exec();
        return doc ? toRecord(doc) : undefined;
    }

    async clearPendingRecheck(params: {
        organizationId: string;
        repositoryId?: string;
        pullRequestNumber?: number;
    }): Promise<void> {
        await this.model
            .updateMany(
                { ...params, pendingRecheck: true },
                { $set: { pendingRecheck: false } },
            )
            .exec()
            .catch(() => undefined);
    }
}

function toRecord(doc: any): ValidationRunRecord {
    const { _id, __v, updatedAt: _updatedAt, ...rest } = doc;
    return { ...rest, id: String(_id) } as ValidationRunRecord;
}
