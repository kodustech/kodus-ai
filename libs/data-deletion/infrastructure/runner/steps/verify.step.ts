import { Inject, Injectable, Optional } from '@nestjs/common';
import { InjectConnection } from '@nestjs/mongoose';
import { InjectDataSource } from '@nestjs/typeorm';
import { Connection } from 'mongoose';
import { DataSource } from 'typeorm';

import { createLogger } from '@libs/core/log/logger';
import { MONGO_DELETION_REGISTRY } from '@libs/data-deletion/infrastructure/registry/mongo-deletion.registry';
import {
    POSTGRES_DELETION_AFTER_USERS,
    POSTGRES_DELETION_BEFORE_USERS,
} from '@libs/data-deletion/infrastructure/registry/postgres-deletion.plan';

import {
    DELETION_CLOCK,
    DeletionClock,
    DeletionStep,
    DeletionStepContext,
    DeletionStepOutcome,
} from '../deletion-step';
import { MongoStep } from './mongo.step';
import { PostgresStep } from './postgres.step';
import { RuntimeStep } from './runtime.step';
import { WarehouseStep } from './warehouse.step';

/** Longer than the longest job timeout (1 h 45 min) plus the longest retry wait (1 h). */
export const VERIFY_AFTER_MS = 3 * 3_600_000;

/**
 * The second check behind the drain and the consumer drop: once anything
 * that could still have written has had time to, every registered store is
 * counted for the organization. A leftover is logged by store, purged
 * again, and checked again later; zero everywhere verifies the stores.
 */
@Injectable()
export class VerifyStep implements DeletionStep {
    readonly name = 'verify';
    private readonly logger = createLogger(VerifyStep.name);

    private readonly now: DeletionClock;

    constructor(
        @InjectConnection() private readonly mongo: Connection,
        @InjectDataSource()
        private readonly dataSource: Pick<DataSource, 'query'>,
        private readonly mongoStep: MongoStep,
        private readonly postgresStep: PostgresStep,
        private readonly warehouseStep: WarehouseStep,
        private readonly runtimeStep: RuntimeStep,
        @Optional()
        @Inject(DELETION_CLOCK)
        now?: DeletionClock,
    ) {
        this.now = now ?? (() => new Date());
    }

    async run(context: DeletionStepContext): Promise<DeletionStepOutcome> {
        const purgedAt = new Date(
            context.steps.postgres?.finishedAt ?? this.now().toISOString(),
        );
        const due = new Date(purgedAt.getTime() + VERIFY_AFTER_MS);
        if (this.now() < due) {
            return {
                status: 'wait',
                until: due,
                reason: 'waiting for late writers before counting',
            };
        }

        const leaks = await this.count(context.organizationId);
        context.report.verify = { checkedAt: this.now().toISOString(), leaks };
        if (!Object.keys(leaks).length) {
            return { status: 'done' };
        }

        this.logger.warn({
            message: 'Organization data found after the purge; purging again',
            context: VerifyStep.name,
            metadata: {
                deletionId: context.deletionId,
                deletedOrganizationId: context.organizationId,
                leaks,
            },
        });
        await this.mongoStep.run({ ...context, state: undefined });
        // Only for a Runtime leak: the purge logs, and its line could be
        // filed under the organization again.
        if (Object.keys(leaks).some((key) => key.startsWith('runtime.'))) {
            await this.runtimeStep.run({ ...context, state: undefined });
        }
        await this.postgresStep.run({ ...context, state: undefined });
        await this.warehouseStep.run({ ...context, state: undefined });
        return {
            status: 'wait',
            until: new Date(this.now().getTime() + VERIFY_AFTER_MS),
            reason: `leftovers in ${Object.keys(leaks).join(', ')}`,
        };
    }

    private async count(
        organizationId: string,
    ): Promise<Record<string, number>> {
        const leaks: Record<string, number> = {};
        for (const target of MONGO_DELETION_REGISTRY) {
            const n = await this.mongo
                .collection(target.collection)
                .countDocuments({ [target.path]: organizationId });
            if (n > 0) leaks[`mongo.${target.collection}`] = n;
        }
        for (const statement of [
            ...POSTGRES_DELETION_BEFORE_USERS,
            ...POSTGRES_DELETION_AFTER_USERS,
        ]) {
            if (!statement.where) continue;
            const [{ n }] = await this.dataSource.query(
                `SELECT count(*)::int AS n FROM ${statement.table} WHERE ${statement.where}`,
                [organizationId],
            );
            if (n > 0) leaks[`postgres.${statement.table}`] = n;
        }
        const [{ n: users }] = await this.dataSource.query(
            `SELECT count(*)::int AS n FROM users WHERE organization_id = $1`,
            [organizationId],
        );
        if (users > 0) leaks['postgres.users'] = users;
        const warehouse =
            await this.warehouseStep.countRemaining(organizationId);
        for (const [table, n] of Object.entries(warehouse)) {
            leaks[`warehouse.${table}`] = n;
        }
        const runtime = await this.runtimeStep.countRemaining(organizationId);
        for (const [table, n] of Object.entries(runtime)) {
            leaks[`runtime.${table}`] = n;
        }
        return leaks;
    }
}
