import pLimit from 'p-limit';
import { Inject, Injectable } from '@nestjs/common';

import { IntegrationCategory } from '@libs/core/domain/enums/integration-category.enum';
import { STATUS } from '@libs/core/infrastructure/config/types/database/status.type';
import {
    cronRunGate,
    GatedCron,
} from '@libs/core/infrastructure/services/cron-run-gate';
import { createLogger } from '@libs/core/log/logger';
import {
    DistributedLock,
    DistributedLockService,
} from '@libs/core/workflow/infrastructure/distributed-lock.service';
import {
    ITeamService,
    TEAM_SERVICE_TOKEN,
} from '@libs/organization/domain/team/contracts/team.service.contract';
import { IntegrationStatusFilter } from '@libs/organization/domain/team/interfaces/team.interface';
import {
    ReconcilePullRequestStateUseCase,
    ReconcileOutcome,
} from '@libs/platformData/application/use-cases/pullRequests/reconcile-pull-request-state.use-case';

/** Every 12 hours, at 00:00 and 12:00 (America/Sao_Paulo). */
const PULL_REQUEST_STATE_RECONCILIATION_CRON = '0 0,12 * * *';

/**
 * Open PRs asked about per team and run: one provider call each, so at most
 * 400 calls a day per team, oldest-checked first.
 */
const PULL_REQUESTS_PER_TEAM = 200;

/** Teams reconciled at once; each keeps its own provider concurrency. */
const TEAM_CONCURRENCY = 3;

const LOCK_KEY = 'CRON:PULL_REQUEST_STATE_RECONCILIATION';

/**
 * Closes PRs that are stored open but were closed or merged on the provider
 * because the webhook that said so never got stored. See
 * ReconcilePullRequestStateUseCase.
 */
@Injectable()
export class PullRequestStateReconciliationCronProvider {
    private readonly logger = createLogger(
        PullRequestStateReconciliationCronProvider.name,
    );

    constructor(
        @Inject(TEAM_SERVICE_TOKEN)
        private readonly teamService: ITeamService,
        private readonly reconcilePullRequestState: ReconcilePullRequestStateUseCase,
        private readonly distributedLockService: DistributedLockService,
    ) {}

    @GatedCron(PULL_REQUEST_STATE_RECONCILIATION_CRON, {
        name: 'PULL REQUEST STATE RECONCILIATION',
        timeZone: 'America/Sao_Paulo',
        waitForCompletion: true,
    })
    async handleCron(): Promise<void> {
        let lock: DistributedLock | null = null;
        try {
            lock = await this.distributedLockService.acquire(LOCK_KEY, {
                ttl: 50 * 60 * 1000,
            });
        } catch (error) {
            this.logger.error({
                message: 'Failed to acquire pull request reconciliation lock',
                context: PullRequestStateReconciliationCronProvider.name,
                error: error instanceof Error ? error : undefined,
            });
            return;
        }
        if (!lock) {
            return;
        }

        try {
            await this.run();
        } catch (error) {
            this.logger.error({
                message: 'Pull request state reconciliation run failed',
                context: PullRequestStateReconciliationCronProvider.name,
                error: error instanceof Error ? error : undefined,
            });
        } finally {
            await lock.release().catch((error) =>
                this.logger.error({
                    message:
                        'Failed to release pull request reconciliation lock',
                    context: PullRequestStateReconciliationCronProvider.name,
                    error: error instanceof Error ? error : undefined,
                }),
            );
        }
    }

    private async run(): Promise<void> {
        const teams = await this.teamService.findTeamsWithIntegrations({
            integrationCategories: [IntegrationCategory.CODE_MANAGEMENT],
            integrationStatus: IntegrationStatusFilter.CONFIGURED,
            status: STATUS.ACTIVE,
        });
        if (!teams?.length) {
            return;
        }

        const total: ReconcileOutcome & { teamsFailed: number } = {
            checked: 0,
            closed: 0,
            merged: 0,
            unreachable: 0,
            unknown: 0,
            mismatched: 0,
            teamsFailed: 0,
        };
        const teamLimit = pLimit(TEAM_CONCURRENCY);
        const shouldStop = () => cronRunGate.stopping;

        await Promise.all(
            teams.map((team) =>
                teamLimit(async () => {
                    const organizationId = team.organization?.uuid;
                    if (shouldStop() || !organizationId || !team.uuid) {
                        return;
                    }
                    const organizationAndTeamData = {
                        organizationId,
                        teamId: team.uuid,
                    };
                    try {
                        const outcome =
                            await this.reconcilePullRequestState.execute({
                                organizationAndTeamData,
                                limit: PULL_REQUESTS_PER_TEAM,
                                shouldStop,
                            });
                        total.checked += outcome.checked;
                        total.closed += outcome.closed;
                        total.merged += outcome.merged;
                        total.unreachable += outcome.unreachable;
                        total.unknown += outcome.unknown;
                        total.mismatched += outcome.mismatched;
                    } catch (error) {
                        total.teamsFailed += 1;
                        this.logger.error({
                            message:
                                'Pull request state reconciliation failed for team',
                            context:
                                PullRequestStateReconciliationCronProvider.name,
                            error: error instanceof Error ? error : undefined,
                            metadata: { organizationAndTeamData },
                        });
                    }
                }),
            ),
        );

        this.logger.log({
            message: 'Pull request state reconciliation finished',
            context: PullRequestStateReconciliationCronProvider.name,
            metadata: { teams: teams.length, ...total },
        });
    }
}
