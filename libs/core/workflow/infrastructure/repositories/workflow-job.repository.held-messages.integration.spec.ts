/**
 * INTEGRATION TEST — the cleanup that frees workflow jobs held by inbox and
 * outbox messages that never finished, and the trim of old CLI review
 * payloads, against a real Postgres: the FKs and the jsonb rewrite only show
 * up there. Skips if Postgres isn't reachable, like the retention spec.
 */
require('dotenv').config();

import { DataSource } from 'typeorm';

import { JobStatus } from '@libs/core/workflow/domain/enums/job-status.enum';
import { WorkflowType } from '@libs/core/workflow/domain/enums/workflow-type.enum';
import { HandlerType } from '@libs/core/workflow/domain/enums/handler-type.enum';

import { InboxMessageRepository } from './inbox-message.repository';
import { OutboxMessageRepository } from './outbox-message.repository';
import { WorkflowJobRepository } from './workflow-job.repository';
import { InboxMessageModel } from './schemas/inbox-message.model';
import { OutboxMessageModel } from './schemas/outbox-message.model';
import { WorkflowJobModel } from './schemas/workflow-job.model';

const dataSource = new DataSource({
    type: 'postgres',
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
    logging: false,
    synchronize: false,
    entities: [InboxMessageModel, OutboxMessageModel, WorkflowJobModel],
});

const UNREACHABLE = new Set([
    'ECONNREFUSED',
    'ENOTFOUND',
    'EAI_AGAIN',
    'ETIMEDOUT',
]);
const skipIntegration = process.env.SKIP_INTEGRATION === 'true';

(skipIntegration ? describe.skip : describe)(
    'Workflow jobs held by unfinished messages, and old CLI payloads (integration, real Postgres)',
    () => {
        let canRun = true;
        let jobs: WorkflowJobRepository;
        let inbox: InboxMessageRepository;
        let outbox: OutboxMessageRepository;
        const marker = `held-it-${process.pid}-${Date.now()}`;
        // Every row this spec ages sits before 2001-02-01, so the cutoffs
        // below never reach a row another test or a dev stack wrote.
        const longAgo = '2001-01-01 00:00:00';
        const cutoff = new Date('2001-02-01T00:00:00Z');
        const later = '2999-01-01 00:00:00';

        const insertJob = async (
            status: JobStatus,
            updatedAt: string,
            workflowType: WorkflowType = WorkflowType.WEBHOOK_PROCESSING,
            payload: Record<string, unknown> = {},
            metadata: Record<string, unknown> | null = null,
        ) => {
            const [row] = await dataSource.query(
                `INSERT INTO "kodus_workflow"."workflow_jobs"
                    ("correlationId", "workflowType", "handlerType", "status", "payload", "metadata", "createdAt", "updatedAt")
                 VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7, $7) RETURNING "uuid"`,
                [
                    marker,
                    workflowType,
                    Object.values(HandlerType)[0],
                    status,
                    JSON.stringify(payload),
                    metadata === null ? null : JSON.stringify(metadata),
                    updatedAt,
                ],
            );
            return row.uuid as string;
        };

        const insertInbox = (
            jobId: string,
            status: string,
            updatedAt: string,
            nextAttemptAt: string = updatedAt,
        ) =>
            dataSource.query(
                `INSERT INTO "kodus_workflow"."inbox_messages"
                    ("messageId", "consumerId", "job_id", "status", "updatedAt", "nextAttemptAt")
                 VALUES ($1, $2, $3, $4, $5, $6)`,
                [
                    marker,
                    `${marker}-${jobId}`,
                    jobId,
                    status,
                    updatedAt,
                    nextAttemptAt,
                ],
            );

        const insertOutbox = (
            jobId: string,
            status: string,
            updatedAt: string,
            nextAttemptAt: string = updatedAt,
        ) =>
            dataSource.query(
                `INSERT INTO "kodus_workflow"."outbox_messages"
                    ("exchange", "routingKey", "payload", "job_id", "status", "updatedAt", "nextAttemptAt")
                 VALUES ('x', $1, '{}'::jsonb, $2, $3, $4, $5)`,
                [marker, jobId, status, updatedAt, nextAttemptAt],
            );

        const inboxLeft = async () =>
            (
                await dataSource.query(
                    `SELECT "job_id" FROM "kodus_workflow"."inbox_messages" WHERE "messageId" = $1`,
                    [marker],
                )
            ).map((r: { job_id: string }) => r.job_id);

        const outboxLeft = async () =>
            (
                await dataSource.query(
                    `SELECT "job_id" FROM "kodus_workflow"."outbox_messages" WHERE "routingKey" = $1`,
                    [marker],
                )
            ).map((r: { job_id: string }) => r.job_id);

        const jobRow = async (uuid: string) =>
            (
                await dataSource.query(
                    `SELECT "payload", "metadata", "updatedAt"::text AS "updatedAt"
                       FROM "kodus_workflow"."workflow_jobs" WHERE "uuid" = $1`,
                    [uuid],
                )
            )[0];

        beforeAll(async () => {
            try {
                await dataSource.initialize();
            } catch (error) {
                if (!UNREACHABLE.has((error as { code?: string })?.code)) {
                    throw error;
                }
                canRun = false;
                return;
            }
            jobs = new WorkflowJobRepository(
                dataSource.getRepository(WorkflowJobModel),
            );
            inbox = new InboxMessageRepository(
                dataSource.getRepository(InboxMessageModel),
            );
            outbox = new OutboxMessageRepository(
                dataSource.getRepository(OutboxMessageModel),
            );
        });

        afterAll(async () => {
            if (dataSource.isInitialized) {
                await dataSource.query(
                    `DELETE FROM "kodus_workflow"."inbox_messages" WHERE "messageId" = $1`,
                    [marker],
                );
                await dataSource.query(
                    `DELETE FROM "kodus_workflow"."outbox_messages" WHERE "routingKey" = $1`,
                    [marker],
                );
                await dataSource.query(
                    `DELETE FROM "kodus_workflow"."workflow_jobs" WHERE "correlationId" = $1`,
                    [marker],
                );
                await dataSource.destroy();
            }
        });

        it('deletes inbox messages that never got processed and are past the cutoff, and their job can then be deleted', async () => {
            if (!canRun) return;

            const ready = await insertJob(JobStatus.COMPLETED, longAgo);
            const processing = await insertJob(JobStatus.COMPLETED, longAgo);
            const failed = await insertJob(JobStatus.COMPLETED, longAgo);
            const processed = await insertJob(JobStatus.COMPLETED, longAgo);
            const recent = await insertJob(JobStatus.COMPLETED, longAgo);
            const dueLater = await insertJob(JobStatus.COMPLETED, longAgo);
            await insertInbox(ready, 'READY', longAgo);
            await insertInbox(processing, 'PROCESSING', longAgo);
            await insertInbox(failed, 'FAILED', longAgo);
            await insertInbox(processed, 'PROCESSED', longAgo);
            await insertInbox(recent, 'READY', '2026-12-01 00:00:00');
            await insertInbox(dueLater, 'READY', longAgo, later);

            const deleted = await inbox.deleteUnprocessedOlderThan(cutoff);

            expect(deleted).toBe(3);
            expect((await inboxLeft()).sort()).toEqual(
                [processed, recent, dueLater].sort(),
            );

            // The job a deleted message held is no longer protected by the FK.
            const purge = await jobs.deleteFinishedOlderThan({
                olderThan: cutoff,
                batchSize: 100,
            });
            expect(purge.deleted).toBeGreaterThanOrEqual(3);
            for (const freed of [ready, processing, failed]) {
                expect(await jobRow(freed)).toBeUndefined();
            }
            for (const held of [processed, recent, dueLater]) {
                expect(await jobRow(held)).toBeDefined();
            }
        });

        it('deletes outbox messages that were never sent and are past the cutoff, but not a publish scheduled for later', async () => {
            if (!canRun) return;

            const ready = await insertJob(JobStatus.COMPLETED, longAgo);
            const failed = await insertJob(JobStatus.COMPLETED, longAgo);
            const sent = await insertJob(JobStatus.COMPLETED, longAgo);
            const scheduled = await insertJob(JobStatus.COMPLETED, longAgo);
            await insertOutbox(ready, 'READY', longAgo);
            await insertOutbox(failed, 'FAILED', longAgo);
            await insertOutbox(sent, 'SENT', longAgo);
            await insertOutbox(scheduled, 'READY', longAgo, later);

            const deleted = await outbox.deleteUnsentOlderThan(cutoff);

            expect(deleted).toBe(2);
            expect((await outboxLeft()).sort()).toEqual(
                [sent, scheduled].sort(),
            );
        });

        it('trims an old CLI review payload to what its share link shows and leaves everything else alone', async () => {
            if (!canRun) return;

            const fullPayload = {
                organizationAndTeamData: { organizationId: 'trial' },
                input: { diff: 'x'.repeat(5000) },
                isTrialMode: true,
                userEmail: 'someone@example.com',
                gitContext: { branch: 'main' },
                cliAuth: { kind: 'team-key' },
                publicPr: { title: 'Fix the thing' },
                publicDiff: 'diff --git a/x b/x',
            };
            const result = { result: { summary: 'ok' } };
            const oldCli = await insertJob(
                JobStatus.COMPLETED,
                longAgo,
                WorkflowType.CLI_CODE_REVIEW,
                fullPayload,
                result,
            );
            const recentCli = await insertJob(
                JobStatus.COMPLETED,
                '2026-12-01 00:00:00',
                WorkflowType.CLI_CODE_REVIEW,
                fullPayload,
            );
            const runningCli = await insertJob(
                JobStatus.PROCESSING,
                longAgo,
                WorkflowType.CLI_CODE_REVIEW,
                fullPayload,
            );
            const oldWebhook = await insertJob(
                JobStatus.PROCESSING,
                longAgo,
                WorkflowType.WEBHOOK_PROCESSING,
                fullPayload,
            );

            const batch = await jobs.trimCliReviewPayloadsOlderThan({
                olderThan: cutoff,
                batchSize: 100,
            });

            expect(batch).toMatchObject({ trimmed: 1, candidates: 1 });
            const after = await jobRow(oldCli);
            expect(after.payload).toEqual({
                organizationAndTeamData: { organizationId: 'trial' },
                publicPr: { title: 'Fix the thing' },
                publicDiff: 'diff --git a/x b/x',
            });
            expect(after.metadata).toEqual(result);
            expect(after.updatedAt).toBe(longAgo);
            for (const untouched of [recentCli, runningCli, oldWebhook]) {
                expect((await jobRow(untouched)).payload).toEqual(fullPayload);
            }

            // A trimmed row is read again by a later run but not rewritten.
            expect(
                await jobs.trimCliReviewPayloadsOlderThan({
                    olderThan: cutoff,
                    batchSize: 100,
                }),
            ).toMatchObject({ trimmed: 0, candidates: 1 });
        });

        it('walks old CLI payloads oldest first and resumes after the last row a batch read', async () => {
            if (!canRun) return;

            // Only this case's rows sit before it.
            const walkCutoff = new Date('2000-01-01T00:00:00Z');
            const payload = {
                organizationAndTeamData: { organizationId: 'trial' },
                input: { diff: 'x' },
                publicDiff: 'diff',
            };
            const ids = [];
            for (const updatedAt of [
                // Older than any row the other workflow specs write.
                '1999-06-01 00:00:00',
                '1999-06-02 00:00:00',
                '1999-06-03 00:00:00',
            ]) {
                ids.push(
                    await insertJob(
                        JobStatus.COMPLETED,
                        updatedAt,
                        WorkflowType.CLI_CODE_REVIEW,
                        payload,
                    ),
                );
            }

            const first = await jobs.trimCliReviewPayloadsOlderThan({
                olderThan: walkCutoff,
                batchSize: 2,
            });
            expect(first).toEqual({
                trimmed: 2,
                candidates: 2,
                lastUpdatedAt: '1999-06-02 00:00:00',
                lastId: ids[1],
            });
            expect((await jobRow(ids[2])).payload).toEqual(payload);

            const second = await jobs.trimCliReviewPayloadsOlderThan({
                olderThan: walkCutoff,
                batchSize: 2,
                after: first.lastUpdatedAt,
                afterId: first.lastId,
            });
            expect(second).toMatchObject({
                trimmed: 1,
                candidates: 1,
                lastId: ids[2],
            });
            expect((await jobRow(ids[2])).payload).toEqual({
                organizationAndTeamData: { organizationId: 'trial' },
                publicDiff: 'diff',
            });
        });
    },
);
