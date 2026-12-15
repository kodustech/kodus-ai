import { Inject, Injectable, Optional } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';

import { POSTGRES_RUNTIME_TABLES } from '@libs/data-deletion/infrastructure/registry/postgres-deletion.plan';
import { PurgeRuntimeOrganizationUseCase } from '@libs/runtime/api/application/use-cases/purge-organization.use-case';

import {
    DeletionStep,
    DeletionStepContext,
    DeletionStepOutcome,
} from '../deletion-step';

/**
 * The organization's Kody Runtime data, through the Runtime's own purge:
 * its OpenBao secrets, the product rows the Runtime keeps, and, through the
 * command the purge sends, the Runtime database, the evidence and the
 * cells. A secret the store would not delete fails the step, which is
 * retried. Where the Runtime is off in this worker the purge is not
 * available: the step passes only when the organization has no Runtime
 * rows, since deleting them here would lose the ids of its secrets.
 */
@Injectable()
export class RuntimeStep implements DeletionStep {
    readonly name = 'runtime';

    private readonly purge?: PurgeRuntimeOrganizationUseCase;

    constructor(
        @InjectDataSource()
        private readonly dataSource: Pick<DataSource, 'query'>,
        @Optional()
        @Inject(PurgeRuntimeOrganizationUseCase)
        purge?: PurgeRuntimeOrganizationUseCase,
    ) {
        this.purge = purge;
    }

    async run(context: DeletionStepContext): Promise<DeletionStepOutcome> {
        if (!this.purge) {
            const left = await this.countRemaining(context.organizationId);
            if (Object.keys(left).length) {
                throw new Error(
                    `Kody Runtime is off in this worker but the organization has Runtime data (${Object.keys(left).join(', ')}); turn the Runtime on to purge it`,
                );
            }
            context.report.runtime = { skipped: 'runtime_off' };
            return { status: 'done' };
        }

        const result = await this.purge.execute({
            organizationId: context.organizationId,
            reason: 'organization_deleted',
        });
        context.report.runtime = {
            secretsDeleted: result.secretsDeleted,
            productRows: result.productRows,
        };
        return { status: 'done' };
    }

    /** Rows per Runtime table still naming the organization. */
    async countRemaining(
        organizationId: string,
    ): Promise<Record<string, number>> {
        const left: Record<string, number> = {};
        for (const { table, where } of POSTGRES_RUNTIME_TABLES) {
            const [{ n }] = await this.dataSource.query(
                `SELECT count(*)::int AS n FROM ${table} WHERE ${where}`,
                [organizationId],
            );
            if (n > 0) left[table] = n;
        }
        return left;
    }
}
