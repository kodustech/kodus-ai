import {
    cronRunGate,
    GatedCron,
} from '@libs/core/infrastructure/services/cron-run-gate';
import { createLogger } from '@libs/core/log/logger';
import { Inject, Injectable } from '@nestjs/common';

import { createKodyLearningSettingsResolver } from '@libs/common/utils/kody-rules/kody-learning-settings';
import { IntegrationCategory } from '@libs/core/domain/enums/integration-category.enum';
import { ParametersKey } from '@libs/core/domain/enums/parameters-key.enum';
import { STATUS } from '@libs/core/infrastructure/config/types/database/status.type';
import { GenerateKodyRulesUseCase } from '@libs/kodyRules/application/use-cases/generate-kody-rules.use-case';
import {
    GenerateInitialKodyRulesUseCase,
    INITIAL_GENERATION_LOCK_TTL_MS,
} from '@libs/kodyRules/application/use-cases/generate-initial-kody-rules.use-case';
import {
    IParametersService,
    PARAMETERS_SERVICE_TOKEN,
} from '@libs/organization/domain/parameters/contracts/parameters.service.contract';
import { KodyLearningStatus } from '@libs/organization/domain/parameters/types/configValue.type';
import {
    TEAM_SERVICE_TOKEN,
    ITeamService,
} from '@libs/organization/domain/team/contracts/team.service.contract';
import { IntegrationStatusFilter } from '@libs/organization/domain/team/interfaces/team.interface';
import {
    DistributedLock,
    DistributedLockService,
} from '@libs/core/workflow/infrastructure/distributed-lock.service';

import {
    hasExhaustedStuckRetries,
    isKodyLearningStatusStale,
} from './kody-learning-staleness';

const CRON_KODY_LEARNING = process.env.API_CRON_KODY_LEARNING;

// How many per-repo backfill locks may be held at once. Each held advisory
// lock pins one pooled connection until released, so this is a hard cap on
// how much of the API's DB pool (DB_POOL_MAX_API, default 30) this cron can
// occupy. The same pool serves HTTP requests, and starving it stalls every
// request for connectionTimeoutMillis — so this stays well under the pool
// size rather than being tunable to a value that could exhaust it.
export const BACKFILL_LOCK_CHUNK_SIZE = 5;

@Injectable()
export class KodyLearningCronProvider {
    private readonly logger = createLogger(KodyLearningCronProvider.name);
    constructor(
        @Inject(TEAM_SERVICE_TOKEN)
        private readonly teamService: ITeamService,
        @Inject(PARAMETERS_SERVICE_TOKEN)
        private readonly parametersService: IParametersService,
        private readonly generateKodyRulesUseCase: GenerateKodyRulesUseCase,
        private readonly generateInitialKodyRulesUseCase: GenerateInitialKodyRulesUseCase,
        private readonly distributedLockService: DistributedLockService,
    ) {}

    @GatedCron(CRON_KODY_LEARNING, {
        name: 'Kody Learning',
        timeZone: 'America/Sao_Paulo',
    })
    async handleCron() {
        await this.runCron();
    }

    private async runCron() {
        // We run many app instances; the @Cron fires on every one. Acquire a
        // distributed lock so only a single instance runs the sweep.
        const lockKey = 'CRON:KODY_LEARNING';

        let lock: DistributedLock;
        try {
            lock = await this.distributedLockService.acquire(lockKey, {
                // Released in `finally` on a normal run — the TTL is only the
                // safety net if the holding instance crashes mid-sweep.
                ttl: 1000 * 60 * 30,
            });

            if (!lock) {
                this.logger.log({
                    message: 'Cron execution skipped - Lock already acquired',
                    context: KodyLearningCronProvider.name,
                    metadata: { lockKey },
                });
                return;
            }
        } catch (error) {
            this.logger.error({
                message: 'Error acquiring distributed lock for cron execution',
                context: KodyLearningCronProvider.name,
                metadata: { lockKey },
                error,
            });
            return;
        }

        try {
            this.logger.log({
                message: 'Kody Rules generator cron started',
                context: KodyLearningCronProvider.name,
                metadata: {
                    timestamp: new Date().toISOString(),
                },
            });

            const teams = await this.teamService.findTeamsWithIntegrations({
                integrationCategories: [IntegrationCategory.CODE_MANAGEMENT],
                integrationStatus: IntegrationStatusFilter.CONFIGURED,
                status: STATUS.ACTIVE,
            });

            if (!teams || teams.length === 0) {
                this.logger.log({
                    message: 'No teams found',
                    context: KodyLearningCronProvider.name,
                    metadata: {
                        timestamp: new Date().toISOString(),
                    },
                });

                return;
            }

            for (const team of teams) {
                if (cronRunGate.stopping) break;
                const organizationId = team.organization?.uuid;
                const teamId = team.uuid;

                try {
                    const platformConfigs =
                        await this.parametersService.findByKey(
                            ParametersKey.PLATFORM_CONFIGS,
                            { organizationId, teamId },
                        );

                    if (!platformConfigs) {
                        this.logger.error({
                            message: 'Platform configs not found',
                            context: KodyLearningCronProvider.name,
                            metadata: {
                                organizationId,
                                teamId,
                                timestamp: new Date().toISOString(),
                            },
                        });

                        continue;
                    }

                    const kodyLearningStatus =
                        platformConfigs.configValue.kodyLearningStatus;

                    if (
                        !kodyLearningStatus ||
                        kodyLearningStatus === KodyLearningStatus.DISABLED
                    ) {
                        this.logger.log({
                            message: 'Kody learning is disabled',
                            context: KodyLearningCronProvider.name,
                            metadata: {
                                teamId,
                                timestamp: new Date().toISOString(),
                            },
                        });

                        continue;
                    }

                    if (
                        kodyLearningStatus ===
                            KodyLearningStatus.GENERATING_CONFIG ||
                        kodyLearningStatus ===
                            KodyLearningStatus.GENERATING_RULES
                    ) {
                        // A `generating_*` status can be stale: rule generation
                        // runs detached, so an API restart mid-run leaves a team
                        // stuck. A fresh status is a genuine in-progress run —
                        // skip it; an old one is a dead run we should restart.
                        if (
                            !isKodyLearningStatusStale(
                                kodyLearningStatus,
                                platformConfigs.updatedAt,
                            )
                        ) {
                            this.logger.log({
                                message: 'Kody learning is already generating',
                                context: KodyLearningCronProvider.name,
                                metadata: {
                                    teamId,
                                    timestamp: new Date().toISOString(),
                                },
                            });

                            continue;
                        }

                        // A stuck run that keeps hard-crashing must not be
                        // retried forever — give up after MAX_STUCK_RETRIES so
                        // the cron stops re-crashing the process every tick.
                        if (
                            hasExhaustedStuckRetries(
                                platformConfigs.configValue
                                    .kodyLearningStuckRetries,
                            )
                        ) {
                            this.logger.error({
                                message:
                                    'Kody learning stuck and exhausted retries — giving up',
                                context: KodyLearningCronProvider.name,
                                metadata: {
                                    organizationId,
                                    teamId,
                                    kodyLearningStatus,
                                    stuckRetries:
                                        platformConfigs.configValue
                                            .kodyLearningStuckRetries,
                                    timestamp: new Date().toISOString(),
                                },
                            });

                            continue;
                        }

                        this.logger.warn({
                            message:
                                'Kody learning stuck in a generating state — regenerating',
                            context: KodyLearningCronProvider.name,
                            metadata: {
                                teamId,
                                kodyLearningStatus,
                                stuckRetries:
                                    platformConfigs.configValue
                                        .kodyLearningStuckRetries,
                                timestamp: new Date().toISOString(),
                            },
                        });
                    }

                    await this.generateKodyRules({ organizationId, teamId });
                } catch (error) {
                    this.logger.error({
                        message: 'Error in Kody Rules generator cron',
                        context: KodyLearningCronProvider.name,
                        error,
                        metadata: {
                            organizationId,
                            teamId,
                            timestamp: new Date().toISOString(),
                        },
                    });
                }
            }
        } catch (error) {
            this.logger.error({
                message: 'Error in Kody Rules generator cron',
                context: KodyLearningCronProvider.name,
                error,
                metadata: {
                    timestamp: new Date().toISOString(),
                },
            });
        } finally {
            try {
                await lock.release();
            } catch (error) {
                this.logger.error({
                    message:
                        'Error releasing distributed lock after cron execution',
                    context: KodyLearningCronProvider.name,
                    metadata: { lockKey },
                    error,
                });
            }
        }
    }

    private async generateKodyRules(params: {
        organizationId: string;
        teamId: string;
    }) {
        try {
            const { organizationId, teamId } = params;
            const codeReviewConfig = await this.parametersService.findByKey(
                ParametersKey.CODE_REVIEW_CONFIG,
                { organizationId, teamId },
            );

            if (!codeReviewConfig || !codeReviewConfig.configValue) {
                this.logger.error({
                    message: 'Code review config not found',
                    context: KodyLearningCronProvider.name,
                    metadata: {
                        organizationId,
                        teamId,
                        timestamp: new Date().toISOString(),
                    },
                });
                return;
            }

            const repos = codeReviewConfig.configValue.repositories;

            if (!repos || repos.length === 0) {
                this.logger.error({
                    message: 'No repositories found',
                    context: KodyLearningCronProvider.name,
                    metadata: {
                        organizationId,
                        teamId,
                        timestamp: new Date().toISOString(),
                    },
                });
                return;
            }

            // Repos whose resolved config has the generator enabled. Note this
            // does NOT gate on isSelected: right after onboarding repos sit in
            // the config with isSelected=false, and requiring it here meant the
            // cron never generated for a fresh team.
            const resolveSettings = createKodyLearningSettingsResolver(
                codeReviewConfig.configValue,
            );
            const enabledRepos = repos.filter(
                (repo) => resolveSettings(repo.id).kodyRulesGeneratorEnabled,
            );

            if (enabledRepos.length === 0) {
                this.logger.log({
                    message: 'Kody rules generator is disabled',
                    context: KodyLearningCronProvider.name,
                    metadata: {
                        organizationId,
                        teamId,
                        timestamp: new Date().toISOString(),
                    },
                });
                return;
            }

            // A repo that has never produced past-review rules (learning turned
            // on after onboarding, or onboarding's own run failed) still needs
            // the one-time 3-month backfill; every other repo just needs the
            // last week's delta. Partition the repos with a single lookup and run
            // each window once (issue #1506).
            const repoIds = enabledRepos.map((repo) => repo.id);

            let seededRepoIds: Set<string>;
            try {
                seededRepoIds =
                    await this.generateInitialKodyRulesUseCase.hasPastReviewRulesForRepos(
                        organizationId,
                        repoIds,
                    );
            } catch (error) {
                // On a lookup failure, treat every repo as already seeded so we
                // fall back to the cheaper weekly window rather than risk an
                // unexpected 3-month run.
                this.logger.error({
                    message:
                        'Failed to check past-review rules; using weekly window for all repos',
                    context: KodyLearningCronProvider.name,
                    error,
                    metadata: { organizationId, teamId },
                });
                seededRepoIds = new Set(repoIds);
            }

            const backfillRepoIds = repoIds.filter(
                (id) => !seededRepoIds.has(id),
            );
            const weeklyRepoIds = repoIds.filter((id) => seededRepoIds.has(id));

            if (weeklyRepoIds.length > 0) {
                await this.generateKodyRulesUseCase.execute(
                    {
                        teamId,
                        weeks: 1,
                        repositoriesIds: weeklyRepoIds,
                    },
                    organizationId,
                );
            }

            // Hold a per-repo lock across the backfill so a concurrent
            // config-save seed of the same repo can't run at the same time and
            // duplicate its rules. Repos already being seeded elsewhere are
            // skipped this run and picked up on the next.
            //
            // Locks are taken in bounded chunks, never for the whole repo list
            // at once. Every held advisory lock pins one pooled connection for
            // its entire lifetime (see DistributedLockService.acquire), so an
            // org with more repos than the pool has slots would drain the pool
            // this process serves HTTP traffic from — every other request then
            // waits `connectionTimeoutMillis` and fails until the batch ends.
            // Chunking caps the pinned connections at BACKFILL_LOCK_CHUNK_SIZE
            // regardless of how many repos the org has.
            for (
                let offset = 0;
                offset < backfillRepoIds.length;
                offset += BACKFILL_LOCK_CHUNK_SIZE
            ) {
                // Shutdown began: the rest is picked up on the next run.
                if (cronRunGate.stopping) break;
                const repoIdsChunk = backfillRepoIds.slice(
                    offset,
                    offset + BACKFILL_LOCK_CHUNK_SIZE,
                );

                const heldLocks: DistributedLock[] = [];
                const lockedBackfillIds: string[] = [];

                try {
                    for (const repoId of repoIdsChunk) {
                        let lock: DistributedLock | null = null;
                        try {
                            lock = await this.distributedLockService.acquire(
                                GenerateInitialKodyRulesUseCase.initialGenerationLockKey(
                                    organizationId,
                                    repoId,
                                ),
                                { ttl: INITIAL_GENERATION_LOCK_TTL_MS },
                            );
                        } catch (error) {
                            // A lock failure for one repo must not abort the
                            // chunk or leak the locks already held — skip it
                            // and let the finally release the rest.
                            this.logger.error({
                                message:
                                    'Failed to acquire backfill lock; skipping repo',
                                context: KodyLearningCronProvider.name,
                                error,
                                metadata: { organizationId, teamId, repoId },
                            });
                            continue;
                        }

                        if (lock) {
                            heldLocks.push(lock);
                            lockedBackfillIds.push(repoId);
                        }
                    }

                    if (lockedBackfillIds.length > 0) {
                        // Re-check under the locks: a config-save seed may have
                        // finished between the pre-lock check and now. Skip any
                        // repo that became seeded so we don't generate duplicate
                        // past-review rules. If the re-check itself fails, skip
                        // the backfill this run rather than risk duplicates.
                        let nowSeeded: Set<string>;
                        try {
                            nowSeeded =
                                await this.generateInitialKodyRulesUseCase.hasPastReviewRulesForRepos(
                                    organizationId,
                                    lockedBackfillIds,
                                );
                        } catch (error) {
                            this.logger.error({
                                message:
                                    'Failed to re-check past-review rules under lock; skipping backfill',
                                context: KodyLearningCronProvider.name,
                                error,
                                metadata: { organizationId, teamId },
                            });
                            nowSeeded = new Set(lockedBackfillIds);
                        }

                        const idsToBackfill = lockedBackfillIds.filter(
                            (id) => !nowSeeded.has(id),
                        );

                        if (idsToBackfill.length > 0) {
                            await this.generateKodyRulesUseCase.execute(
                                {
                                    teamId,
                                    months: 3,
                                    repositoriesIds: idsToBackfill,
                                },
                                organizationId,
                            );
                        }
                    }
                } finally {
                    await Promise.allSettled(
                        heldLocks.map((lock) => lock.release()),
                    );
                }
            }
        } catch (error) {
            this.logger.error({
                message: 'Error generating kody rules',
                context: KodyLearningCronProvider.name,
                error,
                metadata: {
                    params,
                    timestamp: new Date().toISOString(),
                },
            });
            return;
        }
    }
}
