import { formatHeartbeatContext } from '@libs/core/infrastructure/incident/heartbeat-context.util';
import { ErrorClassification } from '@libs/core/workflow/domain/enums/error-classification.enum';

import {
    INBOX_REAPER_CONSUMER_TIMEOUTS,
    OutboxRelayService,
    UNFINISHED_MESSAGE_RETENTION_DAYS,
} from './outbox-relay.service';

jest.mock('@libs/core/log/logger', () => ({
    createLogger: jest.fn().mockReturnValue({
        log: jest.fn(),
        debug: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
    }),
}));

describe('INBOX_REAPER_CONSUMER_TIMEOUTS', () => {
    it('covers every workflow consumer that claims inbox messages', () => {
        expect(Object.keys(INBOX_REAPER_CONSUMER_TIMEOUTS).sort()).toEqual(
            [
                'chat-with-kody-from-git',
                'workflow-events-ast',
                'workflow-events-stage-completed',
                'workflow-job-consumer.ast_graph_build',
                'workflow-job-consumer.ast_graph_incremental',
                'workflow-job-consumer.check_implementation',
                'workflow-job-consumer.cli_code_review',
                'workflow-job-consumer.code_review',
                'workflow-job-consumer.security_scan',
                'workflow-job-consumer.webhook',
            ].sort(),
        );
    });
});

describe('OutboxRelayService.reapStaleProcessingJobs', () => {
    const DEFAULT_TIMEOUT_MIN = 180;

    let jobRepository: {
        findStaleProcessing: jest.Mock;
        requeueStaleJobs: jest.Mock;
        failStaleJobs: jest.Mock;
        countReapedSince: jest.Mock;
    };
    let configService: { get: jest.Mock };
    let lock: { release: jest.Mock };
    let distributedLockService: { acquire: jest.Mock };
    let incidentManager: { failHeartbeat: jest.Mock };
    let messageBroker: { publishMessage: jest.Mock };
    let outboxRepository: { create: jest.Mock; createMany: jest.Mock };
    let dataSource: { transaction: jest.Mock };
    let transactionManager: { marker: string };
    let transactionOutcomes: string[];

    const build = () => {
        messageBroker = {
            publishMessage: jest.fn().mockResolvedValue(undefined),
        };
        outboxRepository = {
            create: jest.fn().mockResolvedValue(undefined),
            createMany: jest.fn().mockResolvedValue([]),
        };
        jobRepository = {
            findStaleProcessing: jest.fn().mockResolvedValue([]),
            requeueStaleJobs: jest.fn().mockResolvedValue([]),
            failStaleJobs: jest.fn().mockResolvedValue(0),
            // undefined: no window count available, alert on the pass alone
            countReapedSince: jest.fn().mockResolvedValue(undefined),
        };
        lock = { release: jest.fn().mockResolvedValue(undefined) };
        distributedLockService = {
            acquire: jest.fn().mockResolvedValue(lock),
        };
        incidentManager = {
            failHeartbeat: jest.fn().mockResolvedValue(undefined),
        };
        // The requeue and its resume message are written on one manager; the
        // oracle object lets a test assert that both calls received it.
        transactionManager = { marker: 'reclaim-tx' };
        transactionOutcomes = [];
        dataSource = {
            // Records whether the callback ran to completion, which is how a
            // test observes "the requeue would have committed".
            transaction: jest.fn(async (run: any) => {
                try {
                    const result = await run(transactionManager);
                    transactionOutcomes.push('committed');
                    return result;
                } catch (error) {
                    transactionOutcomes.push('rejected');
                    throw error;
                }
            }),
        };

        configService = { get: jest.fn() };

        return new OutboxRelayService(
            outboxRepository as any, // outboxRepository
            {} as any, // inboxRepository
            jobRepository as any, // jobRepository
            messageBroker as any, // messageBroker
            {} as any, // observability
            configService as any,
            distributedLockService as any,
            dataSource as any,
            {} as any, // sandboxLeaseManager
            incidentManager as any,
        );
    };

    beforeEach(() => {
        delete process.env.WORKFLOW_STALE_JOB_TIMEOUT_MINUTES;
    });

    it('reclaims to PENDING with a retry when the lease expired and budget remains, and does NOT permanently fail', async () => {
        const service = build();
        jobRepository.findStaleProcessing.mockResolvedValue([
            {
                uuid: 'job-alive-claim',
                workflowType: 'CODE_REVIEW',
                organizationId: 'org-1',
                startedAt: new Date(),
                leaseExpiresAt: new Date(Date.now() - 1000),
                retryCount: 0,
                maxRetries: 3,
            },
        ]);
        jobRepository.requeueStaleJobs.mockResolvedValue(['job-alive-claim']);

        await service.reapStaleProcessingJobs();

        expect(distributedLockService.acquire).toHaveBeenCalledTimes(1);
        expect(jobRepository.findStaleProcessing).toHaveBeenCalledTimes(1);
        expect(jobRepository.requeueStaleJobs).toHaveBeenCalledTimes(1);
        expect(jobRepository.failStaleJobs).not.toHaveBeenCalled();
        const arg = jobRepository.requeueStaleJobs.mock.calls[0][0];
        expect(arg.uuids).toEqual(['job-alive-claim']);
    });

    it('permanently fails a stale job whose retry budget is exhausted', async () => {
        const service = build();
        jobRepository.findStaleProcessing.mockResolvedValue([
            {
                uuid: 'job-dead',
                workflowType: 'CODE_REVIEW',
                organizationId: 'org-1',
                startedAt: new Date(),
                leaseExpiresAt: new Date(Date.now() - 1000),
                retryCount: 3,
                maxRetries: 3,
            },
        ]);
        jobRepository.failStaleJobs.mockResolvedValue(1);

        await service.reapStaleProcessingJobs();

        expect(jobRepository.requeueStaleJobs).not.toHaveBeenCalled();
        expect(jobRepository.failStaleJobs).toHaveBeenCalledTimes(1);
        const arg = jobRepository.failStaleJobs.mock.calls[0][0];
        expect(arg.uuids).toEqual(['job-dead']);
        expect(arg.errorClassification).toBe(ErrorClassification.PERMANENT);
    });

    it('gives a lease-less PROCESSING row its own reason, not a lease that never existed', async () => {
        const service = build();
        jobRepository.findStaleProcessing.mockResolvedValue([
            {
                // A workflow type that never took a lease: failing it is the
                // legacy path, but the incident text must not claim the lease
                // expired, which is the guess that made #1830 hard to read.
                uuid: 'job-never-leased',
                workflowType: 'CHECK_IMPLEMENTATION',
                organizationId: 'org-1',
                startedAt: new Date(Date.now() - 4 * 60 * 60 * 1000),
                leaseExpiresAt: null,
                retryCount: 0,
                maxRetries: 3,
            },
        ]);
        jobRepository.failStaleJobs.mockResolvedValue(1);

        await service.reapStaleProcessingJobs();

        expect(jobRepository.requeueStaleJobs).not.toHaveBeenCalled();
        expect(jobRepository.failStaleJobs).toHaveBeenCalledTimes(1);
        const arg = jobRepository.failStaleJobs.mock.calls[0][0];
        expect(arg.uuids).toEqual(['job-never-leased']);
        expect(arg.lastError).not.toContain('lease expired');
        expect(arg.lastError).toContain('without a lease');
    });

    it('keeps the two dead rows apart in one reap: budget spent, and never leased', async () => {
        const service = build();
        jobRepository.findStaleProcessing.mockResolvedValue([
            {
                uuid: 'job-budget-spent',
                workflowType: 'CODE_REVIEW',
                organizationId: 'org-1',
                startedAt: new Date(),
                leaseExpiresAt: new Date(Date.now() - 1000),
                retryCount: 1,
                maxRetries: 1,
            },
            {
                uuid: 'job-never-leased',
                workflowType: 'WEBHOOK',
                organizationId: 'org-2',
                startedAt: new Date(),
                leaseExpiresAt: null,
                retryCount: 0,
                maxRetries: 3,
            },
        ]);
        jobRepository.failStaleJobs.mockResolvedValue(1);

        await service.reapStaleProcessingJobs();

        expect(jobRepository.failStaleJobs).toHaveBeenCalledTimes(2);
        const byUuid = new Map(
            jobRepository.failStaleJobs.mock.calls.map((call: any[]) => [
                call[0].uuids[0],
                call[0].lastError,
            ]),
        );
        // The loss-window alert counts rows by this prefix; dropping it
        // silently zeroes `lostInWindow`.
        expect(
            (byUuid.get('job-budget-spent') as string).startsWith('Orphaned:'),
        ).toBe(true);
        expect(
            (byUuid.get('job-never-leased') as string).startsWith('Orphaned:'),
        ).toBe(true);
        expect(byUuid.get('job-budget-spent')).toContain('lease expired');
        expect(byUuid.get('job-budget-spent')).toContain(
            'Retry budget exhausted',
        );
        expect(byUuid.get('job-never-leased')).toContain('without a lease');
        expect(byUuid.get('job-never-leased')).not.toContain('lease expired');
    });

    it('reports the dead rows that landed when the other group rejects', async () => {
        const service = build();
        const logger = jest.requireMock('@libs/core/log/logger').createLogger();
        jobRepository.findStaleProcessing.mockResolvedValue([
            {
                uuid: 'job-budget-spent',
                workflowType: 'CODE_REVIEW',
                organizationId: 'org-1',
                startedAt: new Date(),
                leaseExpiresAt: new Date(Date.now() - 1000),
                retryCount: 1,
                maxRetries: 1,
            },
            {
                uuid: 'job-never-leased',
                workflowType: 'WEBHOOK',
                organizationId: 'org-2',
                startedAt: new Date(),
                leaseExpiresAt: null,
                retryCount: 0,
                maxRetries: 3,
            },
        ]);
        // The lease-expired write rejects while the lease-less one lands. With
        // Promise.all the rejection carried the whole group away, so the write
        // that did land was reported as failed and left out of the count.
        jobRepository.failStaleJobs
            .mockRejectedValueOnce(new Error('deadlock detected'))
            .mockResolvedValueOnce(1);

        await service.reapStaleProcessingJobs();

        expect(jobRepository.failStaleJobs).toHaveBeenCalledTimes(2);
        const failedWrites = logger.error.mock.calls
            .map(([entry]: [any]) => entry)
            .filter(
                (entry: any) =>
                    entry.message ===
                    'Failed to permanently fail stale workflow jobs',
            );
        expect(failedWrites).toHaveLength(1);
        expect(failedWrites[0].metadata.uuids).toEqual(['job-budget-spent']);
        // The module mock is shared by every case in this file, so read the
        // last report of this reap rather than the first one ever logged.
        const report = logger.warn.mock.calls
            .map(([entry]: [any]) => entry.message)
            .filter((message: string) => message.startsWith('Reclaimed '))
            .pop();
        expect(report).toContain('permanently failed 1');
    });

    it('keeps the repository as the receiver of the failure writes', async () => {
        const service = build();
        const receivers: unknown[] = [];
        // A real implementation reads `this.repository`, so a detached method
        // reference throws instead of failing the rows.
        jobRepository.failStaleJobs = jest.fn(function (this: unknown) {
            receivers.push(this);
            return Promise.resolve(1);
        });
        jobRepository.findStaleProcessing.mockResolvedValue([
            {
                uuid: 'job-never-leased',
                workflowType: 'WEBHOOK',
                organizationId: 'org-1',
                startedAt: new Date(),
                leaseExpiresAt: null,
                retryCount: 0,
                maxRetries: 3,
            },
        ]);

        await service.reapStaleProcessingJobs();

        expect(receivers).toEqual([jobRepository]);
    });

    it('passes an age cutoff ~ now - 180min for legacy rows', async () => {
        const service = build();
        const before = Date.now();
        jobRepository.findStaleProcessing.mockResolvedValue([
            {
                uuid: 'job-legacy',
                workflowType: 'CODE_REVIEW',
                organizationId: null,
                startedAt: new Date(),
                leaseExpiresAt: null,
                retryCount: 0,
                maxRetries: 3,
            },
        ]);

        await service.reapStaleProcessingJobs();

        const arg = jobRepository.findStaleProcessing.mock.calls[0][0];
        const expected = before - DEFAULT_TIMEOUT_MIN * 60 * 1000;
        expect(arg.olderThan.getTime()).toBeGreaterThanOrEqual(expected - 5000);
        expect(arg.olderThan.getTime()).toBeLessThanOrEqual(expected + 5000);
        expect(lock.release).toHaveBeenCalledTimes(1);
    });

    it('does nothing when the distributed lock is not acquired', async () => {
        const service = build();
        distributedLockService.acquire.mockResolvedValue(null);

        await service.reapStaleProcessingJobs();

        expect(jobRepository.findStaleProcessing).not.toHaveBeenCalled();
    });

    it('honors WORKFLOW_STALE_JOB_TIMEOUT_MINUTES override', async () => {
        process.env.WORKFLOW_STALE_JOB_TIMEOUT_MINUTES = '30';
        const service = build();
        const before = Date.now();

        await service.reapStaleProcessingJobs();

        const arg = jobRepository.findStaleProcessing.mock.calls[0][0];
        const expected = before - 30 * 60 * 1000;
        expect(arg.olderThan.getTime()).toBeGreaterThanOrEqual(expected - 5000);
        expect(arg.olderThan.getTime()).toBeLessThanOrEqual(expected + 5000);
    });

    const deadJobs = (n: number, workflowType = 'CODE_REVIEW') =>
        Array.from({ length: n }, (_, i) => ({
            uuid: `job-${workflowType}-${i}`,
            workflowType,
            organizationId: `org-${i % 2}`,
            startedAt: new Date(),
            leaseExpiresAt: new Date(Date.now() - 1000),
            retryCount: 3,
            maxRetries: 3,
        }));

    it('alerts once when small passes add up past the threshold in the window', async () => {
        const service = build();
        jobRepository.findStaleProcessing.mockResolvedValue(deadJobs(2));
        jobRepository.failStaleJobs.mockResolvedValue(2);
        jobRepository.countReapedSince.mockResolvedValue(5); // 3 before + 2 now

        await service.reapStaleProcessingJobs();

        expect(incidentManager.failHeartbeat).toHaveBeenCalledTimes(1);
        // The window is 60 min, counted on the DB clock (minutes, not a
        // JS Date that would shift with the process time zone).
        expect(jobRepository.countReapedSince).toHaveBeenCalledWith(
            60,
            'Orphaned:',
        );
    });

    it('does not alert again while the window is already past the threshold', async () => {
        const service = build();
        // A pass that alone reaches the threshold: the old per-pass alert
        // fired on it every time; the window already crossed it.
        jobRepository.findStaleProcessing.mockResolvedValue(deadJobs(6));
        jobRepository.failStaleJobs.mockResolvedValue(6);
        jobRepository.countReapedSince.mockResolvedValue(12); // 6 before + 6 now

        await service.reapStaleProcessingJobs();

        expect(incidentManager.failHeartbeat).not.toHaveBeenCalled();
    });

    it('says what was lost and where to look, without guessing OOM', async () => {
        const service = build();
        jobRepository.findStaleProcessing.mockResolvedValue(deadJobs(6));
        jobRepository.failStaleJobs.mockResolvedValue(6);

        await service.reapStaleProcessingJobs();

        const [url, message] = incidentManager.failHeartbeat.mock.calls[0];
        expect(url).toBe('API_BETTERSTACK_HEARTBEAT_OUTBOX_URL');
        expect(message).toContain('6 workflow jobs lost');
        expect(message).toContain('CODE_REVIEW: 6');
        expect(message).toContain('2 orgs');
        expect(message).toContain('StallWatchdog');
        expect(message).toContain('monitor=workflow_job_loss');
        expect(message).not.toMatch(/OOM|node pressure/);
    });

    it('still alerts on the pass alone when the window count fails, and says so', async () => {
        const service = build();
        jobRepository.findStaleProcessing.mockResolvedValue(deadJobs(6));
        jobRepository.failStaleJobs.mockResolvedValue(6);
        jobRepository.countReapedSince.mockRejectedValue(new Error('db slow'));

        await service.reapStaleProcessingJobs();

        expect(incidentManager.failHeartbeat).toHaveBeenCalledTimes(1);
        const message = incidentManager.failHeartbeat.mock.calls[0][1];
        expect(message).toContain('6 workflow jobs lost in this reaper pass');
        expect(message).toContain('window count is unavailable');
        expect(message).not.toContain('in the last 60 min');
        expect(message).not.toContain('lostInWindow=');
    });

    it('counts a workflow type named like an Object member as any other', async () => {
        const service = build();
        jobRepository.findStaleProcessing.mockResolvedValue(
            deadJobs(6, 'constructor'),
        );
        jobRepository.failStaleJobs.mockResolvedValue(6);

        await service.reapStaleProcessingJobs();

        expect(incidentManager.failHeartbeat.mock.calls[0][1]).toContain(
            'constructor: 6',
        );
    });

    it('does not hold the reaper pass (and its lock) on the heartbeat', async () => {
        const service = build();
        // 2 dead jobs: below the per-pass threshold, so only the window count
        // (5) makes this pass alert.
        jobRepository.findStaleProcessing.mockResolvedValue(deadJobs(2));
        jobRepository.failStaleJobs.mockResolvedValue(2);
        jobRepository.countReapedSince.mockResolvedValue(5);
        incidentManager.failHeartbeat.mockReturnValue(new Promise(() => {}));

        await service.reapStaleProcessingJobs();

        expect(incidentManager.failHeartbeat).toHaveBeenCalledTimes(1);
        expect(lock.release).toHaveBeenCalledTimes(1);
    });

    it('uses the stale-job heartbeat variable when it is configured', async () => {
        const service = build();
        jobRepository.findStaleProcessing.mockResolvedValue(deadJobs(6));
        jobRepository.failStaleJobs.mockResolvedValue(6);
        configService.get.mockImplementation((key: string) =>
            key === 'API_BETTERSTACK_HEARTBEAT_STALE_JOB_URL'
                ? 'https://betterstack.example/stale-job'
                : undefined,
        );

        await service.reapStaleProcessingJobs();

        expect(incidentManager.failHeartbeat.mock.calls[0][0]).toBe(
            'API_BETTERSTACK_HEARTBEAT_STALE_JOB_URL',
        );
    });

    it('requeues without paging when a batch is reclaimed for retry', async () => {
        const service = build();
        // Six rows reclaimed: all still have retry budget, so none was lost
        // and no job-loss alert may fire on this pass.
        jobRepository.findStaleProcessing.mockResolvedValue(
            Array.from({ length: 6 }, (_, i) => ({
                uuid: `job-${i}`,
                workflowType: 'CODE_REVIEW',
                organizationId: 'org-1',
                startedAt: new Date(),
                leaseExpiresAt: new Date(Date.now() - 1000),
                retryCount: 0,
                maxRetries: 3,
            })),
        );
        jobRepository.requeueStaleJobs.mockResolvedValue(
            Array.from({ length: 6 }, (_, i) => `job-${i}`),
        );

        await service.reapStaleProcessingJobs();

        expect(jobRepository.requeueStaleJobs).toHaveBeenCalledTimes(1);
        expect(incidentManager.failHeartbeat).not.toHaveBeenCalled();
    });

    it('always releases the lock, even when the repository throws', async () => {
        const service = build();
        jobRepository.findStaleProcessing.mockRejectedValue(
            new Error('db down'),
        );

        await service.reapStaleProcessingJobs();

        expect(lock.release).toHaveBeenCalledTimes(1);
    });

    it('requeues (not fails) a first-time stale job with maxRetries:1', async () => {
        const service = build();
        jobRepository.findStaleProcessing.mockResolvedValue([
            {
                uuid: 'job-impl',
                workflowType: 'CHECK_IMPLEMENTATION',
                organizationId: 'org-1',
                startedAt: new Date(),
                leaseExpiresAt: new Date(Date.now() - 1000),
                retryCount: 0,
                maxRetries: 1,
            },
        ]);
        jobRepository.requeueStaleJobs.mockResolvedValue(['job-impl']);

        await service.reapStaleProcessingJobs();

        // retryCount 0 < maxRetries 1 → still has its one retry left.
        expect(jobRepository.requeueStaleJobs).toHaveBeenCalledTimes(1);
        expect(jobRepository.requeueStaleJobs.mock.calls[0][0].uuids).toEqual([
            'job-impl',
        ]);
        expect(jobRepository.failStaleJobs).not.toHaveBeenCalled();
    });

    it('runs the dead-letter write even when the requeue write rejects', async () => {
        const service = build();
        jobRepository.findStaleProcessing.mockResolvedValue([
            {
                uuid: 'job-retry',
                workflowType: 'CODE_REVIEW',
                organizationId: 'org-1',
                startedAt: new Date(),
                leaseExpiresAt: new Date(Date.now() - 1000),
                retryCount: 0,
                maxRetries: 3,
            },
            {
                uuid: 'job-dead',
                workflowType: 'CODE_REVIEW',
                organizationId: 'org-1',
                startedAt: new Date(),
                leaseExpiresAt: new Date(Date.now() - 1000),
                retryCount: 3,
                maxRetries: 3,
            },
        ]);
        jobRepository.requeueStaleJobs.mockRejectedValue(new Error('db down'));
        jobRepository.failStaleJobs.mockResolvedValue(1);

        await service.reapStaleProcessingJobs();

        // The rejection on one write must not skip the other (Promise.allSettled).
        expect(jobRepository.failStaleJobs).toHaveBeenCalledTimes(1);
        expect(jobRepository.failStaleJobs.mock.calls[0][0].uuids).toEqual([
            'job-dead',
        ]);
    });

    it('runs the requeue write even when the dead-letter write rejects', async () => {
        const service = build();
        jobRepository.findStaleProcessing.mockResolvedValue([
            {
                uuid: 'job-retry',
                workflowType: 'CODE_REVIEW',
                organizationId: 'org-1',
                startedAt: new Date(),
                leaseExpiresAt: new Date(Date.now() - 1000),
                retryCount: 0,
                maxRetries: 3,
            },
            {
                uuid: 'job-dead',
                workflowType: 'CODE_REVIEW',
                organizationId: 'org-1',
                startedAt: new Date(),
                leaseExpiresAt: new Date(Date.now() - 1000),
                retryCount: 3,
                maxRetries: 3,
            },
        ]);
        jobRepository.requeueStaleJobs.mockResolvedValue(['job-retry']);
        jobRepository.failStaleJobs.mockRejectedValue(new Error('db down'));

        await service.reapStaleProcessingJobs();

        expect(jobRepository.requeueStaleJobs).toHaveBeenCalledTimes(1);
        expect(jobRepository.requeueStaleJobs.mock.calls[0][0].uuids).toEqual([
            'job-retry',
        ]);
    });

    it('queues one outbox resume message per requeued job, so the relay can retry the publish', async () => {
        const service = build();
        jobRepository.findStaleProcessing.mockResolvedValue([
            {
                uuid: 'job-code',
                workflowType: 'CODE_REVIEW',
                organizationId: 'org-1',
                startedAt: new Date(),
                leaseExpiresAt: new Date(Date.now() - 1000),
                retryCount: 0,
                maxRetries: 3,
            },
            {
                uuid: 'job-impl',
                workflowType: 'CHECK_IMPLEMENTATION',
                organizationId: 'org-1',
                startedAt: new Date(),
                leaseExpiresAt: new Date(Date.now() - 1000),
                retryCount: 0,
                maxRetries: 3,
            },
        ]);
        jobRepository.requeueStaleJobs.mockResolvedValue([
            'job-code',
            'job-impl',
        ]);

        await service.reapStaleProcessingJobs();

        // A row in the outbox, not a publish: the broker failing here used to
        // leave the job PENDING with no message and nothing to re-drive it.
        // One row per job, written as a single batch.
        expect(outboxRepository.createMany).toHaveBeenCalledTimes(1);
        expect(outboxRepository.create).not.toHaveBeenCalled();
        expect(messageBroker.publishMessage).not.toHaveBeenCalled();
        const rows = outboxRepository.createMany.mock.calls[0][0];
        expect(rows.map((row: any) => row.routingKey)).toEqual([
            'workflow.jobs.resumed.CODE_REVIEW',
            'workflow.jobs.resumed.CHECK_IMPLEMENTATION',
        ]);
        // Each row envelopes the mutated jobId and names the job and its type
        // in the nested payload the relay reads for the AMQP headers. The
        // messageId is assigned by the repository at insert time, since it is
        // the row uuid.
        expect(rows.map((row: any) => row.jobId)).toEqual([
            'job-code',
            'job-impl',
        ]);
        expect(rows.map((row: any) => row.payload.payload)).toEqual([
            { jobId: 'job-code', workflowType: 'CODE_REVIEW' },
            { jobId: 'job-impl', workflowType: 'CHECK_IMPLEMENTATION' },
        ]);
        for (const row of rows) {
            expect(row.payload.event_name).toBe('workflow.jobs.resumed');
            expect(row.nextAttemptAt).toBeInstanceOf(Date);
        }
    });

    it('does not republish a requeued uuid that the repo did not return (TOCTOU guard)', async () => {
        const service = build();
        jobRepository.findStaleProcessing.mockResolvedValue([
            {
                uuid: 'job-code',
                workflowType: 'CODE_REVIEW',
                organizationId: 'org-1',
                startedAt: new Date(),
                leaseExpiresAt: new Date(Date.now() - 1000),
                retryCount: 0,
                maxRetries: 3,
            },
        ]);
        // The guarded UPDATE returned no rows (it flipped none).
        jobRepository.requeueStaleJobs.mockResolvedValue([]);

        await service.reapStaleProcessingJobs();

        expect(messageBroker.publishMessage).not.toHaveBeenCalled();
        expect(outboxRepository.createMany).not.toHaveBeenCalled();
    });

    it('passes the batch organization ids to the requeue write (tenant traceability)', async () => {
        const service = build();
        jobRepository.findStaleProcessing.mockResolvedValue([
            {
                uuid: 'job-a',
                workflowType: 'CODE_REVIEW',
                organizationId: 'org-1',
                startedAt: new Date(),
                leaseExpiresAt: new Date(Date.now() - 1000),
                retryCount: 0,
                maxRetries: 3,
            },
            {
                uuid: 'job-b',
                workflowType: 'CHECK_IMPLEMENTATION',
                organizationId: 'org-2',
                startedAt: new Date(),
                leaseExpiresAt: new Date(Date.now() - 1000),
                retryCount: 0,
                maxRetries: 3,
            },
            {
                uuid: 'job-c',
                workflowType: 'CODE_REVIEW',
                organizationId: 'org-1',
                startedAt: new Date(),
                leaseExpiresAt: new Date(Date.now() - 1000),
                retryCount: 0,
                maxRetries: 3,
            },
        ]);
        jobRepository.requeueStaleJobs.mockResolvedValue([
            'job-a',
            'job-b',
            'job-c',
        ]);

        await service.reapStaleProcessingJobs();

        // Deduplicated, so the repository's log line can be filtered per tenant
        // instead of carrying a bare uuid list.
        expect(jobRepository.requeueStaleJobs).toHaveBeenCalledWith(
            expect.objectContaining({
                uuids: ['job-a', 'job-b', 'job-c'],
                organizationIds: ['org-1', 'org-2'],
            }),
            transactionManager,
        );
    });

    it('writes every resume message on the requeue transaction, so both commit together', async () => {
        const service = build();
        const jobs = Array.from({ length: 3 }, (_, i) => ({
            uuid: `job-tx-${i}`,
            workflowType: 'CODE_REVIEW',
            organizationId: 'org-1',
            startedAt: new Date(),
            leaseExpiresAt: new Date(Date.now() - 1000),
            retryCount: 0,
            maxRetries: 3,
        }));
        jobRepository.findStaleProcessing.mockResolvedValue(jobs);
        jobRepository.requeueStaleJobs.mockResolvedValue(
            jobs.map((j) => j.uuid),
        );

        await service.reapStaleProcessingJobs();

        expect(dataSource.transaction).toHaveBeenCalledTimes(1);
        // The UPDATE runs on the transaction, not on the repository's own
        // connection: a requeue that committed on its own would survive a
        // rolled-back message write and strand the job in PENDING.
        expect(jobRepository.requeueStaleJobs).toHaveBeenCalledWith(
            expect.objectContaining({ uuids: jobs.map((j) => j.uuid) }),
            transactionManager,
        );
        // One batch for the whole backlog, on that same manager: a per-job
        // write pair held the transaction open for 2 round trips per item.
        expect(outboxRepository.createMany).toHaveBeenCalledTimes(1);
        expect(outboxRepository.createMany.mock.calls[0][0]).toHaveLength(3);
        expect(outboxRepository.createMany.mock.calls[0][1]).toBe(
            transactionManager,
        );
    });

    it('refuses to requeue a job with no workflow type instead of committing it without a message', async () => {
        const service = build();
        jobRepository.findStaleProcessing.mockResolvedValue([
            {
                uuid: 'job-no-type',
                workflowType: undefined,
                organizationId: 'org-1',
                startedAt: new Date(),
                leaseExpiresAt: new Date(Date.now() - 1000),
                retryCount: 0,
                maxRetries: 3,
            },
        ]);
        jobRepository.requeueStaleJobs.mockResolvedValue(['job-no-type']);

        await expect(
            service.reapStaleProcessingJobs(),
        ).resolves.toBeUndefined();

        // No message is written, so the transaction throws and the requeue is
        // never committed: the row stays PROCESSING with its expired lease
        // rather than going PENDING with nothing to re-drive it.
        expect(outboxRepository.createMany).not.toHaveBeenCalled();
        expect(transactionOutcomes).toEqual(['rejected']);
        expect(incidentManager.failHeartbeat).not.toHaveBeenCalled();
    });

    it('rolls the requeue back when a resume write rejects, so the next cycle reclaims the job', async () => {
        const service = build();
        const jobs = Array.from({ length: 2 }, (_, i) => ({
            uuid: `job-back-${i}`,
            workflowType: 'CODE_REVIEW',
            organizationId: 'org-1',
            startedAt: new Date(),
            leaseExpiresAt: new Date(Date.now() - 1000),
            retryCount: 0,
            maxRetries: 3,
        }));
        jobRepository.findStaleProcessing.mockResolvedValue(jobs);
        jobRepository.requeueStaleJobs.mockResolvedValue(
            jobs.map((j) => j.uuid),
        );
        outboxRepository.createMany.mockRejectedValueOnce(
            new Error('outbox is down'),
        );

        await expect(
            service.reapStaleProcessingJobs(),
        ).resolves.toBeUndefined();

        // The transaction aborted on the batch, so the reconciliation is
        // reported as nothing reaped rather than as a half-written batch.
        expect(outboxRepository.createMany).toHaveBeenCalledTimes(1);
        expect(transactionOutcomes).toEqual(['rejected']);
        expect(incidentManager.failHeartbeat).not.toHaveBeenCalled();

        // The rows are still PROCESSING (the transaction rolled the flip back),
        // so the next cycle sees them again and retries both writes.
        await service.reapStaleProcessingJobs();

        expect(jobRepository.requeueStaleJobs).toHaveBeenCalledTimes(2);
        expect(outboxRepository.createMany).toHaveBeenCalledTimes(2);
        expect(transactionOutcomes).toEqual(['rejected', 'committed']);
        expect(incidentManager.failHeartbeat).not.toHaveBeenCalled();
    });

    it('rolls the requeue back when the outbox client throws synchronously', async () => {
        const service = build();
        const jobs = Array.from({ length: 3 }, (_, i) => ({
            uuid: `job-sync-${i}`,
            workflowType: 'CODE_REVIEW',
            organizationId: 'org-1',
            startedAt: new Date(),
            leaseExpiresAt: new Date(Date.now() - 1000),
            retryCount: 0,
            maxRetries: 3,
        }));
        jobRepository.findStaleProcessing.mockResolvedValue(jobs);
        jobRepository.requeueStaleJobs.mockResolvedValue(
            jobs.map((j) => j.uuid),
        );
        // A client that throws synchronously used to break out of the write
        // loop; inside the transaction it aborts the batch the same way a
        // rejection does, and the requeue rolls back with it.
        outboxRepository.createMany
            .mockImplementationOnce(() => {
                throw new Error('outbox connection closed');
            })
            .mockResolvedValue([]);

        await expect(
            service.reapStaleProcessingJobs(),
        ).resolves.toBeUndefined();

        expect(outboxRepository.createMany).toHaveBeenCalledTimes(1);
        expect(incidentManager.failHeartbeat).not.toHaveBeenCalled();
    });
});

describe('OutboxRelayService relay loop across a broker outage', () => {
    const readyMessage = {
        uuid: 'outbox-1',
        exchange: 'workflow.exchange',
        routingKey: 'workflow.jobs.created.CODE_REVIEW',
        attempts: 0,
        payload: { payload: { jobId: 'job-1', correlationId: 'corr-1' } },
    };

    let brokerConnected: boolean;
    let outboxRepository: {
        claimBatch: jest.Mock;
        markAsSent: jest.Mock;
        markAsFailed: jest.Mock;
    };
    let messageBroker: { isConnected: jest.Mock; publishMessage: jest.Mock };
    let service: OutboxRelayService;

    beforeEach(() => {
        jest.useFakeTimers();
        brokerConnected = false;
        outboxRepository = {
            // The row stays READY until a cycle claims it.
            claimBatch: jest
                .fn()
                .mockResolvedValueOnce([readyMessage])
                .mockResolvedValue([]),
            markAsSent: jest.fn().mockResolvedValue(undefined),
            markAsFailed: jest.fn().mockResolvedValue(undefined),
        };
        messageBroker = {
            isConnected: jest.fn(() => brokerConnected),
            publishMessage: jest.fn().mockResolvedValue(undefined),
        };
        const observability = {
            runInSpan: jest.fn((_name, fn) => fn({ setAttributes: jest.fn() })),
        };

        service = new OutboxRelayService(
            outboxRepository as any,
            {} as any, // inboxRepository
            {} as any, // jobRepository
            messageBroker as any,
            observability as any,
            { get: jest.fn() } as any,
            {} as any, // distributedLockService
            {} as any, // dataSource
            {} as any, // sandboxLeaseManager
        );
    });

    afterEach(() => {
        service.onModuleDestroy();
        jest.useRealTimers();
    });

    it('keeps polling while the broker is down and publishes the READY message once it is back', async () => {
        service.onApplicationBootstrap();
        await jest.advanceTimersByTimeAsync(30_000);

        expect(messageBroker.isConnected.mock.calls.length).toBeGreaterThan(1);
        expect(outboxRepository.claimBatch).not.toHaveBeenCalled();
        expect(messageBroker.publishMessage).not.toHaveBeenCalled();

        brokerConnected = true;
        await jest.advanceTimersByTimeAsync(3_000);

        expect(messageBroker.publishMessage).toHaveBeenCalledTimes(1);
        expect(messageBroker.publishMessage.mock.calls[0][0]).toEqual({
            exchange: readyMessage.exchange,
            routingKey: readyMessage.routingKey,
        });
        expect(outboxRepository.markAsSent).toHaveBeenCalledWith('outbox-1');
        expect(outboxRepository.markAsFailed).not.toHaveBeenCalled();
    });

    it('starts a single loop even when bootstrapped twice', async () => {
        service.onApplicationBootstrap();
        service.onApplicationBootstrap();

        expect(messageBroker.isConnected).toHaveBeenCalledTimes(1);

        await jest.advanceTimersByTimeAsync(30_000);
        const cycles = messageBroker.isConnected.mock.calls.length;
        // 1s, 2s, then 3s apart: ~11 cycles in 30 s for one loop.
        expect(cycles).toBeLessThanOrEqual(12);
    });

    it('reports its liveness: not started, running with a fresh cycle, stopped', async () => {
        expect(service.getLiveness()).toEqual({
            state: 'not_started',
            lastCycleAt: undefined,
        });

        service.onApplicationBootstrap();
        await jest.advanceTimersByTimeAsync(10_000);

        const running = service.getLiveness();
        expect(running.state).toBe('running');
        expect(Date.now() - running.lastCycleAt!).toBeLessThanOrEqual(3_000);

        service.onModuleDestroy();
        expect(service.getLiveness().state).toBe('stopped');
    });

    it('stops advancing its last cycle while a cycle hangs', async () => {
        service.onApplicationBootstrap();
        await jest.advanceTimersByTimeAsync(5_000);

        brokerConnected = true;
        outboxRepository.claimBatch
            .mockReset()
            .mockReturnValue(new Promise(() => undefined));
        await jest.advanceTimersByTimeAsync(3_000);
        const stuckAt = service.getLiveness().lastCycleAt!;

        await jest.advanceTimersByTimeAsync(5 * 60_000);

        expect(service.getLiveness().lastCycleAt).toBe(stuckAt);
        expect(Date.now() - stuckAt).toBeGreaterThanOrEqual(5 * 60_000);
    });
});

describe('OutboxRelayService names the lost work', () => {
    const build = (over: {
        jobRepository?: any;
        inboxRepository?: any;
        configService?: any;
    }) => {
        const lock = { release: jest.fn().mockResolvedValue(undefined) };
        const incidentManager = {
            failHeartbeat: jest.fn().mockResolvedValue(undefined),
        };
        const configService = over.configService ?? { get: jest.fn() };
        const service = new OutboxRelayService(
            {} as any,
            over.inboxRepository ?? ({} as any),
            over.jobRepository ?? ({} as any),
            {} as any,
            {
                runInSpan: (_n: string, fn: (s: any) => any) =>
                    fn({ setAttributes: jest.fn(), setAttribute: jest.fn() }),
            } as any,
            configService as any,
            { acquire: jest.fn().mockResolvedValue(lock) } as any,
            {} as any,
            {} as any,
            incidentManager as any,
        );
        return { service, incidentManager };
    };

    it('says when the lost jobs started and which PRs lost their review', async () => {
        const job = (i: number, pr: number, startedAt: string) => ({
            uuid: `job-${i}`,
            workflowType: 'CODE_REVIEW',
            organizationId: 'org-1',
            startedAt: new Date(startedAt),
            payload: {
                platformType: 'GITHUB',
                codeManagementPayload: {
                    pull_request: { number: pr },
                    repository: { full_name: 'wellvector/wellvector-app' },
                },
            },
        });
        const { service, incidentManager } = build({
            jobRepository: {
                failStaleJobs: jest.fn().mockResolvedValue(5),
                findStaleProcessing: jest
                    .fn()
                    .mockResolvedValue([
                        job(1, 8129, '2026-11-19T13:20:41Z'),
                        job(2, 8129, '2026-11-19T13:25:00Z'),
                        job(3, 8130, '2026-11-19T13:26:00Z'),
                        job(4, 8131, '2026-11-19T13:27:00Z'),
                        job(5, 8133, '2026-11-19T13:29:58Z'),
                    ]),
                countReapedSince: jest.fn().mockResolvedValue(5),
            },
        });

        await service.reapStaleProcessingJobs();

        const text = incidentManager.failHeartbeat.mock.calls[0][1];
        expect(text).toContain('Started between 13:20:41Z and 13:29:58Z');
        expect(text).toContain('wellvector/wellvector-app#8129 (2)');
        expect(text).toContain("this alert's host only ran the reaper");
    });

    // #1902 review: a job that held a lease reaches the loss alert only after
    // its retries ran out, and its worker stopped minutes ago, not
    // WORKFLOW_STALE_JOB_TIMEOUT_MINUTES ago. Only the lease-less rows keep
    // main's "about 180 min ago ... are not retried" wording.
    it('tells jobs that used every retry apart from jobs that never held a lease', async () => {
        delete process.env.WORKFLOW_STALE_JOB_TIMEOUT_MINUTES;
        const review = (
            i: number,
            organizationId: string,
            repository: string,
            pr: number,
            startedAt: string,
        ) => ({
            uuid: `job-${i}`,
            workflowType: 'CODE_REVIEW',
            organizationId,
            startedAt: new Date(startedAt),
            leaseExpiresAt: new Date('2026-12-29T14:31:40Z'),
            retryCount: 1,
            maxRetries: 1,
            payload: {
                platformType: 'GITHUB',
                codeManagementPayload: {
                    pull_request: { number: pr },
                    repository: { full_name: repository },
                },
            },
        });
        const learning = (i: number, startedAt: string) => ({
            uuid: `job-${i}`,
            workflowType: 'CRON_KODY_LEARNING',
            organizationId: 'org-c',
            startedAt: new Date(startedAt),
            leaseExpiresAt: null,
            retryCount: 0,
            maxRetries: 3,
            payload: null,
        });
        const { service, incidentManager } = build({
            jobRepository: {
                failStaleJobs: jest
                    .fn()
                    .mockResolvedValueOnce(3)
                    .mockResolvedValueOnce(2),
                findStaleProcessing: jest
                    .fn()
                    .mockResolvedValue([
                        review(
                            1,
                            'org-a',
                            'acme/payments-api',
                            41,
                            '2026-12-29T14:02:10Z',
                        ),
                        review(
                            2,
                            'org-a',
                            'acme/payments-api',
                            41,
                            '2026-12-29T14:05:00Z',
                        ),
                        review(
                            3,
                            'org-b',
                            'acme/web',
                            7,
                            '2026-12-29T14:07:30Z',
                        ),
                        learning(4, '2026-12-29T11:20:00Z'),
                        learning(5, '2026-12-29T11:21:00Z'),
                    ]),
                countReapedSince: jest.fn().mockResolvedValue(5),
            },
        });
        const logger = (service as any).logger;
        logger.error.mockClear();

        await service.reapStaleProcessingJobs();

        const expected =
            '5 workflow jobs lost in the last 60 min (this pass: CODE_REVIEW: 3, CRON_KODY_LEARNING: 2; 3 orgs). ' +
            '3 had used every retry: the worker running the last attempt stopped mid-job (froze or was killed) and its lease expired, so they were marked FAILED. ' +
            '2 held no lease: the worker running them stopped mid-job (froze or was killed) about 180 min ago; they were marked FAILED and are not retried. ' +
            'Started between 11:20:00Z and 14:07:30Z. Most affected: acme/payments-api#41 (2), acme/web#7. ' +
            "The stuck code is in that worker's StallWatchdog report / worker_stall alert from then; this alert's host only ran the reaper.";
        expect(
            logger.error.mock.calls
                .map(([entry]: [{ message: string }]) => entry.message)
                .filter((message: string) => message.startsWith('JOB LOSS: ')),
        ).toEqual([`JOB LOSS: ${expected}`]);
        // The context suffix (host, release, counts) is formatHeartbeatContext's
        // to shape and its own spec's to pin; this case owns the message.
        expect(incidentManager.failHeartbeat.mock.calls).toEqual([
            [
                'API_BETTERSTACK_HEARTBEAT_OUTBOX_URL',
                `${expected} ${formatHeartbeatContext(undefined, undefined, {
                    monitor: 'workflow_job_loss',
                    lostInWindow: 5,
                    reapedCount: 5,
                })}`,
            ],
        ]);
    });

    it('logs the workers that held the reclaimed locks, read before the reclaim clears them, and raises no incident', async () => {
        const order: string[] = [];
        const consumer = 'workflow-job-consumer.code_review';
        const inboxRepository = {
            staleHoldersByConsumer: jest.fn(async (consumerId: string) => {
                order.push(`holders:${consumerId}`);
                return consumerId === consumer
                    ? [
                          {
                              lockedBy: 'ip-10-100-1-2.ec2.internal',
                              count: 9,
                              oldestLockedAt: '2026-11-19T11:30:12.000Z',
                              newestLockedAt: '2026-11-19T11:39:55.000Z',
                          },
                      ]
                    : [];
            }),
            reclaimStaleMessagesByConsumer: jest.fn(
                async (consumerId: string) => {
                    order.push(`reclaim:${consumerId}`);
                    return consumerId === consumer ? 9 : 0;
                },
            ),
        };
        const { service, incidentManager } = build({ inboxRepository });
        const logger = (service as any).logger;
        logger.error.mockClear();

        await service.reclaimStaleInbox();

        expect(order.indexOf(`holders:${consumer}`)).toBeLessThan(
            order.indexOf(`reclaim:${consumer}`),
        );
        expect(logger.error).toHaveBeenCalledWith(
            expect.objectContaining({
                message: expect.stringContaining(
                    'held by ip-10-100-1-2.ec2.internal (9), taken between 11:30:12Z and 11:39:55Z',
                ),
            }),
        );
        expect(incidentManager.failHeartbeat).not.toHaveBeenCalled();
    });

    it.each([
        'workflow-events-stage-completed',
        'workflow-events-ast',
        'chat-with-kody-from-git',
    ])(
        'raises the incident for %s, whose loss no job reaper reports',
        async (consumer) => {
            const inboxRepository = {
                staleHoldersByConsumer: jest.fn().mockResolvedValue([]),
                reclaimStaleMessagesByConsumer: jest.fn(
                    async (consumerId: string) =>
                        consumerId === consumer ? 7 : 0,
                ),
            };
            const { service, incidentManager } = build({ inboxRepository });

            await service.reclaimStaleInbox();

            expect(incidentManager.failHeartbeat).toHaveBeenCalledTimes(1);
            const [url, message] = incidentManager.failHeartbeat.mock.calls[0];
            expect(url).toBe('API_BETTERSTACK_HEARTBEAT_OUTBOX_URL');
            expect(message).toContain(
                `High inbox reclaim rate for ${consumer}`,
            );
            expect(message).toContain('monitor=inbox_reclaim_rate');
        },
    );

    it('uses the inbox-reclaim heartbeat variable when it is configured', async () => {
        const inboxRepository = {
            staleHoldersByConsumer: jest.fn().mockResolvedValue([]),
            reclaimStaleMessagesByConsumer: jest.fn(async () => 7),
        };
        const configService = {
            get: jest.fn((key: string) =>
                key === 'API_BETTERSTACK_HEARTBEAT_INBOX_RECLAIM_URL'
                    ? 'https://betterstack.example/inbox-reclaim'
                    : undefined,
            ),
        };
        const { service, incidentManager } = build({
            inboxRepository,
            configService,
        });

        await service.reclaimStaleInbox();

        expect(incidentManager.failHeartbeat.mock.calls[0][0]).toBe(
            'API_BETTERSTACK_HEARTBEAT_INBOX_RECLAIM_URL',
        );
    });

    it('raises no incident for an event consumer at or under the rate', async () => {
        const inboxRepository = {
            staleHoldersByConsumer: jest.fn().mockResolvedValue([]),
            reclaimStaleMessagesByConsumer: jest.fn(
                async (consumerId: string) =>
                    consumerId === 'workflow-events-ast' ? 5 : 0,
            ),
        };
        const { service, incidentManager } = build({ inboxRepository });

        await service.reclaimStaleInbox();

        expect(incidentManager.failHeartbeat).not.toHaveBeenCalled();
    });

    it('raises one reclaim incident per consumer per loss window, not one per pass', async () => {
        const inboxRepository = {
            staleHoldersByConsumer: jest.fn().mockResolvedValue([]),
            reclaimStaleMessagesByConsumer: jest.fn(
                async (consumerId: string) =>
                    consumerId === 'workflow-events-ast' ? 7 : 0,
            ),
        };
        const { service, incidentManager } = build({ inboxRepository });
        const now = jest.spyOn(Date, 'now');
        const start = Date.parse('2026-11-20T12:00:00Z');
        try {
            now.mockReturnValue(start);
            await service.reclaimStaleInbox();
            now.mockReturnValue(start + 5 * 60_000);
            await service.reclaimStaleInbox();
            expect(incidentManager.failHeartbeat).toHaveBeenCalledTimes(1);

            now.mockReturnValue(start + 61 * 60_000);
            await service.reclaimStaleInbox();
            expect(incidentManager.failHeartbeat).toHaveBeenCalledTimes(2);
        } finally {
            now.mockRestore();
        }
    });

    it("keeps each consumer's window apart: one consumer's alert never silences another's", async () => {
        let lossy = ['workflow-events-ast'];
        const inboxRepository = {
            staleHoldersByConsumer: jest.fn().mockResolvedValue([]),
            reclaimStaleMessagesByConsumer: jest.fn(
                async (consumerId: string) =>
                    lossy.includes(consumerId) ? 7 : 0,
            ),
        };
        const { service, incidentManager } = build({ inboxRepository });

        await service.reclaimStaleInbox();
        lossy = ['workflow-events-ast', 'chat-with-kody-from-git'];
        await service.reclaimStaleInbox();

        const alerted = incidentManager.failHeartbeat.mock.calls.map(
            ([, message]: [string, string]) =>
                message.match(/rate for (\S+):/)?.[1],
        );
        expect(alerted).toEqual([
            'workflow-events-ast',
            'chat-with-kody-from-git',
        ]);
    });

    it('tries again on the next pass when the incident was not delivered', async () => {
        const inboxRepository = {
            staleHoldersByConsumer: jest.fn().mockResolvedValue([]),
            reclaimStaleMessagesByConsumer: jest.fn(
                async (consumerId: string) =>
                    consumerId === 'workflow-events-ast' ? 7 : 0,
            ),
        };
        const { service, incidentManager } = build({ inboxRepository });
        incidentManager.failHeartbeat.mockRejectedValueOnce(
            new Error('betterstack down'),
        );

        await service.reclaimStaleInbox();
        await new Promise((resolve) => setImmediate(resolve));
        await service.reclaimStaleInbox();

        expect(incidentManager.failHeartbeat).toHaveBeenCalledTimes(2);
    });

    it('still reclaims when the holders cannot be read', async () => {
        const inboxRepository = {
            staleHoldersByConsumer: jest
                .fn()
                .mockRejectedValue(new Error('db down')),
            reclaimStaleMessagesByConsumer: jest.fn().mockResolvedValue(7),
        };
        const { service } = build({ inboxRepository });

        await service.reclaimStaleInbox();

        expect(
            inboxRepository.reclaimStaleMessagesByConsumer,
        ).toHaveBeenCalled();
    });
});

describe('OutboxRelayService.cleanupOldMessages', () => {
    it('also deletes messages that never finished, past the retention window, so their jobs can go', async () => {
        const outboxRepository = {
            deleteProcessedOlderThan: jest.fn().mockResolvedValue(4),
            deleteUnsentOlderThan: jest.fn().mockResolvedValue(1),
        };
        const inboxRepository = {
            deleteProcessedOlderThan: jest.fn().mockResolvedValue(5),
            deleteUnprocessedOlderThan: jest.fn().mockResolvedValue(28),
        };
        const service = new OutboxRelayService(
            outboxRepository as any,
            inboxRepository as any,
            {} as any, // jobRepository
            {} as any, // messageBroker
            {} as any, // observability
            { get: jest.fn() } as any, // configService
            {} as any, // distributedLockService
            {} as any, // dataSource
            {} as any, // sandboxLeaseManager
        );

        const before = Date.now();
        await service.cleanupOldMessages();

        const daysAgo = (mock: jest.Mock) =>
            Math.round(
                (before - (mock.mock.calls[0][0] as Date).getTime()) /
                    86_400_000,
            );
        expect(daysAgo(outboxRepository.deleteProcessedOlderThan)).toBe(7);
        expect(daysAgo(inboxRepository.deleteProcessedOlderThan)).toBe(7);
        expect(daysAgo(outboxRepository.deleteUnsentOlderThan)).toBe(
            UNFINISHED_MESSAGE_RETENTION_DAYS,
        );
        expect(daysAgo(inboxRepository.deleteUnprocessedOlderThan)).toBe(
            UNFINISHED_MESSAGE_RETENTION_DAYS,
        );
    });
});
