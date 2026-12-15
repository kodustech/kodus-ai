/**
 * INTEGRATION TEST: DrainStep against a real Postgres. Attempts and jobs are
 * seeded; whether an executor stopped is faked.
 */
import { randomUUID } from 'node:crypto';

import {
    initOrSkip,
    makeTestDataSource,
} from '@libs/data-deletion/test/pg-test-datasource';
import { OrgFixtures } from '@libs/data-deletion/test/org-fixtures';

import { DrainStep } from './drain.step';

const dataSource = makeTestDataSource();
const fixtures = new OrgFixtures(dataSource);

(process.env.SKIP_INTEGRATION === 'true' ? describe.skip : describe)(
    'DrainStep (integration, real Postgres)',
    () => {
        let canRun = true;
        const liveness = { stopped: jest.fn(async () => new Set<string>()) };
        const fencedAt = new Date(Date.now() - 10 * 60_000);
        let now = new Date();
        const step = () =>
            new DrainStep(dataSource, liveness as any, () => now);

        beforeAll(async () => {
            canRun = await initOrSkip(dataSource);
        });

        afterAll(async () => {
            if (dataSource.isInitialized) {
                await fixtures.cleanup();
                await dataSource.destroy();
            }
        });

        const createdJobs: string[] = [];

        beforeEach(() => {
            now = new Date();
            liveness.stopped.mockResolvedValue(new Set());
        });

        afterEach(async () => {
            if (!canRun) return;
            // Webhook jobs carry no organization: left behind, an unsettled
            // one would hold the next run's drain.
            await dataSource.query(
                `DELETE FROM kodus_workflow.workflow_jobs WHERE uuid = ANY($1)`,
                [createdJobs.splice(0)],
            );
        });

        const job = async (
            organizationId: string | null,
            status: string,
            workflowType = 'CODE_REVIEW',
        ) => {
            const uuid = randomUUID();
            await dataSource.query(
                `INSERT INTO kodus_workflow.workflow_jobs (uuid, "correlationId", "workflowType", "handlerType", status, "organizationId")
                 VALUES ($1, $2, $3, 'PIPELINE_ASYNC', $4, $5)`,
                [uuid, `corr-${uuid}`, workflowType, status, organizationId],
            );
            createdJobs.push(uuid);
            return uuid;
        };
        const attempt = async (
            jobId: string,
            organizationId: string | null,
            opts: {
                settled?: boolean;
                executorId?: string;
                startedAt?: Date;
                workflowType?: string;
            } = {},
        ) => {
            const uuid = randomUUID();
            await dataSource.query(
                `INSERT INTO kodus_workflow.workflow_job_attempts (uuid, "jobId", "organizationId", "workflowType", "executorId", "startedAt", "settledAt")
                 VALUES ($1, $2, $3, $4, $5, $6, $7)`,
                [
                    uuid,
                    jobId,
                    organizationId,
                    opts.workflowType ?? 'CODE_REVIEW',
                    opts.executorId ??
                        'arn:aws:ecs:us-east-1:1:task/workers/abc',
                    opts.startedAt ?? new Date(Date.now() - 5 * 60_000),
                    opts.settled ? new Date() : null,
                ],
            );
            return uuid;
        };
        const ctx = (
            organizationId: string,
            data: Record<string, unknown> = {},
        ) =>
            ({
                deletionId: 'del-1',
                organizationId,
                deletion: { fencedAt },
                state: { status: 'waiting', data },
                steps: {},
                report: {},
                checkpoint: jest.fn().mockResolvedValue(true),
            }) as any;

        it('passes when every attempt of the organization has settled, and cancels jobs queued since the fence', async () => {
            if (!canRun) return;
            const org = await fixtures.organization();
            const finished = await job(org.organizationId, 'COMPLETED');
            await attempt(finished, org.organizationId, { settled: true });
            const queued = await job(org.organizationId, 'PENDING');
            const paused = await job(org.organizationId, 'WAITING_FOR_EVENT');

            await expect(step().run(ctx(org.organizationId))).resolves.toEqual({
                status: 'done',
            });
            const statuses = await dataSource.query(
                `SELECT uuid, status FROM kodus_workflow.workflow_jobs WHERE uuid = ANY($1)`,
                [[queued, paused]],
            );
            expect(statuses.map((s: any) => s.status)).toEqual([
                'CANCELLED',
                'CANCELLED',
            ]);
        });

        it('holds while an earlier attempt outlives its timeout, even after a retry of the same job settled', async () => {
            if (!canRun) return;
            const org = await fixtures.organization();
            // Marked FAILED by the timeout; its work is still writing.
            const timedOut = await job(org.organizationId, 'FAILED');
            await attempt(timedOut, org.organizationId);
            await attempt(timedOut, org.organizationId, { settled: true });

            const outcome = await step().run(ctx(org.organizationId));

            expect(outcome).toMatchObject({
                status: 'wait',
                reason: expect.stringMatching(/1 attempt/),
            });
        });

        it('holds on a webhook attempt started before the fence, and ignores one started after it', async () => {
            if (!canRun) return;
            const org = await fixtures.organization();
            const before = await job(null, 'PROCESSING', 'WEBHOOK_PROCESSING');
            const beforeAttempt = await attempt(before, null, {
                workflowType: 'WEBHOOK_PROCESSING',
                startedAt: new Date(fencedAt.getTime() - 60_000),
            });

            expect(await step().run(ctx(org.organizationId))).toMatchObject({
                status: 'wait',
            });

            await dataSource.query(
                `UPDATE kodus_workflow.workflow_job_attempts SET "settledAt" = now() WHERE uuid = $1`,
                [beforeAttempt],
            );
            const after = await job(null, 'PROCESSING', 'WEBHOOK_PROCESSING');
            await attempt(after, null, {
                workflowType: 'WEBHOOK_PROCESSING',
                startedAt: new Date(fencedAt.getTime() + 60_000),
            });

            expect(await step().run(ctx(org.organizationId))).toEqual({
                status: 'done',
            });
        });

        it('ignores an unsettled webhook attempt left from long before the deletion (a crashed worker of any organization)', async () => {
            if (!canRun) return;
            const org = await fixtures.organization();
            const leftover = await job(
                null,
                'PROCESSING',
                'WEBHOOK_PROCESSING',
            );
            await attempt(leftover, null, {
                workflowType: 'WEBHOOK_PROCESSING',
                startedAt: new Date(fencedAt.getTime() - 3 * 3_600_000),
            });

            await expect(step().run(ctx(org.organizationId))).resolves.toEqual({
                status: 'done',
            });
        });

        it('passes when the executor of an unsettled attempt is confirmed stopped', async () => {
            if (!canRun) return;
            const org = await fixtures.organization();
            const killed = await job(org.organizationId, 'FAILED');
            await attempt(killed, org.organizationId, {
                executorId: 'arn:aws:ecs:us-east-1:1:task/workers/dead',
            });
            liveness.stopped.mockResolvedValue(
                new Set(['arn:aws:ecs:us-east-1:1:task/workers/dead']),
            );

            await expect(step().run(ctx(org.organizationId))).resolves.toEqual({
                status: 'done',
            });
        });

        it('past the deadline, stays pending and fails loudly, naming the attempts, until an operator releases it', async () => {
            if (!canRun) return;
            const org = await fixtures.organization();
            const stuck = await job(org.organizationId, 'FAILED');
            const stuckAttempt = await attempt(stuck, org.organizationId, {
                executorId: 'worker-host:4242',
            });
            now = new Date(fencedAt.getTime() + 3 * 3_600_000);

            await expect(step().run(ctx(org.organizationId))).rejects.toThrow(
                new RegExp(stuckAttempt),
            );

            await expect(
                step().run(
                    ctx(org.organizationId, { releasedBy: 'operator@kodus' }),
                ),
            ).resolves.toEqual({ status: 'done' });
        });
    },
);
