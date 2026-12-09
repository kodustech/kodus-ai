import { Inject, Injectable, Optional } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';

import { JobStatus } from '@libs/core/workflow/domain/enums/job-status.enum';
import { WorkflowType } from '@libs/core/workflow/domain/enums/workflow-type.enum';
import {
    EXECUTOR_LIVENESS_TOKEN,
    IExecutorLiveness,
} from '@libs/data-deletion/domain/contracts/executor-liveness.contract';

import {
    DELETION_CLOCK,
    DeletionClock,
    DeletionStep,
    DeletionStepContext,
    DeletionStepOutcome,
} from '../deletion-step';

/** The longest job timeout (code review, 1 h 45 min) plus a margin. */
export const DRAIN_DEADLINE_MS = 2 * 3_600_000;
const RECHECK_MS = 60_000;

/**
 * Webhook attempts carry no organization, so the drain waits on those that
 * started shortly before the fence: within the webhook queue's claim
 * timeout (20 min; the job itself times out at 9). An older unsettled one
 * is a crashed worker's leftover the queue already gave up on, and would
 * otherwise hold every later deletion.
 */
export const WEBHOOK_WINDOW_MS = 20 * 60_000;

interface UnsettledAttempt {
    uuid: string;
    jobId: string;
    executorId: string;
}

/**
 * No purge starts while something may still write for the organization.
 * A job's status is not enough: work that ignores the timeout keeps running
 * after its job is marked FAILED, so the step waits on attempts, which
 * settle when the processor's own promise does.
 *
 * It passes when every attempt of the organization, and every webhook
 * attempt started in the window before the fence (webhook jobs carry no
 * organization), has settled or ran on an executor confirmed stopped. Past the deadline it
 * fails, naming the attempts, so the runner opens an incident; an operator
 * who confirmed the workers are gone sets `steps.drain.data.releasedBy`.
 */
@Injectable()
export class DrainStep implements DeletionStep {
    readonly name = 'drain';

    private readonly now: DeletionClock;

    constructor(
        @InjectDataSource()
        private readonly dataSource: DataSource,
        @Inject(EXECUTOR_LIVENESS_TOKEN)
        private readonly liveness: IExecutorLiveness,
        @Optional()
        @Inject(DELETION_CLOCK)
        now?: DeletionClock,
    ) {
        this.now = now ?? (() => new Date());
    }

    async run(context: DeletionStepContext): Promise<DeletionStepOutcome> {
        const { organizationId } = context;
        const fencedAt = new Date(context.deletion.fencedAt ?? Date.now());

        // Anything queued or paused since the fence never runs.
        await this.dataSource.query(
            `UPDATE kodus_workflow.workflow_jobs
                SET status = $2, "updatedAt" = now()
              WHERE "organizationId" = $1 AND status = ANY($3)`,
            [
                organizationId,
                JobStatus.CANCELLED,
                [JobStatus.PENDING, JobStatus.WAITING_FOR_EVENT],
            ],
        );

        if (context.state?.data?.releasedBy) {
            return { status: 'done' };
        }

        const unsettled: UnsettledAttempt[] = await this.dataSource.query(
            `SELECT uuid, "jobId", "executorId"
               FROM kodus_workflow.workflow_job_attempts
              WHERE "settledAt" IS NULL
                AND ("organizationId" = $1
                     OR ("workflowType" = $2
                         AND "startedAt" < $3
                         AND "startedAt" >= $4))
              ORDER BY "startedAt"`,
            [
                organizationId,
                WorkflowType.WEBHOOK_PROCESSING,
                fencedAt,
                new Date(fencedAt.getTime() - WEBHOOK_WINDOW_MS),
            ],
        );

        const stopped = unsettled.length
            ? await this.liveness.stopped(unsettled.map((a) => a.executorId))
            : new Set<string>();
        const holding = unsettled.filter((a) => !stopped.has(a.executorId));

        if (!holding.length) {
            return { status: 'done' };
        }

        if (this.now().getTime() - fencedAt.getTime() < DRAIN_DEADLINE_MS) {
            return {
                status: 'wait',
                until: new Date(this.now().getTime() + RECHECK_MS),
                reason: `${holding.length} attempt(s) still running`,
            };
        }

        throw new Error(
            `Drain deadline passed with ${holding.length} unsettled attempt(s): ${holding
                .slice(0, 20)
                .map((a) => `${a.uuid} (job ${a.jobId} on ${a.executorId})`)
                .join(
                    ', ',
                )}. Release with steps.drain.data.releasedBy once the executors are confirmed gone.`,
        );
    }
}
