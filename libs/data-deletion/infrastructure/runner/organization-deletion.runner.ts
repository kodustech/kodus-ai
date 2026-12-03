import { Inject, Injectable, Optional } from '@nestjs/common';
import * as os from 'node:os';
import { randomUUID } from 'node:crypto';

import { createLogger } from '@libs/core/log/logger';
import { OrganizationDeletionStatus } from '@libs/data-deletion/domain/enums/organization-deletion-status.enum';
import {
    OrganizationDeletionRepository,
    OrganizationDeletionRow,
} from '@libs/data-deletion/infrastructure/repositories/organization-deletion.repository';

import {
    DELETION_STEPS_TOKEN,
    DeletionStep,
    DeletionStepState,
} from './deletion-step';

export const DELETION_RUNNER_OPTIONS = Symbol.for(
    'OrganizationDeletionRunnerOptions',
);

export interface DeletionRunnerOptions {
    owner?: string;
    leaseMs?: number;
    /** Work per tick; the rest goes to the next tick. */
    budgetMs?: number;
}

const INCIDENT_FROM_ATTEMPT = 5;
const BACKOFF_BASE_MS = 60_000;
const BACKOFF_CAP_MS = 3_600_000;
const STALE_AFTER_MS = 24 * 3_600_000;

/**
 * Drives organization deletions, one claimed deletion per tick. Steps run
 * in order; each is persisted as soon as it finishes, so a crash repeats at
 * most the step in flight, and every step is idempotent. Only the lease
 * holder writes: losing the lease stops the tick at once.
 *
 * A failing step backs off (1 min doubling, capped at 1 h) and opens an
 * incident from its 5th attempt; steps are never abandoned. A deletion
 * older than a day warns on every tick, naming the step it is stuck on.
 */
@Injectable()
export class OrganizationDeletionRunner {
    private readonly logger = createLogger(OrganizationDeletionRunner.name);
    private readonly owner: string;
    private readonly leaseMs: number;
    private readonly budgetMs: number;

    constructor(
        private readonly repository: OrganizationDeletionRepository,
        @Inject(DELETION_STEPS_TOKEN)
        private readonly steps: DeletionStep[],
        @Optional()
        @Inject(DELETION_RUNNER_OPTIONS)
        options: DeletionRunnerOptions = {},
    ) {
        this.owner =
            options?.owner ?? `${os.hostname()}:${process.pid}:${randomUUID()}`;
        this.leaseMs = options?.leaseMs ?? 5 * 60_000;
        this.budgetMs = options?.budgetMs ?? 4 * 60_000;
    }

    async tick(): Promise<void> {
        const deletion = await this.repository.claimDue(
            this.owner,
            this.leaseMs,
        );
        if (!deletion) return;
        try {
            await this.run(deletion);
        } finally {
            await this.repository.releaseLease(deletion.uuid, this.owner);
        }
    }

    private async run(deletion: OrganizationDeletionRow): Promise<void> {
        const startedAt = Date.now();
        const steps: Record<string, DeletionStepState> = {
            ...((deletion.steps as Record<string, DeletionStepState>) ?? {}),
        };
        const report: Record<string, unknown> = { ...(deletion.report ?? {}) };
        // Never `organizationId`: the log exporter files a line carrying it
        // under that organization, recreating its data after the purge.
        const meta = {
            deletionId: deletion.uuid,
            deletedOrganizationId: deletion.organizationId,
        };

        for (const step of this.steps) {
            if (steps[step.name]?.status === 'done') continue;

            if (Date.now() - startedAt > this.budgetMs) {
                // Out of time: the next tick picks up right away.
                await this.save(deletion, steps, report, {
                    nextAttemptAt: new Date(),
                });
                return;
            }

            this.warnIfStale(deletion, step.name);

            const previous = steps[step.name];
            try {
                const outcome = await step.run({
                    deletion,
                    deletionId: deletion.uuid,
                    organizationId: deletion.organizationId,
                    state: previous,
                    steps,
                    report,
                    checkpoint: async (data) => {
                        steps[step.name] = {
                            ...(steps[step.name] ?? { status: 'waiting' }),
                            data: {
                                ...(steps[step.name]?.data ?? {}),
                                ...data,
                            },
                        };
                        return (
                            (await this.repository.extendLease(
                                deletion.uuid,
                                this.owner,
                                this.leaseMs,
                            )) && (await this.save(deletion, steps, report, {}))
                        );
                    },
                });

                if (outcome.status === 'wait') {
                    steps[step.name] = {
                        status: 'waiting',
                        attempts: previous?.attempts ?? 0,
                        reason: outcome.reason,
                        data: {
                            ...(previous?.data ?? {}),
                            ...(outcome.data ?? {}),
                        },
                    };
                    this.logger.log({
                        message: 'Deletion step waiting',
                        context: OrganizationDeletionRunner.name,
                        metadata: {
                            ...meta,
                            step: step.name,
                            reason: outcome.reason,
                            until: outcome.until.toISOString(),
                        },
                    });
                    await this.save(deletion, steps, report, {
                        nextAttemptAt: outcome.until,
                    });
                    return;
                }

                steps[step.name] = {
                    status: 'done',
                    attempts: (previous?.attempts ?? 0) + 1,
                    finishedAt: new Date().toISOString(),
                    data: {
                        ...(previous?.data ?? {}),
                        ...(outcome.data ?? {}),
                    },
                };
                this.logger.log({
                    message: 'Deletion step done',
                    context: OrganizationDeletionRunner.name,
                    metadata: {
                        ...meta,
                        step: step.name,
                        durationMs: Date.now() - startedAt,
                    },
                });
                if (!(await this.save(deletion, steps, report, {}))) return;
            } catch (error) {
                const attempts = (previous?.attempts ?? 0) + 1;
                const delay = Math.min(
                    BACKOFF_BASE_MS * 2 ** (attempts - 1),
                    BACKOFF_CAP_MS,
                );
                steps[step.name] = {
                    ...(previous ?? {}),
                    status: 'failing',
                    attempts,
                    lastError: (error as Error)?.message ?? String(error),
                };
                const log =
                    attempts >= INCIDENT_FROM_ATTEMPT
                        ? this.logger.error.bind(this.logger)
                        : this.logger.warn.bind(this.logger);
                log({
                    message:
                        attempts >= INCIDENT_FROM_ATTEMPT
                            ? 'Organization deletion incident: a step keeps failing'
                            : 'Deletion step failed; retrying with backoff',
                    context: OrganizationDeletionRunner.name,
                    error,
                    metadata: {
                        ...meta,
                        step: step.name,
                        attempts,
                        delayMs: delay,
                    },
                });
                await this.save(deletion, steps, report, {
                    nextAttemptAt: new Date(Date.now() + delay),
                });
                return;
            }
        }

        await this.save(deletion, steps, report, {
            status: OrganizationDeletionStatus.COMPLETED,
            completedAt: new Date(),
        });
        this.logger.log({
            message: 'Organization deletion completed',
            context: OrganizationDeletionRunner.name,
            metadata: meta,
        });
    }

    private async save(
        deletion: OrganizationDeletionRow,
        steps: Record<string, DeletionStepState>,
        report: Record<string, unknown>,
        extra: {
            status?: OrganizationDeletionStatus;
            nextAttemptAt?: Date;
            completedAt?: Date;
        },
    ): Promise<boolean> {
        const status =
            extra.status ??
            (deletion.status === OrganizationDeletionStatus.PENDING
                ? OrganizationDeletionStatus.RUNNING
                : undefined);
        const saved = await this.repository.saveProgress(
            deletion.uuid,
            this.owner,
            { steps, report, ...extra, ...(status ? { status } : {}) },
        );
        if (!saved) {
            this.logger.warn({
                message: 'Deletion lease lost; stopping this tick',
                context: OrganizationDeletionRunner.name,
                metadata: {
                    deletionId: deletion.uuid,
                    deletedOrganizationId: deletion.organizationId,
                },
            });
        } else if (status) {
            deletion.status = status;
        }
        return saved;
    }

    private warnIfStale(deletion: OrganizationDeletionRow, step: string) {
        const age = Date.now() - new Date(deletion.createdAt).getTime();
        if (age < STALE_AFTER_MS) return;
        const state = (deletion.steps as Record<string, DeletionStepState>)?.[
            step
        ];
        this.logger.warn({
            message: 'Organization deletion older than a day is not complete',
            context: OrganizationDeletionRunner.name,
            metadata: {
                deletionId: deletion.uuid,
                deletedOrganizationId: deletion.organizationId,
                step,
                ageHours: Math.round(age / 3_600_000),
                lastError: state?.lastError,
                reason: state?.reason,
            },
        });
    }
}
