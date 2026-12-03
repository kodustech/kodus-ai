/**
 * INTEGRATION TEST: the runner's claim and lease on a real Postgres.
 */
import { randomUUID } from 'node:crypto';

import {
    initOrSkip,
    makeTestDataSource,
} from '@libs/data-deletion/test/pg-test-datasource';

import { OrganizationDeletionRepository } from './organization-deletion.repository';

const dataSource = makeTestDataSource();

(process.env.SKIP_INTEGRATION === 'true' ? describe.skip : describe)(
    'OrganizationDeletionRepository lease (integration, real Postgres)',
    () => {
        let canRun = true;
        let repository: OrganizationDeletionRepository;
        const created: string[] = [];

        const insert = async (
            status: string,
            nextAttemptAt = new Date(Date.now() - 1000),
        ) => {
            const organizationId = randomUUID();
            const [{ uuid }] = await dataSource.query(
                `INSERT INTO organization_deletions ("organizationId", status, "nextAttemptAt")
                 VALUES ($1, $2, $3) RETURNING uuid`,
                [organizationId, status, nextAttemptAt],
            );
            created.push(uuid);
            return uuid as string;
        };

        beforeAll(async () => {
            canRun = await initOrSkip(dataSource);
            repository = new OrganizationDeletionRepository(dataSource);
            if (canRun) {
                // Rows other specs left due would be claimed first.
                await dataSource.query(
                    `UPDATE organization_deletions SET "nextAttemptAt" = now() + interval '1 day' WHERE status <> 'completed'`,
                );
            }
        });

        afterEach(async () => {
            if (!canRun) return;
            // Each case claims from a clean slate.
            await dataSource.query(
                `UPDATE organization_deletions SET "nextAttemptAt" = now() + interval '1 day', "leaseOwner" = NULL, "leaseUntil" = NULL WHERE uuid = ANY($1)`,
                [created],
            );
        });

        afterAll(async () => {
            if (dataSource.isInitialized) {
                await dataSource.query(
                    `DELETE FROM organization_deletions WHERE uuid = ANY($1)`,
                    [created],
                );
                await dataSource.destroy();
            }
        });

        it('claims a due deletion once: a second runner gets nothing while the lease holds', async () => {
            if (!canRun) return;
            const id = await insert('pending');

            const first = await repository.claimDue('runner-a', 60_000);
            const second = await repository.claimDue('runner-b', 60_000);

            expect(first?.uuid).toBe(id);
            expect(second).toBeUndefined();
            await repository.releaseLease(id, 'runner-a');
        });

        it('skips deletions that are not due or already completed', async () => {
            if (!canRun) return;
            await insert('pending', new Date(Date.now() + 3_600_000));
            await insert('completed');

            expect(
                await repository.claimDue('runner-a', 60_000),
            ).toBeUndefined();
        });

        it('takes over a lease that expired', async () => {
            if (!canRun) return;
            const id = await insert('running');
            await dataSource.query(
                `UPDATE organization_deletions SET "leaseOwner" = 'dead', "leaseUntil" = now() - interval '1 minute' WHERE uuid = $1`,
                [id],
            );

            const claimed = await repository.claimDue('runner-a', 60_000);

            expect(claimed?.uuid).toBe(id);
            expect(claimed?.leaseOwner).toBe('runner-a');
            await repository.releaseLease(id, 'runner-a');
        });

        it('writes progress only while holding the lease', async () => {
            if (!canRun) return;
            const id = await insert('pending');
            await repository.claimDue('runner-a', 60_000);

            expect(
                await repository.saveProgress(id, 'runner-b', {
                    steps: { git: { status: 'done' } },
                }),
            ).toBe(false);
            expect(
                await repository.saveProgress(id, 'runner-a', {
                    steps: { git: { status: 'done' } },
                    status: 'running',
                    nextAttemptAt: new Date(Date.now() + 60_000),
                }),
            ).toBe(true);
            const row = await repository.findById(id);
            expect(row.steps).toEqual({ git: { status: 'done' } });
            expect(row.status).toBe('running');
            await repository.releaseLease(id, 'runner-a');
        });
    },
);
