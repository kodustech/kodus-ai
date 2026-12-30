import { JobStatus } from '@libs/core/workflow/domain/enums/job-status.enum';
import { WorkflowType } from '@libs/core/workflow/domain/enums/workflow-type.enum';

import {
    LOST_SCAN_CONFIRM_MS,
    LOST_SCAN_JOB_MESSAGE,
    LOST_SCAN_UNSTARTED_MS,
    LostScanJobs,
    lostJobVerdict,
} from './lost-scan-jobs';
import type { UnclaimedQueuedScan } from '../infrastructure/security-scan.repository';

const MIN = 60 * 1000;

/**
 * The scans and jobs a run reads. Only queued scans no job holds are
 * candidates, as findUnclaimedQueued returns them.
 */
function harness(opts: {
    scan?: Partial<UnclaimedQueuedScan>;
    job?: Record<string, unknown>;
    ready?: number | null;
}) {
    let scan: UnclaimedQueuedScan | null = {
        uuid: 'scan-1',
        organizationId: 'org-1',
        updatedAt: new Date(),
        ...opts.scan,
    };
    const failed: { uuid: string; error: string }[] = [];
    const scans = {
        findUnclaimedQueued: jest.fn(async () => (scan ? [{ ...scan }] : [])),
        markUnstartedJobSeen: jest.fn(async (uuid: string, jobId: string) => {
            if (scan) scan.unstartedJobSeen = { jobId, at: new Date() };
            return true;
        }),
        clearUnstartedJobSeen: jest.fn(async () => {
            if (scan) delete scan.unstartedJobSeen;
        }),
        failUnclaimedQueued: jest.fn(
            async (uuid: string, _quiet: number, error: string) => {
                failed.push({ uuid, error });
                scan = null;
                return true;
            },
        ),
    };
    const jobs = {
        findMany: jest.fn(async () => ({
            data: opts.job ? [opts.job] : [],
        })),
    };
    const queueProbe = {
        consumerCount: jest.fn(async () => 1),
        readyCount: jest.fn(async () =>
            opts.ready === undefined ? 0 : opts.ready,
        ),
    };
    const sweep = new LostScanJobs(
        scans as any,
        jobs as any,
        queueProbe as any,
    );
    return {
        sweep,
        scans,
        jobs,
        queueProbe,
        failed,
        seen: () => scan?.unstartedJobSeen,
        backdateSeen: (ms: number) => {
            if (scan?.unstartedJobSeen) {
                scan.unstartedJobSeen.at = new Date(
                    scan.unstartedJobSeen.at.getTime() - ms,
                );
            }
        },
    };
}

const ago = (ms: number) => new Date(Date.now() - ms);

describe('LostScanJobs', () => {
    it('fails a queued scan whose next job was dead-lettered before any worker started it', async () => {
        // The job a slice hands off to: its process could not start, the
        // message went to the dead-letter queue, and the job stayed PENDING.
        const h = harness({
            job: {
                id: 'job-08a54565',
                status: JobStatus.PENDING,
                createdAt: ago(LOST_SCAN_UNSTARTED_MS + 10 * MIN),
                startedAt: null,
            },
            ready: 0,
        });

        // First seen: a worker may be starting it.
        await expect(h.sweep.run()).resolves.toBe(0);
        expect(h.failed).toEqual([]);
        expect(h.seen()?.jobId).toBe('job-08a54565');

        // Still unstarted, still not in the queue, minutes later: lost.
        h.backdateSeen(LOST_SCAN_CONFIRM_MS);
        await expect(h.sweep.run()).resolves.toBe(1);
        expect(h.failed).toEqual([
            { uuid: 'scan-1', error: LOST_SCAN_JOB_MESSAGE },
        ]);
        expect(LOST_SCAN_JOB_MESSAGE).toMatch(
            /could not start, so the scan stopped.*Run it again/,
        );
        expect(h.jobs.findMany).toHaveBeenCalledWith({
            correlationId: 'scan-1',
            workflowType: WorkflowType.SECURITY_SCAN,
            limit: 1,
        });
    });

    it.each([JobStatus.FAILED, JobStatus.CANCELLED, JobStatus.COMPLETED])(
        'fails a queued scan whose newest job ended as %s a while ago',
        async (status) => {
            const h = harness({
                job: {
                    id: 'job-1',
                    status,
                    createdAt: ago(10 * MIN),
                    updatedAt: ago(LOST_SCAN_CONFIRM_MS + MIN),
                    lastError: 'Cannot find module',
                },
            });

            await expect(h.sweep.run()).resolves.toBe(1);
            expect(h.failed).toHaveLength(1);
            // Its state says it all: the queue is not asked.
            expect(h.queueProbe.readyCount).not.toHaveBeenCalled();
        },
    );

    it('leaves a scan whose job just failed: its message may still be retried', async () => {
        const h = harness({
            scan: { updatedAt: ago(30 * MIN) },
            job: {
                id: 'job-1',
                status: JobStatus.FAILED,
                createdAt: ago(30 * MIN),
                updatedAt: ago(30_000),
                lastError: 'spawn ENOMEM',
            },
        });

        await expect(h.sweep.run()).resolves.toBe(0);
        expect(h.failed).toEqual([]);
    });

    it('starts the confirmation over when the job was seen waiting in a backlog in between', async () => {
        const job = {
            id: 'job-1',
            status: JobStatus.PENDING,
            createdAt: ago(LOST_SCAN_UNSTARTED_MS + 10 * MIN),
        };
        const h = harness({ job, ready: 0 });

        // Nothing waiting: first sighting.
        await h.sweep.run();
        expect(h.seen()?.jobId).toBe('job-1');

        // A backlog: it may be waiting in it.
        h.queueProbe.readyCount.mockResolvedValueOnce(3);
        await h.sweep.run();
        expect(h.seen()).toBeUndefined();

        // Nothing waiting again: a worker may have just taken it. The old
        // sighting no longer counts.
        h.backdateSeen(LOST_SCAN_CONFIRM_MS * 5);
        await expect(h.sweep.run()).resolves.toBe(0);
        expect(h.failed).toEqual([]);
        expect(h.seen()?.jobId).toBe('job-1');
        expect(h.scans.markUnstartedJobSeen).toHaveBeenCalledTimes(2);
    });

    it('leaves a scan whose job a worker is running', async () => {
        const h = harness({
            job: {
                id: 'job-1',
                status: JobStatus.PROCESSING,
                createdAt: ago(60 * MIN),
                startedAt: ago(30 * MIN),
            },
        });

        await h.sweep.run();
        h.backdateSeen(LOST_SCAN_CONFIRM_MS);
        await h.sweep.run();

        expect(h.failed).toEqual([]);
        expect(h.scans.markUnstartedJobSeen).not.toHaveBeenCalled();
    });

    it('leaves a scan whose job was queued recently', async () => {
        const h = harness({
            job: {
                id: 'job-1',
                status: JobStatus.PENDING,
                createdAt: ago(LOST_SCAN_UNSTARTED_MS - MIN),
            },
            ready: 0,
        });

        await h.sweep.run();
        await h.sweep.run();

        expect(h.failed).toEqual([]);
        expect(h.seen()).toBeUndefined();
    });

    it('leaves an old unstarted job while the queue has a backlog it may be waiting in', async () => {
        const h = harness({
            job: {
                id: 'job-1',
                status: JobStatus.PENDING,
                createdAt: ago(3 * 60 * MIN),
            },
            ready: 4,
        });

        await h.sweep.run();
        h.backdateSeen(LOST_SCAN_CONFIRM_MS);
        await h.sweep.run();

        expect(h.failed).toEqual([]);
        expect(h.seen()).toBeUndefined();
    });

    it('leaves an old unstarted job when the queue cannot be read', async () => {
        const h = harness({
            job: {
                id: 'job-1',
                status: JobStatus.PENDING,
                createdAt: ago(3 * 60 * MIN),
            },
        });
        h.queueProbe.readyCount.mockRejectedValue(new Error('ECONNREFUSED'));

        await h.sweep.run();

        expect(h.failed).toEqual([]);
        expect(h.seen()).toBeUndefined();
    });

    it('does not fail a job seen unstarted only moments ago: a worker may be starting it', async () => {
        const h = harness({
            job: {
                id: 'job-1',
                status: JobStatus.PENDING,
                createdAt: ago(LOST_SCAN_UNSTARTED_MS + MIN),
            },
            ready: 0,
        });

        await h.sweep.run();
        h.backdateSeen(LOST_SCAN_CONFIRM_MS - 30_000);
        await h.sweep.run();

        expect(h.failed).toEqual([]);
        // The first sighting keeps its time.
        expect(h.scans.markUnstartedJobSeen).toHaveBeenCalledTimes(1);
    });

    it('does not count a sighting of an earlier job toward the next one', () => {
        const verdict = lostJobVerdict(
            {
                id: 'job-2',
                status: JobStatus.PENDING,
                createdAt: ago(LOST_SCAN_UNSTARTED_MS + MIN),
            },
            new Date(),
            0,
            { jobId: 'job-1', at: ago(LOST_SCAN_CONFIRM_MS * 10) },
        );

        expect(verdict.kind).toBe('suspect');
    });

    it('keeps checking the other scans when one lookup fails', async () => {
        const h = harness({});
        h.scans.findUnclaimedQueued.mockResolvedValue([
            { uuid: 'a', organizationId: 'o', updatedAt: ago(10 * MIN) },
            { uuid: 'b', organizationId: 'o', updatedAt: ago(10 * MIN) },
        ]);
        h.jobs.findMany
            .mockRejectedValueOnce(new Error('pg down'))
            .mockResolvedValueOnce({
                data: [
                    {
                        id: 'j',
                        status: JobStatus.FAILED,
                        updatedAt: ago(10 * MIN),
                    },
                ],
            });

        await expect(h.sweep.run()).resolves.toBe(1);
        expect(h.failed.map((f) => f.uuid)).toEqual(['b']);
    });
});
