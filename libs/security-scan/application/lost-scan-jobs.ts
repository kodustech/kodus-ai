import { Inject, Injectable } from '@nestjs/common';

import { createLogger } from '@libs/core/log/logger';
import {
    IWorkflowJobRepository,
    WORKFLOW_JOB_REPOSITORY_TOKEN,
} from '@libs/core/workflow/domain/contracts/workflow-job.repository.contract';
import { JobStatus } from '@libs/core/workflow/domain/enums/job-status.enum';
import { WorkflowType } from '@libs/core/workflow/domain/enums/workflow-type.enum';

import {
    ISecurityScanRepository,
    SECURITY_SCAN_REPOSITORY_TOKEN,
} from '../infrastructure/security-scan.repository';
import {
    ISecurityScanQueueProbe,
    SECURITY_SCAN_QUEUE_PROBE_TOKEN,
} from '../infrastructure/security-scan-queue.probe';

const logger = createLogger('LostScanJobs');

export const LOST_SCAN_JOB_MESSAGE =
    'A step of this scan could not start, so the scan stopped. Its findings so far are kept. Run it again.';

/**
 * How long a queued scan stays untouched before its job is looked at: the
 * hand-off writes the scan queued and then creates the next job, so a
 * younger one may not have its job yet.
 */
export const LOST_SCAN_QUIET_MS = 2 * 60 * 1000;

/**
 * How long a job may stay unstarted before it is suspected. The outbox
 * publishes within seconds; a job whose process could not start is retried
 * a few times, at most 30 seconds apart, then dead-lettered. Nothing
 * records the dead letter on the job: it stays PENDING.
 */
export const LOST_SCAN_UNSTARTED_MS = 15 * 60 * 1000;

/**
 * How long after it was first seen unstarted, with nothing waiting in the
 * queue each time it was looked at, a job must still be unstarted to be
 * lost. A worker that took the last message is starting its slice: it
 * marks the job started well within this. Also how long an ended job must
 * stay ended: a failed one is retried within it.
 */
export const LOST_SCAN_CONFIRM_MS = 3 * 60 * 1000;

/** Scans looked at per run, oldest first. */
const SWEEP_LIMIT = 100;

type ScanJob = {
    id?: string;
    status?: string;
    createdAt?: Date | string;
    updatedAt?: Date | string;
    startedAt?: Date | string | null;
    lastError?: string;
};

export type LostJobVerdict =
    /** Nothing will ever run the scan. */
    | { kind: 'lost'; reason: string }
    /** Unstarted and not waiting in the queue: lost if still so later. */
    | { kind: 'suspect'; reason: string }
    | { kind: 'alive'; reason: string };

/**
 * Whether anything will run the queued scan whose newest job is `job`.
 * `queueReady` is how many messages wait in the scan queue, `null` when
 * unknown; `seen` is when this same job was last found suspect. A job a
 * worker holds is never lost here: the lease and the reaper of stuck jobs
 * own it.
 */
export function lostJobVerdict(
    job: ScanJob | undefined,
    now: Date,
    queueReady: number | null,
    seen?: { jobId: string; at: Date },
): LostJobVerdict {
    if (!job) {
        return { kind: 'lost', reason: 'no job' };
    }
    switch (job.status) {
        case JobStatus.FAILED:
        case JobStatus.CANCELLED:
        case JobStatus.COMPLETED: {
            // A job whose process failed to spawn is marked FAILED and its
            // message retried, seconds apart: it may still run. Ended a
            // while ago with none after it, it will not.
            const updatedAt = job.updatedAt
                ? new Date(job.updatedAt).getTime()
                : NaN;
            if (
                Number.isFinite(updatedAt) &&
                now.getTime() - updatedAt < LOST_SCAN_CONFIRM_MS
            ) {
                return { kind: 'alive', reason: `job ${job.status} recently` };
            }
            return { kind: 'lost', reason: `job ${job.status}` };
        }
        case JobStatus.PENDING:
        case JobStatus.WAITING_FOR_EVENT: {
            if (job.startedAt) {
                return { kind: 'alive', reason: 'job started' };
            }
            const createdAt = job.createdAt
                ? new Date(job.createdAt).getTime()
                : NaN;
            if (
                !Number.isFinite(createdAt) ||
                now.getTime() - createdAt < LOST_SCAN_UNSTARTED_MS
            ) {
                return { kind: 'alive', reason: 'job recently queued' };
            }
            // A backlog keeps a job unstarted as long as it lasts: only an
            // empty queue says this one is not waiting in it.
            if (queueReady !== 0) {
                return {
                    kind: 'alive',
                    reason:
                        queueReady === null
                            ? 'queue unknown'
                            : 'queue has a backlog',
                };
            }
            if (
                seen &&
                job.id &&
                seen.jobId === job.id &&
                now.getTime() - seen.at.getTime() >= LOST_SCAN_CONFIRM_MS
            ) {
                return { kind: 'lost', reason: 'job never started' };
            }
            return { kind: 'suspect', reason: 'job not started yet' };
        }
        default:
            return { kind: 'alive', reason: `job ${job.status}` };
    }
}

/**
 * Fails the deep scans left queued for a job that will never run: the
 * newest one ended without a successor, or it never started and, seen
 * twice minutes apart, was not waiting in the queue (dead-lettered, as a
 * slice whose process could not start is). Such a scan would otherwise
 * hold its repository until the 24-hour stale window. Its spend and
 * partial results stay.
 */
@Injectable()
export class LostScanJobs {
    constructor(
        @Inject(SECURITY_SCAN_REPOSITORY_TOKEN)
        private readonly scans: ISecurityScanRepository,
        @Inject(WORKFLOW_JOB_REPOSITORY_TOKEN)
        private readonly jobs: IWorkflowJobRepository,
        @Inject(SECURITY_SCAN_QUEUE_PROBE_TOKEN)
        private readonly queueProbe: ISecurityScanQueueProbe,
    ) {}

    /** Returns how many scans it failed. */
    async run(now = new Date()): Promise<number> {
        const candidates = await this.scans.findUnclaimedQueued(
            LOST_SCAN_QUIET_MS,
            SWEEP_LIMIT,
        );
        if (!candidates.length) return 0;

        let queueReady: number | null | undefined;
        const readyCount = async () => {
            if (queueReady === undefined) {
                queueReady = await this.queueProbe
                    .readyCount()
                    .catch(() => null);
            }
            return queueReady;
        };

        let failed = 0;
        for (const scan of candidates) {
            try {
                const { data } = await this.jobs.findMany({
                    correlationId: scan.uuid,
                    workflowType: WorkflowType.SECURITY_SCAN,
                    limit: 1,
                });
                const job = data[0] as ScanJob | undefined;
                const unstarted =
                    !!job &&
                    !job.startedAt &&
                    (job.status === JobStatus.PENDING ||
                        job.status === JobStatus.WAITING_FOR_EVENT);
                const verdict = lostJobVerdict(
                    job,
                    now,
                    unstarted ? await readyCount() : null,
                    scan.unstartedJobSeen,
                );
                if (verdict.kind === 'suspect') {
                    // Kept when this job was already seen: its time counts.
                    if (scan.unstartedJobSeen?.jobId !== job?.id && job?.id) {
                        await this.scans.markUnstartedJobSeen(
                            scan.uuid,
                            job.id,
                            LOST_SCAN_QUIET_MS,
                        );
                    }
                    continue;
                }
                if (verdict.kind === 'alive') {
                    // The confirmation measures a job continuously absent
                    // from the queue: seen waiting, or started, it starts
                    // over.
                    if (scan.unstartedJobSeen) {
                        await this.scans.clearUnstartedJobSeen(scan.uuid);
                    }
                    continue;
                }
                if (
                    !(await this.scans.failUnclaimedQueued(
                        scan.uuid,
                        LOST_SCAN_QUIET_MS,
                        LOST_SCAN_JOB_MESSAGE,
                    ))
                ) {
                    continue;
                }
                failed++;
                logger.warn({
                    message: `Security scan ${scan.uuid} failed: its next job will never run`,
                    context: LostScanJobs.name,
                    metadata: {
                        scanId: scan.uuid,
                        organizationId: scan.organizationId,
                        reason: verdict.reason,
                        jobStatus: job?.status,
                        jobId: job?.id,
                        jobLastError: job?.lastError,
                    },
                });
            } catch (error) {
                logger.error({
                    message: `Could not check the job of security scan ${scan.uuid}`,
                    context: LostScanJobs.name,
                    error: error instanceof Error ? error : undefined,
                    metadata: {
                        scanId: scan.uuid,
                        organizationId: scan.organizationId,
                    },
                });
            }
        }
        return failed;
    }
}
