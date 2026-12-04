import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, QueryFilter, Types } from 'mongoose';

import { MONGO_QUERY_MAX_TIME_MS } from '@libs/core/infrastructure/database/mongo/query-timeout';
import {
    IKodyRuleAutoPausesRepository,
    KodyRuleAutoPauseHistoryPage,
    KodyRuleAutoPauseHistoryQuery,
} from '@libs/kodyRules/domain/contracts/kodyRuleAutoPauses.repository.contract';
import { IKodyRuleAutoPauseRecord } from '@libs/kodyRules/domain/interfaces/kodyRules.interface';
import { KodyRuleAutoPauseModel } from '@libs/kodyRules/infrastructure/adapters/repositories/schemas/kodyRuleAutoPause.model';

@Injectable()
export class KodyRuleAutoPausesRepository
    implements IKodyRuleAutoPausesRepository
{
    constructor(
        @InjectModel(KodyRuleAutoPauseModel.name)
        private readonly autoPauseModel: Model<KodyRuleAutoPauseModel>,
    ) {}

    async recordPause(record: IKodyRuleAutoPauseRecord): Promise<void> {
        await this.autoPauseModel
            .updateOne(
                {
                    organizationId: record.organizationId,
                    ruleId: record.ruleId,
                    pausedAt: record.pausedAt,
                },
                { $setOnInsert: record },
                { upsert: true },
            )
            .exec();
    }

    async recordResume(input: {
        organizationId: string;
        ruleId: string;
        pausedAt: Date;
        resumedAt: Date;
        resumedBy: IKodyRuleAutoPauseRecord['resumedBy'];
    }): Promise<boolean> {
        const result = await this.autoPauseModel
            .updateOne(
                {
                    organizationId: input.organizationId,
                    ruleId: input.ruleId,
                    pausedAt: input.pausedAt,
                    resumedAt: null,
                },
                {
                    $set: {
                        resumedAt: input.resumedAt,
                        resumedBy: input.resumedBy,
                    },
                },
            )
            .exec();
        return result.modifiedCount > 0;
    }

    async findHistory(
        query: KodyRuleAutoPauseHistoryQuery,
    ): Promise<KodyRuleAutoPauseHistoryPage> {
        const scope: QueryFilter<KodyRuleAutoPauseModel> = {
            organizationId: query.organizationId,
            ...(query.repositoryIds
                ? { repositoryId: { $in: query.repositoryIds } }
                : {}),
            ...(query.directoryId ? { directoryId: query.directoryId } : {}),
        };
        const page: QueryFilter<KodyRuleAutoPauseModel> = query.after
            ? {
                  ...scope,
                  $or: [
                      { pausedAt: { $lt: query.after.pausedAt } },
                      {
                          pausedAt: query.after.pausedAt,
                          _id: { $lt: new Types.ObjectId(query.after.id) },
                      },
                  ],
              }
            : scope;

        const [rows, total, oldest] = await Promise.all([
            this.autoPauseModel
                .find(page)
                .sort({ pausedAt: -1, _id: -1 })
                .limit(query.limit)
                .lean()
                .maxTimeMS(MONGO_QUERY_MAX_TIME_MS)
                .exec(),
            this.autoPauseModel
                .countDocuments(scope)
                .maxTimeMS(MONGO_QUERY_MAX_TIME_MS)
                .exec(),
            this.autoPauseModel
                .findOne(scope)
                .sort({ pausedAt: 1 })
                .select({ pausedAt: 1 })
                .lean()
                .maxTimeMS(MONGO_QUERY_MAX_TIME_MS)
                .exec(),
        ]);

        return {
            records: rows.map(({ _id, ...row }) => ({
                ...(row as IKodyRuleAutoPauseRecord),
                id: String(_id),
            })),
            total,
            firstPausedAt: oldest?.pausedAt ?? null,
        };
    }
}
