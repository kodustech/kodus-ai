import { Inject, Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';

import {
    ErasableUser,
    EXTERNAL_ERASERS_TOKEN,
    ExternalErasureResult,
    IExternalProcessorEraser,
} from '@libs/data-deletion/domain/contracts/external-eraser.contract';

import {
    DeletionStep,
    DeletionStepContext,
    DeletionStepOutcome,
} from '../deletion-step';

/**
 * Erases the organization from processors outside our stores. Runs before
 * the `postgres` step, while the users still exist, so their ids and
 * emails are read live and never copied into the deletion's records. A
 * processor without credentials is reported as retaining its data.
 */
@Injectable()
export class ExternalStep implements DeletionStep {
    readonly name = 'external';

    constructor(
        @InjectDataSource()
        private readonly dataSource: Pick<DataSource, 'query'>,
        @Inject(EXTERNAL_ERASERS_TOKEN)
        private readonly erasers: IExternalProcessorEraser[],
    ) {}

    async run(context: DeletionStepContext): Promise<DeletionStepOutcome> {
        const users: ErasableUser[] = await this.dataSource.query(
            `SELECT uuid, email FROM users WHERE organization_id = $1`,
            [context.organizationId],
        );

        const settled = await Promise.allSettled(
            this.erasers.map((eraser) =>
                eraser.eraseOrganization({
                    organizationId: context.organizationId,
                    users,
                }),
            ),
        );
        const results: ExternalErasureResult[] = settled
            .filter(
                (r): r is PromiseFulfilledResult<ExternalErasureResult> =>
                    r.status === 'fulfilled',
            )
            .map((r) => r.value);
        context.report.external = results;

        const failed = settled.find(
            (r): r is PromiseRejectedResult => r.status === 'rejected',
        );
        if (failed) throw failed.reason;
        return { status: 'done' };
    }
}
