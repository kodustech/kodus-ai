import { GatedCron } from '@libs/core/infrastructure/services/cron-run-gate';
import * as os from 'os';
import { jobFields } from '@libs/core/infrastructure/activity/job-fields';
import { createLogger } from '@libs/core/log/logger';
import { ObservabilityService } from '@libs/core/log/observability.service';
import { IncidentManagerService } from '@libs/core/infrastructure/incident/incident-manager.service';
import {
    Injectable,
    Inject,
    Optional,
    OnApplicationBootstrap,
    OnModuleDestroy,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { CronExpression } from '@nestjs/schedule';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';

import {
    IOutboxMessageRepository,
    OUTBOX_MESSAGE_REPOSITORY_TOKEN,
} from '@libs/core/workflow/domain/contracts/outbox-message.repository.contract';
import {
    IInboxMessageRepository,
    INBOX_MESSAGE_REPOSITORY_TOKEN,
} from '@libs/core/workflow/domain/contracts/inbox-message.repository.contract';
import {
    IWorkflowJobRepository,
    WORKFLOW_JOB_REPOSITORY_TOKEN,
} from '@libs/core/workflow/domain/contracts/workflow-job.repository.contract';
import {
    IOutboxRelayHealth,
    OutboxRelayLiveness,
} from '@libs/core/workflow/domain/contracts/outbox-relay-health.contract';
import { JobStatus } from '@libs/core/workflow/domain/enums/job-status.enum';
import { ErrorClassification } from '@libs/core/workflow/domain/enums/error-classification.enum';
import { OutboxMessageModel } from './repositories/schemas/outbox-message.model';
import { OutboxMessage } from '@libs/core/workflow/domain/interfaces/outbox-message.interface';
import {
    DistributedLock,
    DistributedLockService,
} from './distributed-lock.service';

import {
    IMessageBrokerService,
    MESSAGE_BROKER_SERVICE_TOKEN,
    MessagePayload,
} from '@libs/core/domain/contracts/message-broker.service.contracts';
import {
    calculateBackoffInterval,
    BackoffOptions,
} from '@libs/common/utils/polling';
import { formatHeartbeatContext } from '@libs/core/infrastructure/incident/heartbeat-context.util';
import { describeLostJobs, describeStaleHolders } from './lost-work-alerts';
import {
    ISandboxLeaseManager,
    SANDBOX_LEASE_MANAGER_TOKEN,
} from '@libs/sandbox/domain/contracts/sandbox-lease-manager.contract';
import {
    SANDBOX_INVALIDATE_ROUTING_KEY,
    SandboxInvalidatePayload,
} from '@libs/sandbox/domain/events/sandbox-invalidate.event';

/**
 * Backoff configuration for outbox relay.
 * Progression: 2s, 4s, 8s, 16s, 32s, 64s, ... up to 1 hour
 */
const OUTBOX_BACKOFF: BackoffOptions = {
    baseInterval: 2000, // 2 seconds
    maxInterval: 3600000, // 1 hour
    jitterFactor: 0.1, // ±10% jitter
    multiplier: 2, // Exponential
};

const DEFAULT_OUTBOX_MAX_ATTEMPTS = 10;
const DEFAULT_OUTBOX_PUBLISH_TIMEOUT_MS = 15000;

/**
 * Inbox/outbox messages that never finished are deleted after this, the
 * same window WorkflowJobRetentionService keeps finished jobs.
 */
export const UNFINISHED_MESSAGE_RETENTION_DAYS = 30;

// A job orphaned in PROCESSING beyond this is unrecoverable: the worker
// that owned it died without a terminal update. Must sit above every
// legitimate recovery window — the 105-min job abort timeout
// (job-processor-router.service.ts) and the 150-min inbox claim timeout —
// so an actively running or reclaimable job is never reaped.
const DEFAULT_STALE_JOB_TIMEOUT_MINUTES = 180;

// Every reaped job's lastError starts with this; the loss alert counts them.
const REAPED_LAST_ERROR_PREFIX = 'Orphaned:';

// BetterStack heartbeats. The stale-job and inbox-reclaim alerts each take a
// variable of their own so they can be routed or silenced independently; when
// it is unset they keep failing the shared outbox heartbeat.
const OUTBOX_HEARTBEAT_ENV = 'API_BETTERSTACK_HEARTBEAT_OUTBOX_URL';
const STALE_JOB_HEARTBEAT_ENV = 'API_BETTERSTACK_HEARTBEAT_STALE_JOB_URL';
const INBOX_RECLAIM_HEARTBEAT_ENV =
    'API_BETTERSTACK_HEARTBEAT_INBOX_RECLAIM_URL';

// Loss alert: jobs reaped within the window, alerted when the count crosses
// the threshold (edge-triggered across passes, so a burst alerts once, and
// losses spread over many small passes still alert).
const LOSS_ALERT_WINDOW_MINUTES = 60;
const LOSS_ALERT_THRESHOLD = 5;

// Cadence of the stale-job reaper. It matches the job lease TTL (90 s), so a
// dead worker is replaced within about a minute of its lease expiring instead
// of waiting for the next slow pass. Overridable for ops/testing; the
// threshold (WORKFLOW_STALE_JOB_TIMEOUT_MINUTES) still bounds eligibility for
// rows without a lease, so a faster cadence only means quicker detection.
const STALE_JOB_REAPER_CRON =
    process.env.WORKFLOW_STALE_JOB_REAPER_CRON || CronExpression.EVERY_MINUTE;

export const INBOX_REAPER_CONSUMER_TIMEOUTS = {
    'workflow-job-consumer.webhook': 20 * 60 * 1000,
    'workflow-job-consumer.check_implementation': 20 * 60 * 1000,
    'workflow-job-consumer.code_review': 2.5 * 60 * 60 * 1000,
    'workflow-job-consumer.ast_graph_build': 30 * 60 * 1000,
    'workflow-job-consumer.ast_graph_incremental': 15 * 60 * 1000,
    'workflow-job-consumer.security_scan': 45 * 60 * 1000,
    // 28-min job timeout (job-processor-router.service.ts) plus margin.
    'workflow-job-consumer.cli_code_review': 45 * 60 * 1000,
    'workflow-events-stage-completed': 20 * 60 * 1000,
    'workflow-events-ast': 20 * 60 * 1000,
    // MessageClaimService claims (one conversation reply per comment event)
    // expire after 15 min; a claim whose worker died is never redelivered, so
    // without this it stayed PROCESSING forever.
    'chat-with-kody-from-git': 30 * 60 * 1000,
} as const;

// Consumers whose messages carry a workflow job that reapStaleProcessingJobs
// reaps and alerts.
const JOB_CONSUMER_PREFIX = 'workflow-job-consumer.';

function countBy(values: string[]): Record<string, number> {
    // A Map, not a plain object: a key like 'constructor' must not read an
    // inherited member.
    const counts = new Map<string, number>();
    for (const v of values) counts.set(v, (counts.get(v) ?? 0) + 1);
    return Object.fromEntries(counts);
}

function parsePositiveIntEnv(envKey: string, fallback: number): number {
    const raw = process.env[envKey];
    if (!raw) return fallback;
    const parsed = Number.parseInt(raw, 10);
    if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
    return parsed;
}

// Helper interface to type the payload content we expect
interface MessagePayloadContent {
    correlationId?: string;
    workflowType?: string;
    jobId?: string;
    [key: string]: unknown;
}

@Injectable()
export class OutboxRelayService
    implements OnApplicationBootstrap, OnModuleDestroy, IOutboxRelayHealth
{
    private isDestroyed = false;
    private isPolling = false;
    private lastCycleAt?: number;
    private isCleaning = false;
    private readonly instanceId = os.hostname();
    private readonly maxAttemptsOutbox = parsePositiveIntEnv(
        'WORKFLOW_OUTBOX_MAX_ATTEMPTS',
        DEFAULT_OUTBOX_MAX_ATTEMPTS,
    );
    private readonly publishTimeoutMs = parsePositiveIntEnv(
        'WORKFLOW_OUTBOX_PUBLISH_TIMEOUT_MS',
        DEFAULT_OUTBOX_PUBLISH_TIMEOUT_MS,
    );
    private readonly staleJobTimeoutMinutes = parsePositiveIntEnv(
        'WORKFLOW_STALE_JOB_TIMEOUT_MINUTES',
        DEFAULT_STALE_JOB_TIMEOUT_MINUTES,
    );

    private readonly BATCH_SIZE = 50;
    private readonly MIN_INTERVAL = 100; // 100ms when there is work
    private readonly MAX_INTERVAL = 3000; // 3s when idle (optimized for better latency)
    private currentInterval = 1000;

    private readonly logger = createLogger(OutboxRelayService.name);

    /**
     * When each consumer last raised the reclaim incident. A dead worker's
     * locks cross the claim timeout over several passes; one incident per
     * consumer per loss window, not one per pass. Per process: an instance
     * that takes over the reaper lock may alert once more.
     */
    private readonly reclaimAlertedAt = new Map<string, number>();

    constructor(
        @Inject(OUTBOX_MESSAGE_REPOSITORY_TOKEN)
        private readonly outboxRepository: IOutboxMessageRepository,
        @Inject(INBOX_MESSAGE_REPOSITORY_TOKEN)
        private readonly inboxRepository: IInboxMessageRepository,
        @Inject(WORKFLOW_JOB_REPOSITORY_TOKEN)
        private readonly jobRepository: IWorkflowJobRepository,
        @Inject(MESSAGE_BROKER_SERVICE_TOKEN)
        private readonly messageBroker: IMessageBrokerService,
        private readonly observability: ObservabilityService,
        private readonly configService: ConfigService,
        private readonly distributedLockService: DistributedLockService,
        @InjectDataSource()
        private readonly dataSource: DataSource,
        @Inject(SANDBOX_LEASE_MANAGER_TOKEN)
        private readonly sandboxLeaseManager: ISandboxLeaseManager,
        @Optional()
        private readonly incidentManager?: IncidentManagerService,
    ) {}

    onApplicationBootstrap() {
        // One loop per instance: a second bootstrap call must not start a
        // second loop racing the first for the same batches.
        if (this.isPolling || this.isDestroyed) {
            return;
        }
        this.isPolling = true;
        this.lastCycleAt = Date.now();

        this.logger.log({
            message: 'Starting OutboxRelayService with adaptive polling',
            context: OutboxRelayService.name,
            metadata: {
                instanceId: this.instanceId,
                maxAttemptsOutbox: this.maxAttemptsOutbox,
                publishTimeoutMs: this.publishTimeoutMs,
            },
        });

        // Start the recursive polling loop
        this.poll().catch((err) => {
            this.logger.error({
                message: 'Fatal error in outbox poll loop',
                context: OutboxRelayService.name,
                error: err,
            });
        });
    }

    onModuleDestroy() {
        this.isDestroyed = true;
    }

    getLiveness(): OutboxRelayLiveness {
        return {
            state: this.isDestroyed
                ? 'stopped'
                : this.isPolling
                  ? 'running'
                  : 'not_started',
            lastCycleAt: this.lastCycleAt,
        };
    }

    private async poll(): Promise<void> {
        if (this.isDestroyed) {
            return;
        }

        try {
            const processedCount = await this.processOutbox();

            // Adaptive interval
            if (processedCount > 0) {
                this.currentInterval = this.MIN_INTERVAL;
            } else {
                this.currentInterval = Math.min(
                    this.currentInterval * 2,
                    this.MAX_INTERVAL,
                );
            }
        } catch (error) {
            this.logger.error({
                message: 'Error during outbox processing cycle',
                context: OutboxRelayService.name,
                error,
            });
            this.currentInterval = this.MAX_INTERVAL;
        } finally {
            this.lastCycleAt = Date.now();
            if (!this.isDestroyed) {
                setTimeout(() => this.poll(), this.currentInterval);
            }
        }
    }

    /**
     * Processa mensagens pendentes do outbox e publica no RabbitMQ.
     * Returns the number of successfully processed messages (for adaptive polling).
     */
    async processOutbox(): Promise<number> {
        // Avoid burning retries while broker is known to be disconnected.
        if (!this.messageBroker.isConnected()) {
            this.logger.warn({
                message: 'RabbitMQ disconnected, skipping outbox relay cycle',
                context: OutboxRelayService.name,
            });
            return 0;
        }

        // Claim a batch of messages atomically
        const messages = await this.outboxRepository.claimBatch(
            this.BATCH_SIZE,
            this.instanceId,
        );

        if (messages.length === 0) {
            return 0;
        }

        return await this.observability.runInSpan(
            'workflow.outbox.relay',
            async (span) => {
                this.logger.log({
                    message: 'Processing outbox batch',
                    context: OutboxRelayService.name,
                    metadata: { count: messages.length },
                });

                // Process each message individually to avoid batch blocking
                const results = await Promise.allSettled(
                    messages.map((m) => this.processMessage(m)),
                );

                const successCount = results.filter(
                    (r) => r.status === 'fulfilled',
                ).length;

                span.setAttributes({
                    'workflow.outbox.batch_size': messages.length,
                    'workflow.outbox.success_count': successCount,
                });

                // Return successCount for adaptive polling (not batch size)
                // If all messages fail, we should slow down, not speed up
                return successCount;
            },
            {
                'workflow.component': 'outbox',
                'workflow.operation': 'relay',
            },
        );
    }

    /**
     * Reaper to reclaim messages stuck in PROCESSING (Outbox)
     */
    @GatedCron(CronExpression.EVERY_5_MINUTES)
    async reclaimStaleOutbox(): Promise<void> {
        const lock = await this.acquireCronLock(
            'CRON:BETTERSTACK:OUTBOX_RECLAIM',
            4 * 60 * 1000,
        );
        if (!lock) {
            return;
        }

        const fiveMinutesAgo = new Date();
        fiveMinutesAgo.setMinutes(fiveMinutesAgo.getMinutes() - 5);

        try {
            const reclaimed =
                await this.outboxRepository.reclaimStaleMessages(
                    fiveMinutesAgo,
                );

            if (reclaimed > 0) {
                this.logger.log({
                    message: `Reclaimed ${reclaimed} stale outbox messages`,
                    context: OutboxRelayService.name,
                });
            }

            // Ping heartbeat to signal outbox relay is alive
            this.incidentManager
                ?.pingHeartbeat(OUTBOX_HEARTBEAT_ENV)
                .catch((err) => {
                    this.logger.error({
                        message: 'Failed to ping outbox heartbeat',
                        context: OutboxRelayService.name,
                        error: err instanceof Error ? err : undefined,
                    });
                });
        } finally {
            await this.releaseCronLock(
                lock,
                'Failed to release outbox reclaim lock',
            );
        }
    }

    /**
     * Reaper to reclaim messages stuck in PROCESSING (Inbox)
     * This handles cases where a consumer crashed mid-processing.
     *
     * Uses consumer-specific timeouts based on the type of work:
     * - Webhooks: 20 minutes (job timeout is 10min + margin)
     * - Check implementation: 20 minutes (job timeout is 10min + margin)
     * - Code reviews: 2.5 hours (2h job timeout + margin)
     * - AST build/incremental: 30/15 minutes (job timeout + margin)
     * - Workflow events: 20 minutes
     *
     * PERFORMANCE NOTE: Uses separate queries per consumer for better index utilization.
     * Requires partial indexes:
     *   CREATE INDEX CONCURRENTLY idx_inbox_webhook_stale
     *     ON kodus_workflow.inbox_messages (lockedAt)
     *     WHERE consumerId = 'workflow-job-consumer.webhook' AND status = 'PROCESSING';
     *   CREATE INDEX CONCURRENTLY idx_inbox_check_implementation_stale
     *     ON kodus_workflow.inbox_messages (lockedAt)
     *     WHERE consumerId = 'workflow-job-consumer.check_implementation' AND status = 'PROCESSING';
     *   CREATE INDEX CONCURRENTLY idx_inbox_codereview_stale
     *     ON kodus_workflow.inbox_messages (lockedAt)
     *     WHERE consumerId = 'workflow-job-consumer.code_review' AND status = 'PROCESSING';
     *   Add equivalent partial indexes for AST/event consumers if reclaim volume grows.
     */
    @GatedCron(CronExpression.EVERY_5_MINUTES)
    async reclaimStaleInbox(): Promise<void> {
        const lock = await this.acquireCronLock(
            'CRON:BETTERSTACK:INBOX_RECLAIM',
            4 * 60 * 1000,
        );
        if (!lock) {
            return;
        }

        return await this.observability.runInSpan(
            'workflow.inbox.reaper',
            async (span) => {
                try {
                    let totalReclaimed = 0;
                    const startTime = Date.now();

                    const reclaimResults = await Promise.allSettled(
                        Object.entries(INBOX_REAPER_CONSUMER_TIMEOUTS).map(
                            async ([consumerId, timeoutMs]) => {
                                const threshold = new Date(
                                    Date.now() - timeoutMs,
                                );
                                // Read before the reclaim clears lockedBy:
                                // which workers left these messages. Best
                                // effort, the reclaim runs either way.
                                const holders = await this.inboxRepository
                                    .staleHoldersByConsumer(
                                        consumerId,
                                        threshold,
                                    )
                                    .catch(() => []);
                                const reclaimed =
                                    await this.inboxRepository.reclaimStaleMessagesByConsumer(
                                        consumerId,
                                        threshold,
                                    );

                                return {
                                    consumerId,
                                    timeoutMs,
                                    threshold,
                                    reclaimed,
                                    holders,
                                };
                            },
                        ),
                    );

                    for (const result of reclaimResults) {
                        if (result.status === 'rejected') {
                            this.logger.error({
                                message:
                                    'Failed to reclaim stale inbox messages for a consumer',
                                context: OutboxRelayService.name,
                                error:
                                    result.reason instanceof Error
                                        ? result.reason
                                        : undefined,
                            });
                            continue;
                        }

                        const {
                            consumerId,
                            timeoutMs,
                            threshold,
                            reclaimed,
                            holders,
                        } = result.value;

                        if (reclaimed <= 0) {
                            continue;
                        }

                        totalReclaimed += reclaimed;
                        this.logger.warn({
                            message: `Reclaimed ${reclaimed} stale ${consumerId} messages`,
                            context: OutboxRelayService.name,
                            metadata: {
                                consumerId,
                                thresholdMinutes: timeoutMs / 60000,
                                reclaimedCount: reclaimed,
                                ageThreshold: threshold.toISOString(),
                                holders,
                            },
                        });

                        // A workflow-job-consumer.* lock belongs to a job that
                        // reapStaleProcessingJobs reaps (and alerts, with the
                        // loss count) once it has been PROCESSING for the reap
                        // timeout, so its reclaim raises no incident: alerting
                        // both reported one event twice. The other consumers
                        // have no such job: workflow-events-* resume
                        // WAITING_FOR_EVENT jobs, which that reaper never
                        // touches, and chat-with-kody-from-git has no job at
                        // all. For them this reclaim is the only signal, so it
                        // raises the incident.
                        if (reclaimed > 5) {
                            this.logger.error({
                                message: `HIGH RECLAIM RATE: ${reclaimed} ${consumerId} locks held by a worker that stopped mid-job${holders.length ? ` (${describeStaleHolders(holders)})` : ''}`,
                                context: OutboxRelayService.name,
                                metadata: {
                                    consumerId,
                                    reclaimed,
                                    cause: 'The owning worker stopped (froze or was killed) without releasing its claims; see StallWatchdog reports from about the lock age ago',
                                },
                            });
                            if (!consumerId.startsWith(JOB_CONSUMER_PREFIX)) {
                                this.alertUnreapedReclaim(
                                    consumerId,
                                    reclaimed,
                                    holders,
                                );
                            }
                        }
                    }

                    const duration = Date.now() - startTime;

                    span.setAttributes({
                        'workflow.inbox.reaper.reclaimed': totalReclaimed,
                        'workflow.inbox.reaper.duration_ms': duration,
                    });

                    if (totalReclaimed > 0) {
                        this.logger.log({
                            message: `Inbox reaper completed: ${totalReclaimed} messages reclaimed in ${duration}ms`,
                            context: OutboxRelayService.name,
                            metadata: {
                                totalReclaimed,
                                durationMs: duration,
                            },
                        });
                    }
                } finally {
                    await this.releaseCronLock(
                        lock,
                        'Failed to release inbox reclaim lock',
                    );
                }
            },
            {
                'workflow.component': 'reaper',
                'workflow.operation': 'reclaim_inbox',
            },
        );
    }

    /**
     * Reaper for workflow jobs orphaned in PROCESSING.
     *
     * A worker SIGKILLed mid-job (OOM / node eviction / /tmp overflow) never
     * runs the consumer's catch/finally, so its workflow_jobs row is left at
     * PROCESSING forever: the inbox reaper frees the message lock, but the
     * requeued RabbitMQ message is rejected as "already claimed" long before
     * the 150-min claim can be reclaimed, and its delayed retry never comes
     * back (the topic-typed delayed exchange routes it to no queue on
     * RabbitMQ 4.2 + Khepri) — so the job is never reprocessed and no other
     * path resets its status. This flips such rows to FAILED so they stop
     * reporting as running, are observable, and can be re-driven by a new
     * review.
     *
     * The UI "in progress" badge is reaped separately by the automation
     * execution watchdog (staleReviewWatchdog.cron); this closes the job
     * layer, which also covers workflow types that have no automation
     * execution row (check_implementation, AST graph builds).
     */
    @GatedCron(STALE_JOB_REAPER_CRON, { name: 'workflow-stale-job-reaper' })
    async reapStaleProcessingJobs(): Promise<void> {
        const lock = await this.acquireCronLock(
            'CRON:WORKFLOW:STALE_JOB_REAPER',
            4 * 60 * 1000,
        );
        if (!lock) {
            return;
        }

        try {
            const now = new Date();
            const olderThan = new Date(
                Date.now() - this.staleJobTimeoutMinutes * 60 * 1000,
            );

            // Reclaim by job-ownership LEASE (issue #1830): PROCESSING jobs
            // whose lease has EXPIRED (a worker that died can no longer renew)
            // or, for legacy rows that pre-date the lease, jobs older than the
            // age cutoff. A renewed lease means the worker is alive — leave it
            // alone. This detects a dead worker in ~90s instead of waiting out
            // the 180-min in-process timeout.
            const stale =
                (await this.jobRepository.findStaleProcessing?.({
                    now,
                    olderThan,
                })) ?? [];
            if (stale.length === 0) {
                return;
            }

            // Retry budget still available? `retryCount` is the number of
            // retries ALREADY consumed, so a job is requeueable while
            // `retryCount < maxRetries`. The previous `+ 1 < maxRetries` was
            // always false for `maxRetries: 1` (code_review /
            // check_implementation): a first-ever stale job (retryCount 0)
            // went straight to FAILED instead of being retried.
            // Only rows that actually carried a lease are reclaimed and retried
            // (#1830 review). A PROCESSING row with no lease predates the lease
            // (every workflow type other than code review), and on `main` those
            // were failed as PERMANENT. Requeueing them would republish a job
            // that may be what killed its worker (an OOM on a huge repo) up to
            // `maxRetries` times, taking several more workers down with it. They
            // keep the legacy fail-only path below instead.
            const requeueable = stale.filter(
                (job) =>
                    job.leaseExpiresAt != null &&
                    (job.retryCount ?? 0) < (job.maxRetries ?? 3),
            );
            // Set membership keeps the dead partition O(n) instead of the
            // O(n²) `requeueable.includes(job)` scan over the whole batch.
            const requeueableSet = new Set(requeueable);
            const dead = stale.filter((job) => !requeueableSet.has(job));
            const requeueUuids = requeueable.map((job) => job.uuid);
            // Two kinds of dead row, and they must not share a message: one had
            // a lease and spent its retry budget, the other never had a lease at
            // all (every workflow type except code review). Telling both that
            // "the lease expired" was the misleading diagnosis that made #1830
            // harder to read (#1902 review).
            const retryExhausted = dead.filter(
                (job) => job.leaseExpiresAt != null,
            );
            const neverLeased = dead.filter(
                (job) => job.leaseExpiresAt == null,
            );
            const leaseExpiredReason = `${REAPED_LAST_ERROR_PREFIX} Worker died while job was PROCESSING (job lease expired) — reclaimed by stale-job watchdog.`;
            const unleasedReason = `${REAPED_LAST_ERROR_PREFIX} Job left PROCESSING without a lease (this workflow type does not take one) — reclaimed by stale-job watchdog, never retried.`;

            // Fire both writes concurrently and settle BOTH before counting:
            // sequenced awaits meant a rejection on the first write skipped the
            // second entirely, leaving half the stale batch unreclaimed.
            //
            // The requeue and its resume message are ONE unit of work (#1902
            // review). `requeueStaleJobs` only flips PROCESSING to PENDING, and
            // the reaper only ever looks at PROCESSING rows, so a requeued row
            // whose outbox insert never landed stayed PENDING with no message
            // and nothing to re-drive it. Both writes now share a transaction:
            // if a message write rejects, the requeue rolls back, the row is
            // still PROCESSING with its expired lease, and the next cycle picks
            // it up again. The retry counter rolls back too, so a transient
            // outbox failure does not spend the job's retry budget.
            const requeueTask = (async (): Promise<string[]> => {
                if (
                    requeueUuids.length === 0 ||
                    !this.jobRepository.requeueStaleJobs
                ) {
                    return [];
                }
                // Keep the call on the repository: reading the method into a
                // local drops its receiver, and the implementation reads
                // `this.repository` (#1902 review).
                const repository = this.jobRepository;
                const typeByUuid = new Map(
                    requeueable.map((job) => [job.uuid, job.workflowType]),
                );

                return this.dataSource.transaction(
                    async (transactionManager) => {
                        const requeuedUuids =
                            await repository.requeueStaleJobs!(
                                {
                                    uuids: requeueUuids,
                                    lastError: leaseExpiredReason,
                                    requeuedBy: this.constructor.name,
                                    // Tenant traceability: the uuid list alone
                                    // cannot be correlated to an organization
                                    // in the log system.
                                    organizationIds: [
                                        ...new Set(
                                            requeueable.map(
                                                (job) => job.organizationId,
                                            ),
                                        ),
                                    ],
                                },
                                transactionManager,
                            );

                        // Only the rows the guarded UPDATE actually flipped get
                        // a message: a job that finished between the SELECT and
                        // the write must not be re-driven (#1902).
                        const resumeMessages = requeuedUuids.map((uuid) => {
                            const workflowType = typeByUuid.get(uuid);
                            if (workflowType === undefined) {
                                // Committing here would leave the row PENDING
                                // with no resume message, the exact state this
                                // transaction exists to prevent. Throwing rolls
                                // the requeue back, so the row stays PROCESSING
                                // and the next cycle reports it again instead of
                                // stranding it silently (#1902 review).
                                throw new Error(
                                    `Reclaimed workflow job ${uuid} has no workflow type; refusing to requeue it without a resume message`,
                                );
                            }
                            return this.reclaimedJobMessage(
                                uuid,
                                workflowType,
                                now,
                            );
                        });

                        // One insert for the whole batch, on the requeue
                        // transaction: per-job writes held this transaction
                        // open for two round trips per backlog item (#1902
                        // review). A cycle that flipped nothing writes nothing.
                        if (resumeMessages.length > 0) {
                            await this.outboxRepository.createMany(
                                resumeMessages,
                                transactionManager,
                            );
                        }

                        return requeuedUuids;
                    },
                );
            })();
            const failTask = (async (): Promise<number> => {
                // Keep the call on the repository: reading the method into a
                // local drops its receiver, and the implementation reads
                // `this.repository` (#1902 review).
                const repository = this.jobRepository;
                if (!repository.failStaleJobs) {
                    return 0;
                }
                const groups = [
                    {
                        jobs: retryExhausted,
                        lastError: `${leaseExpiredReason} Retry budget exhausted (${retryExhausted.length} job(s)).`,
                    },
                    { jobs: neverLeased, lastError: unleasedReason },
                ].filter((group) => group.jobs.length > 0);

                // Settle both writes: with Promise.all a rejected one hid the
                // other group's outcome, so a batch that half landed was
                // reported as wholly failed, and the group that succeeded was
                // never counted in the reap report (#1902 review).
                const results = await Promise.allSettled(
                    groups.map((group) =>
                        repository.failStaleJobs({
                            uuids: group.jobs.map((job) => job.uuid),
                            lastError: group.lastError,
                            errorClassification: ErrorClassification.PERMANENT,
                        }),
                    ),
                );

                let failed = 0;
                results.forEach((result, index) => {
                    if (result.status === 'fulfilled') {
                        failed += result.value ?? 0;
                        return;
                    }
                    this.logger.error({
                        message:
                            'Failed to permanently fail stale workflow jobs',
                        context: OutboxRelayService.name,
                        error:
                            result.reason instanceof Error
                                ? result.reason
                                : new Error(String(result.reason)),
                        metadata: {
                            uuids: groups[index].jobs.map((job) => job.uuid),
                            organizationIds: [
                                ...new Set(
                                    groups[index].jobs.map(
                                        (job) => job.organizationId,
                                    ),
                                ),
                            ],
                        },
                    });
                });
                return failed;
            })();

            const [requeueResult, failResult] = await Promise.allSettled([
                requeueTask,
                failTask,
            ]);

            if (requeueResult.status === 'rejected') {
                this.logger.error({
                    message:
                        'Failed to requeue stale PROCESSING workflow jobs and queue their resume messages',
                    context: OutboxRelayService.name,
                    error:
                        requeueResult.reason instanceof Error
                            ? requeueResult.reason
                            : new Error(String(requeueResult.reason)),
                    metadata: {
                        uuids: requeueUuids,
                        organizationIds: [
                            ...new Set(
                                requeueable.map((job) => job.organizationId),
                            ),
                        ],
                        // The requeue and its resume messages are one
                        // transaction, so a failure here means nothing landed:
                        // the rows are still PROCESSING with an expired lease
                        // and the next cycle retries them.
                        rolledBack: true,
                    },
                });
            }
            if (failResult.status === 'rejected') {
                this.logger.error({
                    message: 'Failed to permanently fail stale workflow jobs',
                    context: OutboxRelayService.name,
                    error:
                        failResult.reason instanceof Error
                            ? failResult.reason
                            : new Error(String(failResult.reason)),
                    metadata: {
                        uuids: dead.map((job) => job.uuid),
                        // Tenant-scoped rows: without the organization ids a
                        // batch failure cannot be correlated to a customer in
                        // the log system (#1902 review).
                        organizationIds: [
                            ...new Set(dead.map((job) => job.organizationId)),
                        ],
                    },
                });
            }

            const requeued =
                requeueResult.status === 'fulfilled'
                    ? requeueResult.value.length
                    : 0;
            const permanentlyFailed =
                failResult.status === 'fulfilled' ? (failResult.value ?? 0) : 0;

            const reapedCount = requeued + permanentlyFailed;
            if (reapedCount === 0) {
                return;
            }

            this.logger.warn({
                message: `Reclaimed ${requeued} stale PROCESSING workflow job(s) for retry; permanently failed ${permanentlyFailed}`,
                context: OutboxRelayService.name,
                metadata: {
                    requeued,
                    permanentlyFailed,
                    staleTimeoutMinutes: this.staleJobTimeoutMinutes,
                    now: now.toISOString(),
                    stale: stale.map((job) => {
                        const { repository, prNumber, platform } = jobFields({
                            payload: job.payload,
                        });
                        return {
                            jobId: job.uuid,
                            workflowType: job.workflowType,
                            organizationId: job.organizationId,
                            startedAt: job.startedAt,
                            leaseExpiresAt: job.leaseExpiresAt,
                            retryCount: job.retryCount,
                            maxRetries: job.maxRetries,
                            repository,
                            prNumber,
                            platform,
                        };
                    }),
                },
            });

            // Requeued rows were not lost: only permanently failed rows can
            // raise the job-loss alert, so a retry-only pass never pages.
            if (dead.length > 0) {
                await this.alertOnJobLoss(dead);
            }
        } catch (error) {
            this.logger.error({
                message: 'Failed to reap stale PROCESSING workflow jobs',
                context: OutboxRelayService.name,
                error: error instanceof Error ? error : undefined,
            });
        } finally {
            await this.releaseCronLock(
                lock,
                'Failed to release stale-job reaper lock',
            );
        }
    }

    /**
     * Data Hygiene: deletes processed messages older than 7 days and, past
     * UNFINISHED_MESSAGE_RETENTION_DAYS, the ones that never got there.
     * Runs daily at midnight.
     */
    @GatedCron(CronExpression.EVERY_DAY_AT_MIDNIGHT)
    async cleanupOldMessages(): Promise<void> {
        if (this.isCleaning) return;
        this.isCleaning = true;

        try {
            const sevenDaysAgo = new Date();
            sevenDaysAgo.setDate(sevenDaysAgo.getDate() - 7);
            // A message left READY, PROCESSING or FAILED this long is never
            // claimed or sent again, and it holds its workflow job: the FK
            // keeps WorkflowJobRetentionService from deleting the job.
            const unfinishedBefore = new Date();
            unfinishedBefore.setDate(
                unfinishedBefore.getDate() - UNFINISHED_MESSAGE_RETENTION_DAYS,
            );

            this.logger.log({
                message: 'Starting cleanup of old outbox/inbox messages',
                context: OutboxRelayService.name,
                metadata: { threshold: sevenDaysAgo, unfinishedBefore },
            });

            const deletedOutboxCount =
                await this.outboxRepository.deleteProcessedOlderThan(
                    sevenDaysAgo,
                );

            const deletedInboxCount =
                await this.inboxRepository.deleteProcessedOlderThan(
                    sevenDaysAgo,
                );

            const deletedUnsentOutboxCount =
                await this.outboxRepository.deleteUnsentOlderThan(
                    unfinishedBefore,
                );

            const deletedUnprocessedInboxCount =
                await this.inboxRepository.deleteUnprocessedOlderThan(
                    unfinishedBefore,
                );

            this.logger.log({
                message: 'Completed cleanup of old messages',
                context: OutboxRelayService.name,
                metadata: {
                    deletedOutboxCount,
                    deletedInboxCount,
                    deletedUnsentOutboxCount,
                    deletedUnprocessedInboxCount,
                },
            });
        } catch (error) {
            this.logger.error({
                message: 'Failed to cleanup old messages',
                context: OutboxRelayService.name,
                error,
            });
        } finally {
            this.isCleaning = false;
        }
    }

    private reclaimedJobMessage(
        uuid: string,
        workflowType: string,
        at: Date,
    ): OutboxMessage {
        return {
            jobId: uuid,
            exchange: 'workflow.exchange',
            routingKey: `workflow.jobs.resumed.${workflowType}`,
            payload: {
                event_name: 'workflow.jobs.resumed',
                event_version: 1,
                occurred_on: at,
                // The relay reads the envelope's `payload` for the job id and
                // the workflow type it puts in the AMQP headers, and the
                // consumer reads `jobId` to re-drive the turn. `messageId` is
                // set at insert time to the row uuid, which is what the
                // envelope carries once written.
                payload: { jobId: uuid, workflowType },
            },
            nextAttemptAt: at,
        };
    }

    private async processMessage(message: OutboxMessageModel): Promise<void> {
        // Sandbox invalidation is consumed in-process — never published to RabbitMQ.
        // This branch must come BEFORE the observability span to avoid span overhead on
        // a non-broker path, and before the broker connectivity check below.
        if (message.routingKey === SANDBOX_INVALIDATE_ROUTING_KEY) {
            const payload =
                message.payload as unknown as SandboxInvalidatePayload;
            try {
                await this.sandboxLeaseManager.invalidate(payload.prKey);
                await this.outboxRepository.markAsSent(message.uuid);
                this.logger.log({
                    message: '[SANDBOX-RELAY] Sandbox invalidated via outbox',
                    context: OutboxRelayService.name,
                    metadata: {
                        prKey: payload.prKey,
                        reason: payload.reason,
                    },
                });
            } catch (error) {
                // Use the standard backoff path — same as publish failures.
                const delayMs = calculateBackoffInterval(
                    message.attempts,
                    OUTBOX_BACKOFF,
                );
                const nextAttemptAt = new Date(Date.now() + delayMs);
                await this.outboxRepository.markAsFailed(
                    message.uuid,
                    error instanceof Error ? error.message : String(error),
                    nextAttemptAt,
                );
                this.logger.error({
                    message:
                        '[SANDBOX-RELAY] Failed to invalidate sandbox via outbox — retrying',
                    context: OutboxRelayService.name,
                    error: error instanceof Error ? error : undefined,
                    metadata: {
                        messageUuid: message.uuid,
                        prKey: payload.prKey,
                        attempts: message.attempts,
                    },
                });
                throw error;
            }
            return;
        }

        return await this.observability.runInSpan(
            'workflow.outbox.publish',
            async (span) => {
                span.setAttributes({
                    'workflow.outbox.message.id': message.uuid,
                    'workflow.outbox.exchange': message.exchange,
                    'workflow.outbox.routing_key': message.routingKey,
                    'workflow.outbox.attempts': message.attempts,
                    'workflow.outbox.max_attempts': this.maxAttemptsOutbox,
                });

                // Extract jobId before try-catch so it's accessible in catch block
                const rawPayload = message?.payload as unknown as
                    | MessagePayload<MessagePayloadContent>
                    | MessagePayloadContent
                    | undefined;

                const payloadContent =
                    (rawPayload as MessagePayload<MessagePayloadContent>)
                        ?.payload ??
                    (rawPayload as MessagePayloadContent) ??
                    {};

                const correlationId = payloadContent?.correlationId;
                const workflowType = payloadContent?.workflowType;
                const jobId = payloadContent?.jobId;

                try {
                    // Note: message.job is not populated by RETURNING * (only job_id column)
                    // Always use payload.jobId which is set during enqueue

                    span.setAttributes({
                        'workflow.outbox.job.id': jobId,
                    });

                    await this.messageBroker.publishMessage(
                        {
                            exchange: message.exchange,
                            routingKey: message.routingKey,
                        },
                        message.payload as unknown as MessagePayload,
                        {
                            messageId: message.uuid,
                            correlationId,
                            persistent: true,
                            timeout: this.publishTimeoutMs,
                            headers: {
                                'x-correlation-id': correlationId,
                                'x-workflow-type': workflowType,
                                'x-job-id': jobId,
                                'x-outbox-id': message.uuid,
                                'x-attempts': message.attempts,
                            },
                        },
                    );

                    await this.outboxRepository.markAsSent(message.uuid);

                    this.logger.debug({
                        message: 'Outbox message published',
                        context: OutboxRelayService.name,
                        metadata: {
                            messageId: message.uuid,
                            jobId,
                            exchange: message.exchange,
                            routingKey: message.routingKey,
                        },
                    });
                } catch (error) {
                    if (message.attempts >= this.maxAttemptsOutbox) {
                        // Permanently failed - mark as FAILED and alert
                        await this.outboxRepository.markAsPermanentlyFailed(
                            message.uuid,
                            error.message,
                        );

                        // CRITICAL: Also mark the workflow job as FAILED to prevent orphaned PENDING jobs
                        if (jobId) {
                            try {
                                await this.jobRepository.update(jobId, {
                                    status: JobStatus.FAILED,
                                    errorClassification:
                                        ErrorClassification.PERMANENT,
                                    lastError: `Outbox message failed after ${this.maxAttemptsOutbox} attempts: ${error.message}`,
                                });

                                this.logger.log({
                                    message:
                                        'Job marked as FAILED due to outbox publish failure',
                                    context: OutboxRelayService.name,
                                    metadata: {
                                        jobId,
                                        messageId: message.uuid,
                                        attempts: message.attempts,
                                    },
                                });
                            } catch (updateError) {
                                this.logger.error({
                                    message:
                                        'Failed to update job status to FAILED after outbox failure',
                                    context: OutboxRelayService.name,
                                    error: updateError,
                                    metadata: {
                                        jobId,
                                        messageId: message.uuid,
                                        originalError: error.message,
                                    },
                                });
                            }
                        }

                        this.logger.error({
                            message:
                                'Outbox message permanently failed after max attempts',
                            context: OutboxRelayService.name,
                            error,
                            metadata: {
                                messageId: message.uuid,
                                jobId,
                                attempts: message.attempts,
                                maxAttempts: this.maxAttemptsOutbox,
                            },
                        });

                        this.incidentManager
                            ?.failHeartbeat(
                                'API_BETTERSTACK_HEARTBEAT_OUTBOX_URL',
                                `Outbox message permanently failed: ${message.uuid} (job: ${jobId || 'N/A'}) after ${this.maxAttemptsOutbox} attempts. Exchange: ${message.exchange}, Routing: ${message.routingKey}. Error: ${error.message}. ${this.formatContext(
                                    {
                                        monitor: 'outbox_permanent_failure',
                                        instanceId: this.instanceId,
                                        messageId: message.uuid,
                                        jobId,
                                    },
                                )}`,
                            )
                            .catch((err) => {
                                this.logger.error({
                                    message:
                                        'Failed to report outbox heartbeat failure',
                                    context: OutboxRelayService.name,
                                    error:
                                        err instanceof Error ? err : undefined,
                                    metadata: {
                                        messageId: message.uuid,
                                        jobId,
                                    },
                                });
                            });
                    } else {
                        // Schedule for retry using centralized backoff
                        const delayMs = calculateBackoffInterval(
                            message.attempts,
                            OUTBOX_BACKOFF,
                        );
                        const nextAttemptAt = new Date(Date.now() + delayMs);

                        await this.outboxRepository.markAsFailed(
                            message.uuid,
                            error.message,
                            nextAttemptAt,
                        );

                        this.logger.warn({
                            message:
                                'Failed to publish outbox message, scheduled for retry',
                            context: OutboxRelayService.name,
                            error,
                            metadata: {
                                messageId: message.uuid,
                                attempts: message.attempts,
                                delayMs,
                                nextAttemptAt,
                            },
                        });
                    }

                    throw error;
                }
            },
        );
    }

    private async acquireCronLock(
        key: string,
        ttl: number,
    ): Promise<DistributedLock | null> {
        try {
            return await this.distributedLockService.acquire(key, { ttl });
        } catch (error) {
            this.logger.error({
                message: `Failed to acquire cron lock: ${key}`,
                context: OutboxRelayService.name,
                error: error instanceof Error ? error : undefined,
            });
            return null;
        }
    }

    private async releaseCronLock(
        lock: DistributedLock | null,
        errorMessage: string,
    ): Promise<void> {
        if (!lock) {
            return;
        }

        try {
            await lock.release();
        } catch (error) {
            this.logger.error({
                message: errorMessage,
                context: OutboxRelayService.name,
                error: error instanceof Error ? error : undefined,
            });
        }
    }

    /**
     * Picks the alert's own heartbeat variable when it is configured, and the
     * shared outbox one otherwise, so an install that never sets the new
     * variable keeps the exact heartbeat URL it always used.
     */
    private heartbeatEnvKey(own: string): string {
        return this.configService.get<string>(own) ? own : OUTBOX_HEARTBEAT_ENV;
    }

    /**
     * Alerts on job loss. Counts every job reaped in the last
     * LOSS_ALERT_WINDOW_MINUTES (this pass included) and fires only when the
     * count crosses LOSS_ALERT_THRESHOLD in this pass, so a burst alerts once
     * and losses spread over many small passes (which a per-pass threshold
     * never saw) alert too. The window slides: an episode that keeps the count
     * hovering at the threshold as old reaps age out can cross it again and
     * alert again. A job without a lease was lost about
     * `staleJobTimeoutMinutes` ago; one with a lease was lost on its last
     * retry, when its worker stopped renewing a lease that has since expired.
     * Either way the stall that caused it was reported by the worker's
     * StallWatchdog at the time.
     *
     * The heartbeat is not awaited: the reaper holds its lock for this pass,
     * and a slow BetterStack endpoint must not hold it.
     */
    private async alertOnJobLoss(
        reaped: Array<{
            workflowType: string;
            organizationId: string | null;
            startedAt?: Date | null;
            payload?: Record<string, unknown> | null;
            leaseExpiresAt?: Date | null;
        }>,
    ): Promise<void> {
        const reapedCount = reaped.length;
        let lostInWindow = reapedCount;
        // Without the window count, the number is this pass alone and is
        // reported as such, not as the window total.
        let windowCounted = false;
        try {
            const counted = await this.jobRepository.countReapedSince?.(
                LOSS_ALERT_WINDOW_MINUTES,
                REAPED_LAST_ERROR_PREFIX,
            );
            if (typeof counted === 'number') {
                lostInWindow = counted;
                windowCounted = true;
            }
        } catch (error) {
            this.logger.warn({
                message:
                    'Could not count reaped jobs in the alert window; alerting on this pass alone',
                context: OutboxRelayService.name,
                error: error instanceof Error ? error : undefined,
            });
        }
        // The count includes this pass (already committed).
        lostInWindow = Math.max(lostInWindow, reapedCount);
        const before = lostInWindow - reapedCount;
        if (!(
            before < LOSS_ALERT_THRESHOLD &&
            lostInWindow >= LOSS_ALERT_THRESHOLD
        )) {
            return;
        }

        const byType = countBy(reaped.map((job) => job.workflowType));
        const orgs = new Set(
            reaped.map((job) => job.organizationId).filter(Boolean),
        ).size;
        const typeSummary = Object.entries(byType)
            .map(([type, n]) => `${type}: ${n}`)
            .join(', ');
        const lost = windowCounted
            ? `${lostInWindow} workflow jobs lost in the last ${LOSS_ALERT_WINDOW_MINUTES} min`
            : `${reapedCount} workflow jobs lost in this reaper pass (the ${LOSS_ALERT_WINDOW_MINUTES}-min window count is unavailable, so earlier passes are not included)`;
        // A leased row reaches this alert only after its retries ran out, and
        // its worker stopped within one lease TTL of the lease expiring, not
        // `staleJobTimeoutMinutes` ago, so the two kinds are told apart.
        const leased = reaped.filter(
            (job) => job.leaseExpiresAt != null,
        ).length;
        const unleased = reapedCount - leased;
        const how = [
            leased > 0
                ? `${leased} had used every retry: the worker running the last attempt stopped mid-job (froze or was killed) and its lease expired, so they were marked FAILED.`
                : '',
            unleased > 0
                ? `${unleased} held no lease: the worker running them stopped mid-job (froze or was killed) about ${this.staleJobTimeoutMinutes} min ago; they were marked FAILED and are not retried.`
                : '',
        ]
            .filter(Boolean)
            .join(' ');
        const message = `${lost} (this pass: ${typeSummary}; ${orgs} orgs). ${how}${describeLostJobs(
            reaped.map((job) => ({
                startedAt: job.startedAt,
                ...jobFields({ payload: job.payload }),
            })),
        )} The stuck code is in that worker's StallWatchdog report / worker_stall alert from then; this alert's host only ran the reaper.`;

        this.logger.error({
            message: `JOB LOSS: ${message}`,
            context: OutboxRelayService.name,
            metadata: {
                lostInWindow,
                windowCounted,
                reapedCount,
                byType,
                orgs,
            },
        });

        void this.incidentManager
            ?.failHeartbeat(
                this.heartbeatEnvKey(STALE_JOB_HEARTBEAT_ENV),
                `${message} ${this.formatContext({
                    monitor: 'workflow_job_loss',
                    ...(windowCounted ? { lostInWindow } : {}),
                    reapedCount,
                })}`,
            )
            .catch((err) => {
                this.logger.error({
                    message: 'Failed to report job-loss heartbeat failure',
                    context: OutboxRelayService.name,
                    error: err instanceof Error ? err : undefined,
                    metadata: { lostInWindow, reapedCount },
                });
            });
    }

    /**
     * The incident for a reclaim whose loss no job reaper reports. Not
     * awaited: the reaper pass and its lock never wait on BetterStack.
     */
    private alertUnreapedReclaim(
        consumerId: string,
        reclaimed: number,
        holders: Parameters<typeof describeStaleHolders>[0],
    ) {
        if (!this.incidentManager) return;
        const now = Date.now();
        const last = this.reclaimAlertedAt.get(consumerId);
        if (
            last !== undefined &&
            now - last < LOSS_ALERT_WINDOW_MINUTES * 60_000
        ) {
            return;
        }
        this.reclaimAlertedAt.set(consumerId, now);
        void this.incidentManager
            .failHeartbeat(
                this.heartbeatEnvKey(INBOX_RECLAIM_HEARTBEAT_ENV),
                `High inbox reclaim rate for ${consumerId}: ${reclaimed} messages held by a worker that stopped mid-job${holders.length ? ` (${describeStaleHolders(holders)})` : ''}. No job reaper reports this loss. ${this.formatContext(
                    {
                        monitor: 'inbox_reclaim_rate',
                        consumerId,
                        reclaimed,
                    },
                )}`,
            )
            .catch((err) => {
                // Not delivered: the next qualifying pass tries again.
                if (this.reclaimAlertedAt.get(consumerId) === now) {
                    this.reclaimAlertedAt.delete(consumerId);
                }
                this.logger.error({
                    message: 'Failed to report inbox reclaim heartbeat failure',
                    context: OutboxRelayService.name,
                    error: err instanceof Error ? err : undefined,
                    metadata: { consumerId, reclaimed },
                });
            });
    }

    private formatContext(extra: Record<string, Date | number | string>) {
        return formatHeartbeatContext(
            this.configService.get<string>('API_NODE_ENV'),
            this.configService.get<string>('COMPONENT_TYPE', 'worker'),
            extra,
        );
    }
}
