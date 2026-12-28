import { GatedCron } from '@libs/core/infrastructure/services/cron-run-gate';
import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { createLogger } from '@libs/core/log/logger';
import { WorkflowJobModel } from '@libs/core/workflow/infrastructure/repositories/schemas/workflow-job.model';
import { WorkflowType } from '@libs/core/workflow/domain/enums/workflow-type.enum';
import { IncidentManagerService } from '../incident/incident-manager.service';
import {
    DistributedLock,
    DistributedLockService,
} from '@libs/core/workflow/infrastructure/distributed-lock.service';
import { buildHeartbeatContext } from '../incident/heartbeat-context.util';

@Injectable()
export class WebhookFailureMonitorService {
    private readonly logger = createLogger(WebhookFailureMonitorService.name);

    private readonly thresholdPercent: number;
    private readonly windowMinutes: number;

    constructor(
        @InjectRepository(WorkflowJobModel)
        private readonly jobRepository: Repository<WorkflowJobModel>,
        private readonly incidentManager: IncidentManagerService,
        private readonly configService: ConfigService,
        private readonly distributedLockService: DistributedLockService,
    ) {
        this.thresholdPercent = this.configService.get<number>(
            'WEBHOOK_FAILURE_THRESHOLD_PERCENT',
            10,
        );
        this.windowMinutes = this.configService.get<number>(
            'WEBHOOK_FAILURE_WINDOW_MINUTES',
            30,
        );
    }

    @GatedCron('*/5 * * * *') // every 5 minutes
    async checkWebhookFailureRate(): Promise<void> {
        const lock = await this.acquireCronLock();
        if (!lock) {
            return;
        }

        try {
            const now = new Date();
            const since = new Date(
                now.getTime() - this.windowMinutes * 60 * 1000,
            );

            const result = await this.readWindowCounts(since);

            const failed = parseInt(result?.failed ?? '0', 10);
            const total = parseInt(result?.total ?? '0', 10);

            if (total === 0) {
                await this.incidentManager.pingHeartbeat(
                    'API_BETTERSTACK_HEARTBEAT_WEBHOOK_URL',
                );
                return;
            }

            const failureRate = (failed / total) * 100;

            if (failureRate >= this.thresholdPercent) {
                const breakdown = await this.getFailureBreakdown(since);
                const context = this.buildContext({
                    monitor: 'webhook_failure_rate',
                    windowStart: since,
                    windowEnd: now,
                    topErrors: breakdown.topErrors.join(' | '),
                    topPlatforms: breakdown.topPlatforms.join(' | '),
                    topEvents: breakdown.topEvents.join(' | '),
                    sampleJobIds: breakdown.sampleJobIds.join(','),
                    sampledFailures: breakdown.sampledFailures,
                });
                await this.incidentManager.failHeartbeat(
                    'API_BETTERSTACK_HEARTBEAT_WEBHOOK_URL',
                    `Webhook failure rate is ${failureRate.toFixed(1)}% (threshold: ${this.thresholdPercent}%) over the last ${this.windowMinutes} minutes. Failed: ${failed}, Total: ${total}.`,
                    context,
                );
            } else {
                await this.incidentManager.pingHeartbeat(
                    'API_BETTERSTACK_HEARTBEAT_WEBHOOK_URL',
                );
            }
        } catch (error) {
            this.logger.error({
                message: 'Failed to check webhook failure rate',
                context: WebhookFailureMonitorService.name,
                error: error instanceof Error ? error : undefined,
                metadata: {
                    windowMinutes: this.windowMinutes,
                    thresholdPercent: this.thresholdPercent,
                },
            });

            // A monitor that cannot run must not look healthy: without this
            // the heartbeat only went quiet (issue #2582). The report leaves
            // the machine, so it names the error and its code, never the
            // driver's free-form message; that stays in the log above.
            // A statement timeout is the database under load: say that, so
            // the incident does not read as webhooks failing (2026-12-10).
            const report = isStatementTimeout(error)
                ? `Webhook failure rate not measured: the database cancelled the query at its statement timeout on ${WINDOW_QUERY_ATTEMPTS} attempts (${describeError(error)}). This is database load, not a webhook failure.`
                : `Webhook failure monitor could not run: ${describeError(error)}`;
            await this.incidentManager
                .failHeartbeat('API_BETTERSTACK_HEARTBEAT_WEBHOOK_URL', report)
                .catch((heartbeatError) =>
                    // BetterStack unreachable too: say so, or the monitor
                    // goes quiet again (issue #2582).
                    this.logger.warn({
                        message:
                            'Could not report the failed webhook monitor run to BetterStack',
                        context: WebhookFailureMonitorService.name,
                        error: heartbeatError as Error,
                    }),
                );
        } finally {
            await this.releaseCronLock(lock);
        }
    }

    /**
     * Counts the window's finished and failed webhook jobs. A statement
     * timeout means the database is overloaded, not that webhooks fail, so a
     * timed-out read is tried again before the run is reported as failed. Three
     * attempts at the 30 s timeout plus the waits stay inside the 4 min lock.
     */
    private async readWindowCounts(
        since: Date,
    ): Promise<{ failed?: string; total?: string } | undefined> {
        for (let attempt = 1; ; attempt++) {
            try {
                return await this.jobRepository
                    .createQueryBuilder('job')
                    .select(
                        "COUNT(*) FILTER (WHERE job.status = 'FAILED')",
                        'failed',
                    )
                    .addSelect(
                        "COUNT(*) FILTER (WHERE job.status IN ('COMPLETED', 'FAILED'))",
                        'total',
                    )
                    .where('job.workflowType = :type', {
                        type: WorkflowType.WEBHOOK_PROCESSING,
                    })
                    .andWhere('job.updatedAt >= :since', { since })
                    .getRawOne();
            } catch (error) {
                if (
                    !isStatementTimeout(error) ||
                    attempt >= WINDOW_QUERY_ATTEMPTS
                ) {
                    throw error;
                }
                await this.sleep(WINDOW_QUERY_RETRY_DELAY_MS);
            }
        }
    }

    private sleep = (ms: number): Promise<void> =>
        new Promise((resolve) => setTimeout(resolve, ms));

    private async getFailureBreakdown(since: Date): Promise<{
        topErrors: string[];
        topPlatforms: string[];
        topEvents: string[];
        sampleJobIds: string[];
        sampledFailures: number;
    }> {
        const failedJobs = await this.jobRepository
            .createQueryBuilder('job')
            .select('job.uuid', 'uuid')
            .addSelect('job.lastError', 'lastError')
            .addSelect(`job.metadata ->> 'platformType'`, 'platformType')
            .addSelect(`job.metadata ->> 'event'`, 'event')
            .where('job.workflowType = :type', {
                type: WorkflowType.WEBHOOK_PROCESSING,
            })
            .andWhere(`job.status = 'FAILED'`)
            .andWhere('job.updatedAt >= :since', { since })
            .orderBy('job.updatedAt', 'DESC')
            .limit(50)
            .getRawMany<{
                uuid: string;
                lastError?: string | null;
                platformType?: string | null;
                event?: string | null;
            }>();

        const summarize = (
            values: Array<string | null | undefined>,
            fallback: string,
        ): string[] => {
            const counts = new Map<string, number>();
            for (const value of values) {
                const normalized = value?.trim() || fallback;
                counts.set(normalized, (counts.get(normalized) ?? 0) + 1);
            }

            return Array.from(counts.entries())
                .sort((a, b) => b[1] - a[1])
                .slice(0, 3)
                .map(([value, count]) => `${value} (${count})`);
        };

        return {
            topErrors: summarize(
                failedJobs.map((job) => job.lastError),
                'unknown_error',
            ),
            topPlatforms: summarize(
                failedJobs.map((job) => job.platformType),
                'unknown_platform',
            ),
            topEvents: summarize(
                failedJobs.map((job) => job.event),
                'unknown_event',
            ),
            sampleJobIds: failedJobs
                .map((job) => job.uuid)
                .filter((uuid): uuid is string => !!uuid)
                .slice(0, 5),
            sampledFailures: failedJobs.length,
        };
    }

    private async acquireCronLock(): Promise<DistributedLock | null> {
        try {
            return await this.distributedLockService.acquire(
                'CRON:BETTERSTACK:WEBHOOK_FAILURE_MONITOR',
                { ttl: 4 * 60 * 1000 },
            );
        } catch (error) {
            this.logger.error({
                message: 'Failed to acquire webhook failure monitor lock',
                context: WebhookFailureMonitorService.name,
                error: error instanceof Error ? error : undefined,
            });
            return null;
        }
    }

    private async releaseCronLock(lock: DistributedLock | null): Promise<void> {
        if (!lock) {
            return;
        }

        try {
            await lock.release();
        } catch (error) {
            this.logger.error({
                message: 'Failed to release webhook failure monitor lock',
                context: WebhookFailureMonitorService.name,
                error: error instanceof Error ? error : undefined,
            });
        }
    }

    private buildContext(extra: Record<string, Date | number | string>) {
        return buildHeartbeatContext(
            this.configService.get<string>('API_NODE_ENV'),
            this.configService.get<string>('COMPONENT_TYPE', 'worker'),
            extra,
        );
    }
}

const WINDOW_QUERY_ATTEMPTS = 3;
const WINDOW_QUERY_RETRY_DELAY_MS = 10_000;

/** Postgres 57014 (query_canceled): the statement hit its timeout. */
function isStatementTimeout(error: unknown): boolean {
    const code =
        (error as { driverError?: { code?: unknown } })?.driverError?.code ??
        (error as { code?: unknown })?.code;
    return code === '57014';
}

function describeError(error: unknown): string {
    if (!(error instanceof Error)) {
        return 'unknown error';
    }
    const code =
        (error as { code?: unknown; driverError?: { code?: unknown } })
            .driverError?.code ?? (error as { code?: unknown }).code;
    return typeof code === 'string' || typeof code === 'number'
        ? `${error.name} (${code})`
        : error.name;
}
