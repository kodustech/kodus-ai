import { GatedCron } from '@libs/core/infrastructure/services/cron-run-gate';
import { createLogger } from '@libs/core/log/logger';
import { AutomationStatus } from '@libs/automation/domain/automation/enum/automation-status';
import {
    AUTOMATION_EXECUTION_SERVICE_TOKEN,
    IAutomationExecutionService,
} from '@libs/automation/domain/automationExecution/contracts/automation-execution.service';
import { AutomationExecutionEntity } from '@libs/automation/domain/automationExecution/entities/automation-execution.entity';
import { CheckRunRecord } from '@libs/automation/domain/automationExecution/interfaces/check-run-record.interface';
import { PlatformType } from '@libs/core/domain/enums/platform-type.enum';
import {
    CheckConclusion,
    CheckStatus,
} from '@libs/core/infrastructure/pipeline/interfaces/checks-adapter.interface';
import { ChecksAdapterFactory } from '@libs/core/infrastructure/pipeline/services/checks-adapter.factory';
import {
    CheckStageName,
    checkStageMap,
} from '@libs/core/infrastructure/pipeline/services/pipeline-checks.service';
import {
    DistributedLock,
    DistributedLockService,
} from '@libs/core/workflow/infrastructure/distributed-lock.service';
import { Inject, Injectable } from '@nestjs/common';

const API_CRON_STALE_REVIEW_WATCHDOG =
    process.env.API_CRON_STALE_REVIEW_WATCHDOG || '*/10 * * * *';

// Must sit above every legitimate recovery window: the job-level abort
// timeout (105min, job-processor-router.service.ts) and the inbox claim
// timeout (150min) after which a crashed worker's message is redelivered.
// Anything IN_PROGRESS beyond this is unrecoverable — the process that
// owned it died without a terminal update.
const STALE_REVIEW_TIMEOUT_MINUTES = 180;

// PR reviews heartbeat `updatedAt` every 60s while their process is alive
// (automationCodeReview.ts startExecutionHeartbeat), so 15 quiet minutes
// means the owner is gone even though the job and inbox windows above are
// still open. A message redelivered after such a death opens a new
// execution row, so reaping this one early does not race the retry.
// CLI reviews do not heartbeat and stay on the long fallback.
const STALE_HEARTBEAT_TIMEOUT_MINUTES = 15;
const NON_HEARTBEAT_ORIGINS = ['cli'];

const BATCH_SIZE = 100;

const STALE_ERROR_MESSAGE =
    'Code review interrupted — the review process stopped unexpectedly (e.g. service restart) and did not complete. Push a new commit or start a new review to retry.';

// A finished review whose conclusion never reached the platform leaves its
// check in progress, blocking merges (#1849). Such checks are retried for a
// day after the review started; past that the PR has moved on.
const UNCONCLUDED_CHECK_WINDOW_HOURS = 24;
// Left alone until the run's own final writes have settled.
const UNCONCLUDED_CHECK_GRACE_MINUTES = 5;
// About two hours of ticks. A check the platform keeps refusing (app
// uninstalled, repository gone) stops costing calls after that.
const MAX_CHECK_CONCLUSION_ATTEMPTS = 12;

interface CheckOutcome {
    conclusion: CheckConclusion;
    output: { title: string; summary: string };
}

// What became of one attempt to conclude a stored check. `closed`: the
// platform already shows a conclusion, whatever posted it, so nothing is
// posted over it. `unknown`: the platform could not say. `superseded`: a
// newer run owns the check. `owner_unknown`: who owns it could not be told.
type PostResult =
    | 'posted'
    | 'refused'
    | 'closed'
    | 'unknown'
    | 'superseded'
    | 'owner_unknown'
    | 'no_check';

const CRON_LOCK_TTL_MS = 10 * 60 * 1000;
// Rows left when it runs out wait for the next tick. Two minutes under the
// lock's TTL, for the row in flight, so a pass never outlives its lock.
const PASS_BUDGET_MS = CRON_LOCK_TTL_MS - 2 * 60 * 1000;

const INTERRUPTED_OUTCOME: CheckOutcome = {
    conclusion: CheckConclusion.FAILURE,
    output: { title: 'Code Review Interrupted', summary: STALE_ERROR_MESSAGE },
};

// What the pipeline posts for each final status, for a run that recorded
// no conclusion of its own (it never reached the end of the pipeline).
const OUTCOME_BY_STATUS: Partial<
    Record<
        AutomationStatus,
        { conclusion: CheckConclusion; stage: CheckStageName }
    >
> = {
    [AutomationStatus.ERROR]: {
        conclusion: CheckConclusion.FAILURE,
        stage: '_pipelineEndFailure',
    },
    [AutomationStatus.PARTIAL_ERROR]: {
        conclusion: CheckConclusion.NEUTRAL,
        stage: '_pipelineEndPartial',
    },
    [AutomationStatus.SKIPPED]: {
        conclusion: CheckConclusion.SKIPPED,
        stage: '_pipelineEndSkipped',
    },
    [AutomationStatus.SUCCESS]: {
        conclusion: CheckConclusion.SUCCESS,
        stage: '_pipelineEndSuccess',
    },
};

/**
 * Reaps automation executions stuck in IN_PROGRESS. The review pipeline
 * runs in memory; a hard crash (OOM, SIGKILL, deploy) skips every catch/
 * finally, leaving the execution row IN_PROGRESS forever and the platform
 * check run (persisted in dataExecution.checkRun by the pipeline observer)
 * spinning "in progress" on the PR indefinitely.
 *
 * Then concludes the checks of finished reviews whose conclusion never
 * reached the platform, from what the run recorded on its row.
 */
@Injectable()
export class StaleReviewWatchdogCronProvider {
    private readonly logger = createLogger(
        StaleReviewWatchdogCronProvider.name,
    );

    constructor(
        @Inject(AUTOMATION_EXECUTION_SERVICE_TOKEN)
        private readonly automationExecutionService: IAutomationExecutionService,
        private readonly checksAdapterFactory: ChecksAdapterFactory,
        private readonly distributedLockService: DistributedLockService,
    ) {}

    @GatedCron(API_CRON_STALE_REVIEW_WATCHDOG, {
        name: 'STALE REVIEW WATCHDOG',
        timeZone: 'America/Sao_Paulo',
        waitForCompletion: true,
    })
    async handleCron(): Promise<void> {
        const lock = await this.acquireCronLock();

        if (!lock) {
            return;
        }

        const deadline = Date.now() + PASS_BUDGET_MS;

        try {
            try {
                await this.reapStaleExecutions(deadline);
            } catch (error) {
                this.logger.error({
                    message: 'Stale review watchdog run failed',
                    context: StaleReviewWatchdogCronProvider.name,
                    error: error instanceof Error ? error : undefined,
                });
            }

            try {
                await this.concludeUnfinishedChecks(deadline);
            } catch (error) {
                this.logger.error({
                    message: 'Concluding review checks left open failed',
                    context: StaleReviewWatchdogCronProvider.name,
                    error: error instanceof Error ? error : undefined,
                });
            }
        } finally {
            await this.releaseCronLock(lock);
        }
    }

    private async reapStaleExecutions(deadline: number): Promise<void> {
        const now = Date.now();
        const cutoffDate = new Date(
            now - STALE_REVIEW_TIMEOUT_MINUTES * 60 * 1000,
        );
        const heartbeatCutoffDate = new Date(
            now - STALE_HEARTBEAT_TIMEOUT_MINUTES * 60 * 1000,
        );

        const [heartbeatStale, fallbackStale] = await Promise.all([
            this.automationExecutionService.findStaleInProgress(
                heartbeatCutoffDate,
                BATCH_SIZE,
                { excludeOrigins: NON_HEARTBEAT_ORIGINS },
            ),
            this.automationExecutionService.findStaleInProgress(
                cutoffDate,
                BATCH_SIZE,
            ),
        ]);

        const staleExecutions = [
            ...new Map(
                [...(heartbeatStale ?? []), ...(fallbackStale ?? [])].map(
                    (execution) => [execution.uuid, execution],
                ),
            ).values(),
        ];

        if (!staleExecutions?.length) {
            return;
        }

        this.logger.log({
            message: `Found ${staleExecutions.length} stale in-progress code review executions`,
            context: StaleReviewWatchdogCronProvider.name,
            metadata: {
                cutoffDate,
                heartbeatCutoffDate,
                staleTimeoutMinutes: STALE_REVIEW_TIMEOUT_MINUTES,
                staleHeartbeatTimeoutMinutes: STALE_HEARTBEAT_TIMEOUT_MINUTES,
            },
        });

        for (const [index, execution] of staleExecutions.entries()) {
            if (
                this.outOfTime(deadline, 'reap', index, staleExecutions.length)
            ) {
                break;
            }
            await this.reapExecution(execution);
        }
    }

    private outOfTime(
        deadline: number,
        pass: 'reap' | 'sweep',
        processed: number,
        total: number,
    ): boolean {
        if (Date.now() <= deadline) {
            return false;
        }
        this.logger.warn({
            message: 'Stale review watchdog stopped at its time budget',
            context: StaleReviewWatchdogCronProvider.name,
            metadata: {
                pass,
                processed,
                left: total - processed,
                budgetMs: PASS_BUDGET_MS,
            },
        });
        return true;
    }

    private async reapExecution(
        execution: AutomationExecutionEntity,
    ): Promise<void> {
        try {
            // Close stage logs the dead process left IN_PROGRESS (agent
            // steps etc.) so the PR executions UI stops showing them as
            // running with a live elapsed timer.
            const closedStages =
                await this.automationExecutionService.finalizeInProgressStageLogs(
                    execution.uuid,
                    AutomationStatus.ERROR,
                    STALE_ERROR_MESSAGE,
                );

            await this.automationExecutionService.updateCodeReview(
                { uuid: execution.uuid },
                {
                    status: AutomationStatus.ERROR,
                    errorMessage: STALE_ERROR_MESSAGE,
                },
                STALE_ERROR_MESSAGE,
                'Kody Review Finished',
            );

            const checkFinalized = await this.finalizeOrphanedCheck(execution);

            this.logger.log({
                message: `Reaped stale code review execution ${execution.uuid}`,
                context: StaleReviewWatchdogCronProvider.name,
                metadata: {
                    executionUuid: execution.uuid,
                    pullRequestNumber: execution.pullRequestNumber,
                    repositoryId: execution.repositoryId,
                    stuckSince: execution.updatedAt,
                    checkFinalized,
                    closedStages,
                },
            });
        } catch (error) {
            this.logger.error({
                message: `Failed to reap stale execution ${execution.uuid}`,
                context: StaleReviewWatchdogCronProvider.name,
                error: error instanceof Error ? error : undefined,
                metadata: { executionUuid: execution.uuid },
            });
        }
    }

    private async finalizeOrphanedCheck(
        execution: AutomationExecutionEntity,
    ): Promise<
        | 'concluded'
        | 'refused'
        | 'already_concluded'
        | 'closed_on_platform'
        | 'superseded'
        | 'owner_unknown'
        | 'unknown'
        | 'no_check'
    > {
        const checkRun: CheckRunRecord | undefined =
            execution.dataExecution?.checkRun;

        if (!checkRun?.id) {
            return 'no_check';
        }

        // The run posted its conclusion and died before its final write.
        if (checkRun.concludedAt) {
            return 'already_concluded';
        }

        // A run that decided its conclusion before it died keeps it.
        const outcome = this.recordedOutcome(checkRun) ?? INTERRUPTED_OUTCOME;

        // The "already running" gate lets a new review start before the
        // reaper acts, and on the same commit it reuses this check. A
        // superseded check is left to the sweep below, which concludes it
        // once no newer run owns it.
        const result = await this.postConclusion(execution, outcome);

        if (result === 'no_check') {
            return 'no_check';
        }

        const record: Partial<CheckRunRecord> =
            result === 'posted'
                ? this.concludedRecord(outcome)
                : result === 'closed'
                  ? this.closedRecord()
                  : outcome;

        try {
            await this.automationExecutionService.mergeCheckRun(
                execution.uuid,
                record,
            );
        } catch (error) {
            this.logger.warn({
                message: 'Failed to record the conclusion of a reaped review',
                context: StaleReviewWatchdogCronProvider.name,
                error: error instanceof Error ? error : undefined,
                metadata: { executionUuid: execution.uuid, result },
            });
        }

        if (result === 'posted') {
            return 'concluded';
        }
        return result === 'closed' ? 'closed_on_platform' : result;
    }

    private async checkOwnedElsewhere(
        execution: AutomationExecutionEntity,
    ): Promise<'superseded' | 'owner_unknown' | undefined> {
        const superseded = await this.isCheckRunSuperseded(execution);
        if (superseded === null) {
            return 'owner_unknown';
        }
        return superseded ? 'superseded' : undefined;
    }

    // Null when it cannot be told, and then nothing is posted: posting over
    // a live review is worse than trying again on the next pass.
    private async isCheckRunSuperseded(
        execution: AutomationExecutionEntity,
    ): Promise<boolean | null> {
        try {
            return await this.automationExecutionService.isCheckRunSuperseded(
                execution.uuid,
            );
        } catch (error) {
            this.logger.warn({
                message: 'Could not tell whether a newer review owns the check',
                context: StaleReviewWatchdogCronProvider.name,
                error: error instanceof Error ? error : undefined,
                metadata: { executionUuid: execution.uuid },
            });
            return null;
        }
    }

    private async concludeUnfinishedChecks(deadline: number): Promise<void> {
        const now = Date.now();
        const createdAfter = new Date(
            now - UNCONCLUDED_CHECK_WINDOW_HOURS * 60 * 60 * 1000,
        );
        const settledBefore = new Date(
            now - UNCONCLUDED_CHECK_GRACE_MINUTES * 60 * 1000,
        );

        const executions =
            await this.automationExecutionService.findUnconcludedChecks({
                createdAfter,
                settledBefore,
                maxAttempts: MAX_CHECK_CONCLUSION_ATTEMPTS,
                limit: BATCH_SIZE,
            });

        if (!executions?.length) {
            return;
        }

        const tally = {
            concluded: 0,
            alreadyClosed: 0,
            superseded: 0,
            ownerUnknown: 0,
            failed: 0,
            gaveUp: 0,
        };

        for (const [index, execution] of executions.entries()) {
            if (this.outOfTime(deadline, 'sweep', index, executions.length)) {
                break;
            }
            tally[await this.concludeUnfinishedCheck(execution)]++;
        }

        this.logger.log({
            message: `Concluded ${tally.concluded} of ${executions.length} review checks left open`,
            context: StaleReviewWatchdogCronProvider.name,
            metadata: {
                found: executions.length,
                ...tally,
                createdAfter,
                settledBefore,
            },
        });
    }

    private async concludeUnfinishedCheck(
        execution: AutomationExecutionEntity,
    ): Promise<
        | 'concluded'
        | 'alreadyClosed'
        | 'superseded'
        | 'ownerUnknown'
        | 'failed'
        | 'gaveUp'
    > {
        const dataExecution = execution.dataExecution || {};
        const checkRun: CheckRunRecord = dataExecution.checkRun;
        const recordedOutcome = this.recordedOutcome(checkRun);
        const recorded = !!recordedOutcome;
        const outcome = recordedOutcome ?? this.outcomeFromStatus(execution);
        const attempt = (checkRun.sweepAttempts ?? 0) + 1;
        const metadata = {
            executionUuid: execution.uuid,
            checkRunId: checkRun.id,
            platformType: dataExecution.platformType,
            organizationId:
                dataExecution.organizationAndTeamData?.organizationId,
            pullRequestNumber: execution.pullRequestNumber,
            status: execution.status,
            conclusion: outcome.conclusion,
            source: recorded ? 'recorded' : 'derived',
            attempt,
        };

        try {
            const result = await this.postConclusion(execution, outcome);

            if (result === 'posted') {
                await this.automationExecutionService.mergeCheckRun(
                    execution.uuid,
                    this.concludedRecord(outcome),
                );
                this.logger.log({
                    message: 'Concluded a review check left open',
                    context: StaleReviewWatchdogCronProvider.name,
                    metadata,
                });
                return 'concluded';
            }

            // The run's own post landed but its record did not; the row's
            // status is not what it posted (an org out of credits is posted
            // SKIPPED and stored ERROR).
            if (result === 'closed') {
                await this.automationExecutionService.mergeCheckRun(
                    execution.uuid,
                    this.closedRecord(),
                );
                this.logger.log({
                    message:
                        'Found a review check already closed on the platform',
                    context: StaleReviewWatchdogCronProvider.name,
                    metadata,
                });
                return 'alreadyClosed';
            }

            // A review that started on the commit after this row was picked.
            // Not an attempt: the next pick skips the row while that review
            // owns the check.
            if (result === 'superseded') {
                this.logger.log({
                    message:
                        'Left a review check to the newer review that owns it',
                    context: StaleReviewWatchdogCronProvider.name,
                    metadata,
                });
                return 'superseded';
            }

            // Not an attempt either: a database problem must not spend the
            // attempts of every check it touches.
            if (result === 'owner_unknown') {
                this.logger.warn({
                    message:
                        'Could not tell who owns a review check, left for the next pass',
                    context: StaleReviewWatchdogCronProvider.name,
                    metadata,
                });
                return 'ownerUnknown';
            }

            await this.automationExecutionService.mergeCheckRun(
                execution.uuid,
                { sweepAttempts: attempt },
            );

            if (attempt >= MAX_CHECK_CONCLUSION_ATTEMPTS) {
                this.logger.warn({
                    message: 'Giving up concluding a review check left open',
                    context: StaleReviewWatchdogCronProvider.name,
                    metadata,
                });
                return 'gaveUp';
            }

            this.logger.warn({
                message: 'Could not conclude a review check left open',
                context: StaleReviewWatchdogCronProvider.name,
                metadata: { ...metadata, reason: result },
            });
            return 'failed';
        } catch (error) {
            this.logger.error({
                message: 'Failed to conclude a review check left open',
                context: StaleReviewWatchdogCronProvider.name,
                error: error instanceof Error ? error : undefined,
                metadata,
            });
            return 'failed';
        }
    }

    private recordedOutcome(
        checkRun: CheckRunRecord | undefined,
    ): CheckOutcome | undefined {
        if (!checkRun?.conclusion || !checkRun.output) {
            return undefined;
        }
        return { conclusion: checkRun.conclusion, output: checkRun.output };
    }

    // The stage's fixed text only: the row's errorMessage can carry raw
    // provider errors, which must not reach a check anyone on the PR reads.
    private outcomeFromStatus(
        execution: AutomationExecutionEntity,
    ): CheckOutcome {
        const { conclusion, stage } =
            OUTCOME_BY_STATUS[execution.status] ??
            OUTCOME_BY_STATUS[AutomationStatus.ERROR];
        const { title, summary } = checkStageMap[stage];

        return { conclusion, output: { title, summary } };
    }

    private concludedRecord(outcome: CheckOutcome): Partial<CheckRunRecord> {
        return {
            ...outcome,
            concludedAt: new Date().toISOString(),
            concludedBy: 'watchdog',
        };
    }

    private closedRecord(): Partial<CheckRunRecord> {
        return {
            concludedAt: new Date().toISOString(),
            concludedBy: 'platform',
        };
    }

    /**
     * Posts the conclusion on the stored check, only while it is open and
     * no newer run owns it. Ownership is read last, right before the post:
     * a review can start on the commit at any point of a pass.
     */
    private async postConclusion(
        execution: AutomationExecutionEntity,
        outcome: CheckOutcome,
    ): Promise<PostResult> {
        const dataExecution = execution.dataExecution || {};
        const checkRun: CheckRunRecord | undefined = dataExecution.checkRun;
        const platformType = dataExecution.platformType as PlatformType;
        const organizationAndTeamData = dataExecution.organizationAndTeamData;

        if (
            !checkRun?.id ||
            !checkRun?.repository?.owner ||
            !checkRun?.repository?.name ||
            !platformType ||
            !organizationAndTeamData
        ) {
            return 'no_check';
        }

        const adapter = this.checksAdapterFactory.getAdapter(platformType);
        const target = {
            checkRunId: checkRun.id,
            organizationAndTeamData,
            repository: checkRun.repository,
        };

        try {
            // Before the platform read too: a check owned elsewhere is not
            // worth paging a commit's statuses for.
            const ownedBefore = await this.checkOwnedElsewhere(execution);
            if (ownedBefore) {
                return ownedBefore;
            }

            const open = adapter.isCheckRunOpen
                ? await adapter.isCheckRunOpen(target)
                : null;
            if (open === null) {
                return 'unknown';
            }
            if (!open) {
                return 'closed';
            }

            const ownedAfter = await this.checkOwnedElsewhere(execution);
            if (ownedAfter) {
                return ownedAfter;
            }

            const posted = await adapter.updateCheckRun({
                ...target,
                status: CheckStatus.COMPLETED,
                conclusion: outcome.conclusion,
                output: outcome.output,
            });
            return posted ? 'posted' : 'refused';
        } catch (error) {
            this.logger.warn({
                message: 'Posting a review check conclusion failed',
                context: StaleReviewWatchdogCronProvider.name,
                error: error instanceof Error ? error : undefined,
                metadata: {
                    executionUuid: execution.uuid,
                    checkRunId: checkRun.id,
                    platformType,
                },
            });
            return 'refused';
        }
    }

    private async acquireCronLock(): Promise<DistributedLock | null> {
        try {
            return await this.distributedLockService.acquire(
                'CRON:STALE_REVIEW_WATCHDOG',
                { ttl: CRON_LOCK_TTL_MS },
            );
        } catch (error) {
            this.logger.error({
                message: 'Failed to acquire stale review watchdog lock',
                context: StaleReviewWatchdogCronProvider.name,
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
                message: 'Failed to release stale review watchdog lock',
                context: StaleReviewWatchdogCronProvider.name,
                error: error instanceof Error ? error : undefined,
            });
        }
    }
}
