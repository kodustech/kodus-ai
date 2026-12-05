import { Injectable } from '@nestjs/common';
import { InjectConnection } from '@nestjs/mongoose';
import { InjectDataSource } from '@nestjs/typeorm';
import { Connection } from 'mongoose';
import { DataSource } from 'typeorm';

import {
    MONGO_DELETION_REGISTRY,
    MONGO_USER_KEYED_COLLECTIONS,
} from '@libs/data-deletion/infrastructure/registry/mongo-deletion.registry';

import {
    DeletionStep,
    DeletionStepContext,
    DeletionStepOutcome,
} from '../deletion-step';

const BATCH = 1_000;

/**
 * Deletes the organization's documents from every registered collection, in
 * batches of ids so no single delete holds a large collection for long.
 * Progress is saved after every batch. The time-series log collection is
 * deleted by its metaField filter. Collections keyed by user are deleted by
 * the organization's user ids, read before the `postgres` step removes them.
 */
@Injectable()
export class MongoStep implements DeletionStep {
    readonly name = 'mongo';

    constructor(
        @InjectConnection() private readonly connection: Connection,
        @InjectDataSource()
        private readonly dataSource: Pick<DataSource, 'query'>,
    ) {}

    async run(context: DeletionStepContext): Promise<DeletionStepOutcome> {
        const { organizationId } = context;
        const deleted: Record<string, number> = {
            ...((context.state?.data?.deleted as Record<string, number>) ?? {}),
        };
        const add = (collection: string, n: number) => {
            deleted[collection] = (deleted[collection] ?? 0) + n;
        };

        for (const target of MONGO_DELETION_REGISTRY) {
            const collection = this.connection.collection(target.collection);
            const filter = { [target.path]: organizationId };

            if (target.timeSeries) {
                const { deletedCount } = await collection.deleteMany(filter);
                add(target.collection, deletedCount);
                await context.checkpoint({ deleted });
                continue;
            }

            for (;;) {
                const ids = (
                    await collection
                        .find(filter, { projection: { _id: 1 } })
                        .limit(BATCH)
                        .toArray()
                ).map((doc) => doc._id);
                if (!ids.length) break;
                const { deletedCount } = await collection.deleteMany({
                    _id: { $in: ids },
                });
                add(target.collection, deletedCount);
                await context.checkpoint({ deleted });
            }
        }

        const users: { uuid: string }[] = await this.dataSource.query(
            `SELECT uuid FROM users WHERE organization_id = $1`,
            [organizationId],
        );
        const userIds = users.map((u) => u.uuid);
        if (userIds.length) {
            for (const target of MONGO_USER_KEYED_COLLECTIONS) {
                const { deletedCount } = await this.connection
                    .collection(target.collection)
                    .deleteMany({ [target.path]: { $in: userIds } });
                add(target.collection, deletedCount);
            }
        }

        context.report.mongo = deleted;
        return { status: 'done', data: { deleted } };
    }
}
