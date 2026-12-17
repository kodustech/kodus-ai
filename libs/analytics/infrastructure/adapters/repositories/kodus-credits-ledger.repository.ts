import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';

import {
    IKodusCreditsLedgerRepository,
    JournalResult,
    KodusCreditCharge,
    KodusCreditChargeEntry,
    KodusRoutedSpan,
} from '@libs/analytics/domain/credits/contracts/kodus-credits-ledger.repository.contract';
import { MONGO_LONG_QUERY_MAX_TIME_MS } from '@libs/core/infrastructure/database/mongo/query-timeout';

import {
    KodusCreditChargeModel,
    KodusCreditSweepStateModel,
} from './schemas/kodusCreditCharge.model';
import { ObservabilityTelemetryModel } from './schemas/observabilityTelemetry.model';

/** A span whose response model is a Kodus one (`kodus:<model>`). */
const KODUS_ROUTED_SPAN_EXPR = {
    $regexMatch: {
        input: {
            $ifNull: [
                {
                    $getField: {
                        field: 'gen_ai.response.model',
                        input: '$attributes',
                    },
                },
                '',
            ],
        },
        regex: '^kodus:',
    },
};

@Injectable()
export class KodusCreditsLedgerRepository implements IKodusCreditsLedgerRepository {
    constructor(
        @InjectModel(ObservabilityTelemetryModel.name)
        private readonly telemetryModel: Model<ObservabilityTelemetryModel>,
        @InjectModel(KodusCreditChargeModel.name)
        private readonly chargeModel: Model<KodusCreditChargeModel>,
        @InjectModel(KodusCreditSweepStateModel.name)
        private readonly sweepStateModel: Model<KodusCreditSweepStateModel>,
    ) {}

    // Migrations can finish after a refused build. Do not cache success:
    // a dropped index must suspend billing until operators restore uniqueness.
    private async requireSpanIndex(): Promise<void> {
        const indexes = await this.chargeModel.collection.indexes();
        const index = indexes.find(
            (candidate) =>
                candidate.unique === true &&
                !candidate.partialFilterExpression &&
                !candidate.sparse &&
                !candidate.hidden &&
                !candidate.buildUUID &&
                Object.keys(candidate.key).length === 1 &&
                candidate.key.spanId === 1,
        );
        if (!index?.name) {
            throw new Error('Kodus credits require a unique spanId index');
        }
        // MongoDB can list a unique index before the build commits. A
        // point read with an explicit hint fails until it is usable.
        await this.chargeModel.collection.findOne(
            { spanId: '__index_readiness__' },
            { hint: index.name, projection: { _id: 1 } },
        );
    }

    async getSweepCursor(organizationId: string): Promise<Date | undefined> {
        const state = await this.sweepStateModel
            .findOne({ organizationId })
            .lean<{ cursor?: Date }>()
            .exec();
        return state?.cursor ? new Date(state.cursor) : undefined;
    }

    async saveSweepCursor(
        organizationId: string,
        cursor: Date,
        sweptAt: Date,
    ): Promise<void> {
        await this.sweepStateModel.updateOne(
            { organizationId },
            { $set: { cursor, lastSweepAt: sweptAt } },
            { upsert: true },
        );
    }

    async findKodusRoutedSpans(params: {
        organizationId: string;
        after: Date;
        publishedAfter?: Date;
        upTo: Date;
        limit: number;
    }): Promise<KodusRoutedSpan[]> {
        await this.requireSpanIndex();
        // An aggregation, not `find()`: the pipeline is handed to the driver
        // untouched (no schema casting of `$expr` / the undeclared
        // `timestamp` path), as every other telemetry read in libs/analytics.
        return (await this.telemetryModel
            .aggregate([
                {
                    $match: {
                        'attributes.organizationId': params.organizationId,
                        // Keep the ordinary event-time scan narrow. A WAL replay
                        // can publish an older call after that cursor has passed.
                        ...(params.publishedAfter
                            ? {
                                  $or: [
                                      {
                                          timestamp: {
                                              $gt: params.after,
                                              $lte: params.upTo,
                                          },
                                      },
                                      {
                                          kodusPublishedAt: {
                                              $gt: params.publishedAfter,
                                          },
                                          timestamp: {
                                              $gt: new Date(
                                                  params.publishedAfter.getTime() -
                                                      24 * 60 * 60 * 1000,
                                              ),
                                              $lte: params.after,
                                          },
                                      },
                                  ],
                              }
                            : {
                                  timestamp: {
                                      $gt: params.after,
                                      $lte: params.upTo,
                                  },
                              }),
                        'attributes.tu.total': { $gt: 0 },
                        '$expr': KODUS_ROUTED_SPAN_EXPR,
                    },
                },
                // The exporter stamps each insert attempt. Filter before
                // the join, preserving the event-time index and legacy spans.
                ...(params.publishedAfter
                    ? [
                          {
                              $match: {
                                  $or: [
                                      {
                                          kodusPublishedAt: {
                                              $gt: params.publishedAfter,
                                          },
                                      },
                                      { kodusPublishedAt: null },
                                      {
                                          timestamp: {
                                              $gt: params.publishedAfter,
                                          },
                                      },
                                  ],
                              },
                          },
                      ]
                    : []),
                { $sort: { timestamp: 1 } },
                // An overlap can contain a full page of already journaled
                // spans. Apply the cap only after the unique spanId lookup.
                { $set: { journalId: { $toString: '$_id' } } },
                {
                    $lookup: {
                        from: this.chargeModel.collection.name,
                        localField: 'journalId',
                        foreignField: 'spanId',
                        as: 'charges',
                    },
                },
                { $match: { 'charges.0': { $exists: false } } },
                { $limit: params.limit },
                {
                    $project: {
                        '_id': 1,
                        'correlationId': 1,
                        'timestamp': 1,
                        'attributes.teamId': 1,
                        'attributes.prNumber': 1,
                        'attributes.tu': 1,
                        'attributes.kodusReceipt': 1,
                    },
                },
            ])
            .option({ maxTimeMS: MONGO_LONG_QUERY_MAX_TIME_MS })
            .exec()) as KodusRoutedSpan[];
    }

    async journalCharges(
        entries: KodusCreditChargeEntry[],
    ): Promise<JournalResult> {
        await this.requireSpanIndex();
        // Unordered, one upsert per span: the journal is idempotent on
        // spanId, so a re-read of an overlap window inserts nothing.
        return (await this.chargeModel.bulkWrite(
            entries.map((entry) => ({
                updateOne: {
                    filter: { spanId: entry.spanId },
                    update: { $setOnInsert: entry },
                    upsert: true,
                },
            })) as Parameters<typeof this.chargeModel.bulkWrite>[0],
            { ordered: false },
        )) as JournalResult;
    }

    async findPendingCharges(
        organizationId: string,
        limit: number,
    ): Promise<KodusCreditCharge[]> {
        await this.requireSpanIndex();
        return (await this.chargeModel
            .find({ organizationId, status: 'pending' })
            .sort({ spanAt: 1 })
            .limit(limit)
            .lean()
            .exec()) as unknown as KodusCreditCharge[];
    }

    async markChargesDebited(
        organizationId: string,
        spanIds: string[],
        debitedAt: Date,
    ): Promise<void> {
        // Only the organization's pending charges move to debited: one
        // another pass already settled keeps its own debitedAt.
        await this.chargeModel.updateMany(
            { organizationId, spanId: { $in: spanIds }, status: 'pending' },
            { $set: { status: 'debited', debitedAt } },
        );
    }

    async recordChargeError(
        organizationId: string,
        spanIds: string[],
        message: string,
    ): Promise<void> {
        await this.chargeModel.updateMany(
            { organizationId, spanId: { $in: spanIds }, status: 'pending' },
            { $set: { lastError: message } },
        );
    }

    async listCharges(
        organizationId: string,
        options: { limit: number; before?: Date; prNumber?: number },
    ): Promise<KodusCreditCharge[]> {
        const filter: Record<string, unknown> = { organizationId };
        if (options.before) filter.spanAt = { $lt: options.before };
        if (typeof options.prNumber === 'number')
            filter.prNumber = options.prNumber;
        return (await this.chargeModel
            .find(filter)
            .sort({ spanAt: -1 })
            .limit(options.limit)
            .lean()
            .exec()) as unknown as KodusCreditCharge[];
    }
}
