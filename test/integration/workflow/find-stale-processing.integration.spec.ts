/**
 * `findStaleProcessing` + `requeueStaleJobs` against a real Postgres (#1830).
 *
 * The unit specs mock the query builder, so a wrong FROM clause or a column
 * left out of the SELECT is invisible to them. This runs the real SQL.
 *
 * `findStaleProcessing` used to cross-join `workflow_jobs` with itself —
 * `createQueryBuilder()` already left the entity in FROM under its default
 * alias, and the extra `.from(WorkflowJobModel, 'job')` added a second entry.
 * Every stale job then came back once per row in the table, so the reaper was
 * handing (stale × table size) uuids to an `IN (...)`; Postgres refuses more
 * than 65,535 bind parameters, the requeue was rejected and nothing was ever
 * reclaimed.
 *
 * The schema is created from the entities, so the spec does not need a migrated
 * database: fork CI skips migrations, and this is the check that has to run
 * there. `synchronize` reshapes the tables it syncs to the entities (dropping
 * indexes and columns only a migration declares), so it runs in a database of
 * its own on the `TEST_PG_*` server, never in the migrated one that the other
 * integration specs in the same CI shard share.
 */
require('dotenv').config();

import { DataSource } from 'typeorm';

import { KodusDataSource } from '@libs/core/infrastructure/database/typeorm/kodus-data-source';
import { HandlerType } from '@libs/core/workflow/domain/enums/handler-type.enum';
import { JobStatus } from '@libs/core/workflow/domain/enums/job-status.enum';
import { WorkflowType } from '@libs/core/workflow/domain/enums/workflow-type.enum';
import { WorkflowJobRepository } from '@libs/core/workflow/infrastructure/repositories/workflow-job.repository';
import { InboxMessageModel } from '@libs/core/workflow/infrastructure/repositories/schemas/inbox-message.model';
import { OutboxMessageModel } from '@libs/core/workflow/infrastructure/repositories/schemas/outbox-message.model';
import { WorkflowJobModel } from '@libs/core/workflow/infrastructure/repositories/schemas/workflow-job.model';

const PG = {
    host: process.env.TEST_PG_HOST ?? 'localhost',
    port: parseInt(
        process.env.TEST_PG_PORT ?? process.env.API_PG_DB_PORT ?? '5432',
        10,
    ),
    username:
        process.env.TEST_PG_USER ??
        process.env.API_PG_DB_USERNAME ??
        'kodusdev',
    password:
        process.env.TEST_PG_PASSWORD ??
        process.env.API_PG_DB_PASSWORD ??
        'kodusdev',
    database:
        process.env.TEST_PG_DB ?? process.env.API_PG_DB_DATABASE ?? 'kodus_db',
};
const SCRATCH_DB = `workflow_reap_it_${process.pid}`;

const skipIntegration = process.env.SKIP_INTEGRATION === 'true';

/** Rows the spec adds that the reaper must never pick up. */
const NOISE_ROWS = 25;

/** What a code review job carries, trimmed to what names its PR. */
const REVIEW_PAYLOAD = {
    platformType: 'GITHUB',
    organizationAndTeamData: { organizationId: 'org-reap', teamId: 'team-1' },
    codeManagementPayload: {
        pull_request: { number: 41 },
        repository: { full_name: 'acme/payments-api' },
    },
};

(skipIntegration ? describe.skip : describe)(
    'WorkflowJobRepository stale reap against real Postgres (#1830)',
    () => {
        jest.setTimeout(60_000);

        let admin: DataSource;
        let ds: DataSource;
        let repo: WorkflowJobRepository;

        beforeAll(async () => {
            admin = new KodusDataSource({ type: 'postgres', ...PG });
            // No silent pass: without a database this suite proves nothing,
            // so it fails unless it was skipped on purpose.
            await admin.initialize().catch((error) => {
                throw new Error(
                    `Postgres unreachable at ${PG.host}:${PG.port} (${error.message}); set SKIP_INTEGRATION=true to skip this suite`,
                );
            });
            await admin.query(`DROP DATABASE IF EXISTS ${SCRATCH_DB}`);
            await admin.query(`CREATE DATABASE ${SCRATCH_DB}`);
            // `synchronize` shapes tables inside a schema but does not create
            // the schema the models declare.
            const bootstrap = new KodusDataSource({
                type: 'postgres',
                ...PG,
                database: SCRATCH_DB,
            });
            await bootstrap.initialize();
            await bootstrap.query('CREATE SCHEMA kodus_workflow');
            await bootstrap.destroy();
            ds = new KodusDataSource({
                type: 'postgres',
                ...PG,
                database: SCRATCH_DB,
                // The reaper's own model plus the two its relations point at:
                // TypeORM aborts initialize() on an unresolved inverse relation.
                entities: [
                    WorkflowJobModel,
                    OutboxMessageModel,
                    InboxMessageModel,
                ],
                synchronize: true,
            });
            await ds.initialize();
            repo = new WorkflowJobRepository(
                ds.getRepository(WorkflowJobModel) as any,
            );
        });

        afterAll(async () => {
            if (!admin?.isInitialized) return;
            await ds?.destroy();
            await admin.query(`DROP DATABASE IF EXISTS ${SCRATCH_DB}`);
            await admin.destroy();
        });

        beforeEach(async () => {
            await ds.query('TRUNCATE kodus_workflow.workflow_jobs CASCADE');
        });

        const createJob = (
            correlationId: string,
            status: JobStatus,
            workflowType: WorkflowType = WorkflowType.CODE_REVIEW,
            payload: Record<string, unknown> = REVIEW_PAYLOAD,
        ) =>
            repo.create({
                workflowType,
                handlerType: HandlerType.SIMPLE_FUNCTION,
                status,
                correlationId,
                payload,
                organizationAndTeamData: {
                    organizationId: 'org-reap',
                    teamId: 'team-1',
                },
            } as any);

        it('returns a stale job exactly once, with the payload that names its PR', async () => {
            const model = ds.getRepository(WorkflowJobModel);

            // Stale: a PROCESSING job whose lease expired an hour ago.
            const stale = await createJob('reap-stale', JobStatus.PROCESSING);

            // Noise. Without it the cross-join was invisible: the table held
            // nothing but the rows being returned.
            for (let i = 0; i < NOISE_ROWS; i++) {
                await createJob(`reap-noise-${i}`, JobStatus.COMPLETED);
            }

            await model.update({ uuid: stale.uuid }, {
                leaseExpiresAt: new Date(Date.now() - 3_600_000),
            } as any);

            const found = await repo.findStaleProcessing({
                now: new Date(),
                olderThan: new Date(Date.now() - 1_800_000),
            });

            // Exactly once: the uuid list goes straight into an `IN (...)`.
            expect(found.map((job) => job.uuid)).toEqual([stale.uuid]);
            // The reaper's log and the job-loss alert read the PR from the
            // payload; a SELECT without it dropped the PR from both (#1902
            // review).
            expect(found[0].payload).toEqual(REVIEW_PAYLOAD);

            const requeued = await repo.requeueStaleJobs({
                uuids: [stale.uuid],
                lastError: 'reaper integration test',
                requeuedBy: 'integration-test',
                organizationIds: ['org-reap'],
            });

            expect(requeued).toEqual([stale.uuid]);

            // And it is really back in the queue, with its lease cleared.
            const after = await model.findOne({
                where: { uuid: stale.uuid },
            });
            expect(after?.status).toBe(JobStatus.PENDING);
            expect(after?.leaseExpiresAt).toBeNull();
            expect(after?.retryCount).toBe(1);
        });

        it('does not reclaim a job whose lease is still live, and returns an aged row without one with no lease', async () => {
            const model = ds.getRepository(WorkflowJobModel);

            const live = await createJob('reap-live', JobStatus.PROCESSING);
            await model.update({ uuid: live.uuid }, {
                leaseExpiresAt: new Date(Date.now() + 60_000),
            } as any);

            // Non-lease workflow type: aged PROCESSING row, no lease. The
            // reaper leaves it to the legacy fail-only path.
            const aged = await createJob(
                'reap-aged',
                JobStatus.PROCESSING,
                WorkflowType.CRON_KODY_LEARNING,
                {},
            );
            await model.update({ uuid: aged.uuid }, {
                updatedAt: new Date(Date.now() - 7_200_000),
            } as any);

            const found = await repo.findStaleProcessing({
                now: new Date(),
                olderThan: new Date(Date.now() - 1_800_000),
            });

            expect(found.map((job) => job.uuid)).toEqual([aged.uuid]);
            // No lease is what keeps it out of the requeue partition.
            expect(found[0].leaseExpiresAt).toBeNull();
        });
    },
);
