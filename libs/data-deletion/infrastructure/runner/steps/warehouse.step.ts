import { Inject, Injectable } from '@nestjs/common';

import { createLogger } from '@libs/core/log/logger';
import { POSTGRES_BATCH } from '@libs/data-deletion/infrastructure/registry/postgres-deletion.plan';
import {
    WAREHOUSE_DELETION_TABLES,
    WarehouseDeletionTable,
} from '@libs/data-deletion/infrastructure/registry/warehouse-deletion.plan';
import {
    WAREHOUSE_CONNECTION_TOKEN,
    WarehouseConnection,
    WarehouseQueryable,
} from '@libs/data-deletion/infrastructure/warehouse/warehouse-connection';

import {
    DeletionStep,
    DeletionStepContext,
    DeletionStepOutcome,
} from '../deletion-step';

/**
 * Deletes the organization from the analytics warehouse (Cockpit), table by
 * table, in batches. It runs after Mongo and Postgres, the stores the
 * warehouse ingests from, so nothing new arrives for the organization;
 * `verify` counts the warehouse again later. An install without a warehouse
 * has nothing to delete, and a table its migrations have not created yet is
 * skipped.
 */
@Injectable()
export class WarehouseStep implements DeletionStep {
    readonly name = 'warehouse';
    private readonly logger = createLogger(WarehouseStep.name);

    constructor(
        @Inject(WAREHOUSE_CONNECTION_TOKEN)
        private readonly warehouse: WarehouseConnection,
    ) {}

    async run(context: DeletionStepContext): Promise<DeletionStepOutcome> {
        const connection = await this.warehouse.get();
        if (!connection) {
            context.report.warehouse = { status: 'not_configured' };
            return { status: 'done' };
        }

        const { organizationId } = context;
        const deleted: Record<string, number> = {
            ...((context.state?.data?.deleted as Record<string, number>) ?? {}),
        };
        for (const target of await this.present(connection)) {
            const table = `${connection.schema}.${target.table}`;
            for (;;) {
                const [, affected] = await connection.query(
                    `DELETE FROM ${table} WHERE ctid IN (SELECT ctid FROM ${table} WHERE "${target.column}" = $1 LIMIT ${POSTGRES_BATCH})`,
                    [organizationId],
                );
                const count = Number(affected ?? 0);
                if (count === 0) break;
                deleted[table] = (deleted[table] ?? 0) + count;
                await context.checkpoint({ deleted });
            }
        }

        this.logger.log({
            message: 'Deleted the organization from the analytics warehouse',
            context: WarehouseStep.name,
            metadata: {
                deletionId: context.deletionId,
                deletedOrganizationId: organizationId,
                deleted,
            },
        });
        context.report.warehouse = deleted;
        return { status: 'done', data: { deleted } };
    }

    /** Rows of the organization still in the warehouse, per table; for `verify`. */
    async countRemaining(
        organizationId: string,
    ): Promise<Record<string, number>> {
        const connection = await this.warehouse.get();
        if (!connection) return {};
        const left: Record<string, number> = {};
        for (const target of await this.present(connection)) {
            const table = `${connection.schema}.${target.table}`;
            const [{ n }] = await connection.query(
                `SELECT count(*)::int AS n FROM ${table} WHERE "${target.column}" = $1`,
                [organizationId],
            );
            if (n > 0) left[table] = n;
        }
        return left;
    }

    private async present(
        connection: WarehouseQueryable,
    ): Promise<WarehouseDeletionTable[]> {
        const present: WarehouseDeletionTable[] = [];
        for (const target of WAREHOUSE_DELETION_TABLES) {
            const [{ present: exists }] = await connection.query(
                `SELECT to_regclass($1) IS NOT NULL AS present`,
                [`${connection.schema}.${target.table}`],
            );
            if (exists) present.push(target);
        }
        return present;
    }
}
