import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';

import { eraseUserRows } from '@libs/data-deletion/infrastructure/postgres/erase-user-rows';
import {
    POSTGRES_DELETION_AFTER_USERS,
    POSTGRES_DELETION_BEFORE_USERS,
    PostgresDeletionStatement,
} from '@libs/data-deletion/infrastructure/registry/postgres-deletion.plan';

import {
    DeletionStep,
    DeletionStepContext,
    DeletionStepOutcome,
} from '../deletion-step';

/**
 * Deletes the organization's Postgres rows leaf to root, in batches, each
 * in its own transaction, so no statement holds locks on a large table for
 * long. Users go through the same erasure as account deletion. Progress
 * (rows deleted per table) is saved after every batch; a rerun deletes
 * what is left.
 */
@Injectable()
export class PostgresStep implements DeletionStep {
    readonly name = 'postgres';

    constructor(
        @InjectDataSource()
        private readonly dataSource: DataSource,
    ) {}

    async run(context: DeletionStepContext): Promise<DeletionStepOutcome> {
        const { organizationId } = context;
        const deleted: Record<string, number> = {
            ...((context.state?.data?.deleted as Record<string, number>) ?? {}),
        };

        for (const statement of POSTGRES_DELETION_BEFORE_USERS) {
            await this.drain(statement, organizationId, deleted, context);
        }

        const users: { uuid: string; email: string }[] =
            await this.dataSource.query(
                `SELECT uuid, email FROM users WHERE organization_id = $1`,
                [organizationId],
            );
        for (const user of users) {
            await this.dataSource.transaction((manager) =>
                eraseUserRows(manager, {
                    userId: user.uuid,
                    email: user.email,
                    organizationId,
                }),
            );
            deleted.users = (deleted.users ?? 0) + 1;
            await context.checkpoint({ deleted });
        }

        for (const statement of POSTGRES_DELETION_AFTER_USERS) {
            await this.drain(statement, organizationId, deleted, context);
        }

        context.report.postgres = deleted;
        return { status: 'done', data: { deleted } };
    }

    private async drain(
        statement: PostgresDeletionStatement,
        organizationId: string,
        deleted: Record<string, number>,
        context: DeletionStepContext,
    ): Promise<void> {
        for (;;) {
            const [, affected] = await this.dataSource.query(statement.sql, [
                organizationId,
            ]);
            const count = Number(affected ?? 0);
            if (count > 0) {
                deleted[statement.table] =
                    (deleted[statement.table] ?? 0) + count;
                await context.checkpoint({ deleted });
            }
            if (statement.once || count === 0) return;
        }
    }
}
