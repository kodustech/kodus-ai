import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import {
    FindManyOptions,
    FindOneOptions,
    FindOptionsRelations,
    FindOptionsWhere,
    In,
    LessThan,
    Not,
    Repository,
    SelectQueryBuilder,
} from 'typeorm';

import { createLogger } from '@libs/core/log/logger';
import { AutomationStatus } from '@libs/automation/domain/automation/enum/automation-status';
import type { AutomationType } from '@libs/automation/domain/automation/enum/automation-type';
import {
    type LatestExecutionOptions,
    IAutomationExecutionRepository,
} from '@libs/automation/domain/automationExecution/contracts/automation-execution.repository';
import { AutomationExecutionEntity } from '@libs/automation/domain/automationExecution/entities/automation-execution.entity';
import { IAutomationExecution } from '@libs/automation/domain/automationExecution/interfaces/automation-execution.interface';
import {
    CheckRunRecord,
    UnconcludedCheckFilter,
} from '@libs/automation/domain/automationExecution/interfaces/check-run-record.interface';
import { OrganizationAndTeamData } from '@libs/core/infrastructure/config/types/general/organizationAndTeamData';
import {
    mapSimpleModelsToEntities,
    mapSimpleModelToEntity,
} from '@libs/core/infrastructure/repositories/mappers';
import { createNestedConditions } from '@libs/core/infrastructure/repositories/model/filters';

import { AutomationExecutionModel } from './schemas/automationExecution.model';
import { TeamAutomationModel } from './schemas/teamAutomation.model';

// A newer run on the same commit reuses the open GitHub check, and every
// Forgejo run on a commit posts under the same id, from any PR on that
// commit: that run owns the check now. A newer run still in progress on the
// same PR may be about to. `automation_execution` is the row being judged.
const NEWER_RUN_OWNS_CHECK = `EXISTS (
    SELECT 1 FROM automation_execution newer
    WHERE newer.team_automation_id = automation_execution.team_automation_id
      AND newer."repositoryId" = automation_execution."repositoryId"
      AND newer."createdAt" > automation_execution."createdAt"
      AND ((newer."pullRequestNumber" = automation_execution."pullRequestNumber"
            AND newer.status = :inProgress)
           OR newer."dataExecution"->'checkRun'->>'id' = automation_execution."dataExecution"->'checkRun'->>'id')
)`;

// The written dataExecution, with the stored `checkRun` laid over it when
// there is one.
const KEEP_STORED_CHECK_RUN = `CASE WHEN "dataExecution"->'checkRun' IS NULL
    THEN CAST(:dataExecutionWrite AS jsonb)
    ELSE CAST(:dataExecutionWrite AS jsonb) || jsonb_build_object('checkRun', "dataExecution"->'checkRun')
END`;

@Injectable()
export class AutomationExecutionRepository implements IAutomationExecutionRepository {
    private readonly logger = createLogger(AutomationExecutionRepository.name);

    constructor(
        @InjectRepository(AutomationExecutionModel)
        private readonly automationExecutionRepository: Repository<AutomationExecutionModel>,
    ) {}

    async create(
        automationExecution: IAutomationExecution,
    ): Promise<AutomationExecutionEntity> {
        try {
            const queryBuilder =
                this.automationExecutionRepository.createQueryBuilder(
                    'automationExecution',
                );

            const automationExecutionModel =
                this.automationExecutionRepository.create(automationExecution);

            const automationExecutionCreated = await queryBuilder
                .insert()
                .values(automationExecutionModel)
                .execute();

            if (automationExecutionCreated) {
                const findOneOptions: FindOneOptions<AutomationExecutionModel> =
                    {
                        where: {
                            uuid: automationExecutionCreated.identifiers[0]
                                .uuid,
                        },
                    };

                const selectedAutomationExecution =
                    await this.automationExecutionRepository.findOne(
                        findOneOptions,
                    );

                if (!selectedAutomationExecution) return undefined;

                return mapSimpleModelToEntity(
                    selectedAutomationExecution,
                    AutomationExecutionEntity,
                );
            }
        } catch (error) {
            this.logger.error({
                message: 'Failed to create automation execution',
                context: AutomationExecutionRepository.name,
                error,
            });
        }
    }

    async update(
        filter: Partial<IAutomationExecution>,
        data: Omit<
            Partial<IAutomationExecution>,
            'uuid' | 'createdAt' | 'updatedAt'
        >,
    ): Promise<AutomationExecutionEntity> {
        try {
            const conditions = this.getFilterConditions(filter);
            const { dataExecution, ...rest } = data;
            // Only mergeCheckRun writes `checkRun`; a dataExecution built from
            // an older copy of the row must not take it away.
            const keepsCheckRun =
                dataExecution !== null && typeof dataExecution === 'object';

            const updateResult = await this.automationExecutionRepository
                .createQueryBuilder()
                .update()
                .set(
                    keepsCheckRun
                        ? {
                              ...rest,
                              dataExecution: () => KEEP_STORED_CHECK_RUN,
                          }
                        : data,
                )
                .where(conditions)
                .setParameter(
                    'dataExecutionWrite',
                    keepsCheckRun ? JSON.stringify(dataExecution) : null,
                )
                .execute();

            if (updateResult.affected === 0) {
                this.logger.warn({
                    message: 'No automation execution found for update',
                    context: AutomationExecutionRepository.name,
                    metadata: { filter },
                });
                return null;
            }

            // 3. Fetch the updated entity to return it. This ensures you get the fresh data.
            const updatedEntity =
                await this.automationExecutionRepository.findOne({
                    where: conditions,
                });

            return mapSimpleModelToEntity(
                updatedEntity,
                AutomationExecutionEntity,
            );
        } catch (error) {
            this.logger.error({
                message: 'Failed to update automation execution',
                context: AutomationExecutionRepository.name,
                error,
                metadata: { filter },
            });
        }
    }

    async findStaleInProgress(
        cutoffDate: Date,
        limit = 100,
        options?: { excludeOrigins?: string[] },
    ): Promise<AutomationExecutionEntity[]> {
        try {
            const excludeOrigins = options?.excludeOrigins ?? [];
            const staleExecutions =
                await this.automationExecutionRepository.find({
                    where: {
                        status: AutomationStatus.IN_PROGRESS,
                        updatedAt: LessThan(cutoffDate),
                        ...(excludeOrigins.length && {
                            origin: Not(In(excludeOrigins)),
                        }),
                    },
                    order: { updatedAt: 'ASC' },
                    take: limit,
                });

            return mapSimpleModelsToEntities(
                staleExecutions,
                AutomationExecutionEntity,
            );
        } catch (error) {
            this.logger.error({
                message: 'Failed to find stale in-progress executions',
                context: AutomationExecutionRepository.name,
                error,
                metadata: { cutoffDate, limit },
            });
            return [];
        }
    }

    async touchInProgress(uuid: string): Promise<void> {
        // Scoped to IN_PROGRESS so a late beat can never touch a row that
        // already reached a terminal status.
        await this.automationExecutionRepository.update(
            { uuid, status: AutomationStatus.IN_PROGRESS },
            { updatedAt: new Date() },
        );
    }

    async findUnconcludedChecks(
        filter: UnconcludedCheckFilter,
    ): Promise<AutomationExecutionEntity[]> {
        const rows = await this.automationExecutionRepository
            .createQueryBuilder('automation_execution')
            .where('automation_execution.createdAt >= :createdAfter', {
                createdAfter: filter.createdAfter,
            })
            .andWhere('automation_execution.updatedAt < :settledBefore', {
                settledBefore: filter.settledBefore,
            })
            .andWhere('automation_execution.status IN (:...finished)', {
                finished: [
                    AutomationStatus.SUCCESS,
                    AutomationStatus.PARTIAL_ERROR,
                    AutomationStatus.ERROR,
                    AutomationStatus.SKIPPED,
                ],
            })
            .andWhere(
                `"automation_execution"."dataExecution"->'checkRun'->>'id' IS NOT NULL`,
            )
            .andWhere(
                `"automation_execution"."dataExecution"->'checkRun'->>'concludedAt' IS NULL`,
            )
            .andWhere(
                `COALESCE(("automation_execution"."dataExecution"->'checkRun'->>'sweepAttempts')::int, 0) < :maxAttempts`,
                { maxAttempts: filter.maxAttempts },
            )
            .andWhere(`NOT ${NEWER_RUN_OWNS_CHECK}`, {
                inProgress: AutomationStatus.IN_PROGRESS,
            })
            .orderBy('automation_execution.createdAt', 'ASC')
            .limit(filter.limit)
            .getMany();

        return mapSimpleModelsToEntities(rows, AutomationExecutionEntity);
    }

    async isCheckRunSuperseded(uuid: string): Promise<boolean> {
        const count = await this.automationExecutionRepository
            .createQueryBuilder('automation_execution')
            .where('automation_execution.uuid = :uuid', { uuid })
            .andWhere(NEWER_RUN_OWNS_CHECK, {
                inProgress: AutomationStatus.IN_PROGRESS,
            })
            .getCount();

        return count > 0;
    }

    async mergeCheckRun(
        uuid: string,
        patch: Partial<CheckRunRecord>,
    ): Promise<boolean> {
        // Raw SQL so `updatedAt` stays put: the heartbeat gate and the
        // watchdog's grace window both read it.
        const [updated] = await this.automationExecutionRepository.query(
            `UPDATE automation_execution
                SET "dataExecution" = jsonb_set(
                    COALESCE("dataExecution", '{}'::jsonb),
                    '{checkRun}',
                    COALESCE("dataExecution"->'checkRun', '{}'::jsonb) || $2::jsonb
                )
              WHERE uuid = $1
              RETURNING uuid`,
            [uuid, JSON.stringify(patch)],
        );

        return Array.isArray(updated) && updated.length > 0;
    }

    async delete(uuid: string): Promise<void> {
        try {
            await this.automationExecutionRepository.delete(uuid);
        } catch (error) {
            this.logger.error({
                message: 'Failed to delete automation execution',
                context: AutomationExecutionRepository.name,
                error,
                metadata: { uuid },
            });
        }
    }

    async findById(uuid: string): Promise<AutomationExecutionEntity> {
        try {
            const queryBuilder =
                this.automationExecutionRepository.createQueryBuilder(
                    'automationExecution',
                );

            const automationExecutionSelected = await queryBuilder
                .where('automationExecution.uuid = :uuid', { uuid })
                .getOne();

            return mapSimpleModelToEntity(
                automationExecutionSelected,
                AutomationExecutionEntity,
            );
        } catch (error) {
            this.logger.error({
                message: 'Failed to find automation execution by id',
                context: AutomationExecutionRepository.name,
                error,
                metadata: { uuid },
            });
        }
    }

    async find(
        filter?: Partial<IAutomationExecution>,
    ): Promise<AutomationExecutionEntity[]> {
        try {
            // Determine which relations to load based on the filter
            // Only load deep nested relations if the filter requires them
            const teamFilter = filter?.teamAutomation?.team;
            const relations: FindOptionsRelations<AutomationExecutionModel> = {
                teamAutomation: teamFilter
                    ? {
                          team: teamFilter.organization
                              ? { organization: true }
                              : true,
                      }
                    : true,
                codeReviewExecutions: true,
            };

            const findOneOptions: FindManyOptions<AutomationExecutionModel> = {
                where: filter as FindOptionsWhere<AutomationExecutionModel>,
                relations,
            };

            const automationModel =
                await this.automationExecutionRepository.find(findOneOptions);

            return mapSimpleModelsToEntities(
                automationModel,
                AutomationExecutionEntity,
            );
        } catch (error) {
            this.logger.error({
                message: 'Failed to find automation executions',
                context: AutomationExecutionRepository.name,
                error,
                metadata: { filter },
            });
        }
    }

    async findPullRequestExecutionsByOrganizationAndTeam(params: {
        automationType?: AutomationType;
        organizationAndTeamData: OrganizationAndTeamData;
        repositoryIds?: string[];
        repositoryName?: string;
        pullRequestNumber?: number;
        pullRequestTitle?: string;
        prFilters?: Array<{ number: number; repositoryId: string }>;
        status?: string;
        createdAtFrom?: string;
        createdAtTo?: string;
        skip?: number;
        // Keyset cursor: the (createdAt, uuid) of the last row of the previous
        // page. When supplied, pagination uses an indexed range scan instead of
        // OFFSET (which scans+discards `skip` rows and, under aggressive
        // author-policy filtering, made the enriched-PR loop walk ever-deeper
        // offsets — the source of the prod slowdown). `skip` stays for callers
        // that haven't migrated.
        cursor?: { createdAt: string | Date; uuid: string };
        take?: number;
        order?: 'ASC' | 'DESC';
        // Count over the filters instead of reading a page. A page never
        // counts: counting walks every execution that matches.
        countOnly?: boolean;
        // From an earlier call for the SAME organization and team in this
        // request (see the result). Trusted as given: only pass back what
        // this method returned.
        teamAutomationIds?: string[];
    }): Promise<{
        data: AutomationExecutionEntity[];
        total: number;
        // Distinct PRs (repo + number) matching the same filters — the count the
        // dashboard header wants ("N pull requests"), vs `total` which counts
        // executions (a PR reviewed 5× is 5 there, 1 here). Only computed with
        // `countOnly`. Reflects the DB-level filters (status/date/repo/
        // number/title); the Mongo-side suggestion/author filters are applied
        // later in the use-case, so callers must not present this as exact when
        // those are active.
        distinctPrTotal: number;
        // The team automations the query was scoped to. Hand it back on the
        // next batch of the same request to skip resolving them again.
        teamAutomationIds?: string[];
    }> {
        const {
            organizationAndTeamData,
            repositoryIds,
            repositoryName,
            pullRequestNumber,
            pullRequestTitle: _pullRequestTitle,
            prFilters,
            status,
            createdAtFrom,
            createdAtTo,
            skip = 0,
            cursor,
            take = 30,
            order = 'DESC',
            countOnly = false,
        } = params;

        try {
            const scoped = await this.pullRequestExecutionsOfTeam(
                organizationAndTeamData,
                params.teamAutomationIds,
                params.automationType,
            );
            if (!scoped) {
                return { data: [], total: 0, distinctPrTotal: 0 };
            }
            const { queryBuilder, teamAutomationIds } = scoped;

            // EXISTS filter instead of INNER JOIN on codeReviewExecutions.
            // The join was 1:N and forced TypeORM to wrap the query in a
            // DISTINCT ON (uuid, createdAt) for pagination — cartesian product
            // of executions × reviews. Callers only use the filter semantics
            // ("execution has at least one review"); they load reviews
            // separately via codeReviewMap (see GetEnrichedPullRequestsUseCase).
            queryBuilder
                .select([
                    'automation_execution.uuid',
                    'automation_execution.createdAt',
                    'automation_execution.updatedAt',
                    'automation_execution.status',
                    'automation_execution.errorMessage',
                    'automation_execution.origin',
                    'automation_execution.pullRequestNumber',
                    'automation_execution.repositoryId',
                    // TypeORM property-path syntax (not raw SQL) so the
                    // jsonb value hydrates onto the entity's
                    // `dataExecution` field. The previous quoted form
                    // (`"automation_execution"."dataExecution"`) was raw
                    // SQL — TypeORM included the column in the query
                    // result but didn't map it back to the entity, so
                    // `execution.dataExecution` came through as
                    // undefined even though the row had it. The bug
                    // hid until something tried to read a nested field
                    // (review fidelity warnings in the admin
                    // dashboard) and got `null` for every row.
                    'automation_execution.dataExecution',
                    'teamAutomation.uuid',
                    'team.name',
                ])
                .innerJoin(
                    'automation_execution.teamAutomation',
                    'teamAutomation',
                )
                // Joined for the two columns selected above. The organization
                // is not joined: the automations were resolved under it.
                .innerJoin('teamAutomation.team', 'team')
                .andWhere('team.uuid = :teamId', {
                    teamId: organizationAndTeamData.teamId,
                })
                .andWhere(
                    'EXISTS (SELECT 1 FROM "code_review_execution" "cre" WHERE "cre"."automation_execution_id" = "automation_execution"."uuid")',
                );

            if (repositoryIds?.length) {
                if (repositoryIds.length === 1) {
                    queryBuilder.andWhere(
                        'automation_execution.repositoryId = :repositoryId',
                        { repositoryId: repositoryIds[0] },
                    );
                } else {
                    queryBuilder.andWhere(
                        'automation_execution.repositoryId IN (:...repositoryIds)',
                        { repositoryIds },
                    );
                }
            }

            if (pullRequestNumber !== undefined) {
                queryBuilder.andWhere(
                    'automation_execution.pullRequestNumber = :pullRequestNumber',
                    { pullRequestNumber },
                );
            }

            if (status) {
                queryBuilder.andWhere('automation_execution.status = :status', {
                    status,
                });
            }

            if (createdAtFrom) {
                queryBuilder.andWhere(
                    'automation_execution.createdAt >= :createdAtFrom',
                    { createdAtFrom },
                );
            }

            if (createdAtTo) {
                queryBuilder.andWhere(
                    'automation_execution.createdAt <= :createdAtTo',
                    { createdAtTo },
                );
            }

            if (repositoryName) {
                queryBuilder.andWhere(
                    // Quoted: TypeORM only rewrites `alias.property` followed
                    // by a space, `=`, `)` or `,`. Before `->` it passed the
                    // bare name through and Postgres folded it to
                    // `dataexecution`, a column that does not exist.
                    `"automation_execution"."dataExecution"->'repository'->>'name' = :repositoryName`,
                    { repositoryName },
                );
            }

            if (prFilters?.length) {
                // The pull requests are resolved to their executions first,
                // through the (team, repository, number) index, and the list
                // then reads those executions by primary key.
                //
                // It used to be one `(number = … AND repository = …)` per pull
                // request, OR-ed: two parameters each, tens of milliseconds to
                // plan at a few thousand keys, and no upper bound — a title
                // search for a common word matches thousands of pull requests.
                // The keys travel as two arrays instead. The subquery is an
                // ARRAY(...) on purpose: it runs once, before the list, so the
                // planner cannot fold it into a join and fall back to walking
                // the team's history comparing every row against every key.
                queryBuilder.andWhere(
                    `"automation_execution"."uuid" = ANY (ARRAY(
                        SELECT "pr_key_execution"."uuid"
                        FROM unnest(
                            CAST(:prKeyRepositoryIds AS varchar[]),
                            CAST(:prKeyNumbers AS int[])
                        ) AS "pr_key"("repository_id", "number")
                        INNER JOIN "automation_execution" "pr_key_execution"
                            ON "pr_key_execution"."repositoryId" = "pr_key"."repository_id"
                           AND "pr_key_execution"."pullRequestNumber" = "pr_key"."number"
                        WHERE "pr_key_execution"."team_automation_id" = ANY (CAST(:prKeyTeamAutomationIds AS uuid[]))
                    ))`,
                    {
                        prKeyRepositoryIds: prFilters.map((pr) =>
                            String(pr.repositoryId),
                        ),
                        prKeyNumbers: prFilters.map((pr) => pr.number),
                        prKeyTeamAutomationIds: teamAutomationIds,
                    },
                );
            }

            if (cursor) {
                // Rows strictly after the cursor, expressed as a row-value
                // (tuple) comparison so PostgreSQL can start the index scan AT
                // the cursor. The earlier OR form
                //   createdAt <cmp> :c OR (createdAt = :c AND uuid > :u)
                // is NOT sargable on the (createdAt) index: the planner scanned
                // from the newest row and filter-discarded every row newer than
                // the cursor (EXPLAIN showed `Rows Removed by Filter` growing
                // with cursor depth — the same over-scan the keyset was meant to
                // kill). A tuple comparison `(createdAt, uuid) <cmp> (:c, :u)` is
                // a proper range bound (Rows Removed drops to ~page size), but it
                // requires the uuid tiebreaker to share createdAt's sort
                // direction — see the matching addOrderBy(order) below.
                const cmp = order === 'DESC' ? '<' : '>';
                queryBuilder.andWhere(
                    `(automation_execution.createdAt, automation_execution.uuid) ${cmp} (:cursorCreatedAt, :cursorUuid)`,
                    {
                        cursorCreatedAt: cursor.createdAt,
                        cursorUuid: cursor.uuid,
                    },
                );
            }

            if (countOnly) {
                // COUNT(*) instead of TypeORM's getCount() (COUNT(DISTINCT uuid)).
                // The join chain automation_execution -> teamAutomation -> team
                // -> organization is ManyToOne at every hop and the review
                // filter is an EXISTS semi-join, so there is no row fan-out:
                // COUNT(*) === COUNT(DISTINCT uuid). The DISTINCT variant sorted
                // the whole filtered set to disk (~28GB of temp files in prod).
                // The distinct-PR count keys on (repositoryId, pullRequestNumber)
                // — both cast to text and concatenated so DISTINCT hashes a
                // single scalar (cheap HashAggregate, not a full-row sort).
                const countRow = await queryBuilder
                    .clone()
                    .select('COUNT(*)', 'cnt')
                    .addSelect(
                        // Raw SQL: TypeORM does NOT rewrite `alias.property` inside
                        // addSelect (unlike where/orderBy), so the camelCase
                        // columns must be quoted explicitly — otherwise Postgres
                        // folds them to lowercase (repositoryid) and errors.
                        `COUNT(DISTINCT (automation_execution."repositoryId"::text || '_' || automation_execution."pullRequestNumber"::text))`,
                        'prCnt',
                    )
                    .getRawOne<{ cnt: string; prCnt: string }>();

                return {
                    data: [],
                    total: Number(countRow?.cnt ?? 0),
                    distinctPrTotal: Number(countRow?.prCnt ?? 0),
                };
            }

            const executions = await queryBuilder
                .orderBy('automation_execution.createdAt', order)
                // Deterministic tiebreaker in the SAME direction as createdAt so
                // the keyset tuple predicate above stays a sargable range bound
                // (a mixed direction would force a filter scan). Only reorders
                // rows sharing an identical microsecond createdAt — effectively
                // never — so the emitted page order is unchanged in practice.
                .addOrderBy('automation_execution.uuid', order)
                // offset/limit instead of skip/take. skip/take makes TypeORM wrap
                // the query in SELECT DISTINCT "distinctAlias" (...) to paginate
                // safely across to-many joins. There are none here (all ManyToOne
                // + EXISTS), so that wrapper only added a full-set sort that
                // spilled ~52GB of temp files. Raw offset/limit returns the
                // identical rows without the DISTINCT pass. When a keyset cursor
                // is supplied the WHERE above already positions the page, so the
                // offset is skipped entirely (indexed range scan, no over-scan).
                .offset(cursor ? 0 : skip)
                .limit(take)
                .getMany();

            const mapped =
                (mapSimpleModelsToEntities(
                    executions,
                    AutomationExecutionEntity,
                ) as AutomationExecutionEntity[]) ?? [];

            return {
                data: mapped,
                total: 0,
                distinctPrTotal: 0,
                teamAutomationIds,
            };
        } catch (error) {
            this.logger.error({
                message:
                    'Failed to find pull request executions by organization',
                context: AutomationExecutionRepository.name,
                error,
                metadata: { params },
            });
            // A count that failed is unknown, not zero.
            if (countOnly) {
                throw error;
            }
            return { data: [], total: 0, distinctPrTotal: 0 };
        }
    }

    // Distinct PRs that are "Awaiting review": the screen is driven by
    // automation_execution (a PR only appears if Kody has an execution for it),
    // and awaiting = the PRs Kody was triggered on but SKIPPED and never
    // actually reviewed. A PR qualifies when ALL of its executions have
    // status='skipped' — i.e. it has a skipped execution (no license, BYOK
    // missing, manual/auto-pause cadence, ignored user, centralized config)
    // and NO non-skipped execution (never success/error/partial_error). If any
    // execution eventually reviewed it, it's no longer awaiting.
    async getAwaitingReviewPullRequestKeys(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repositoryIds?: string[];
        createdAtFrom?: Date | string;
    }): Promise<Array<{ repositoryId: string; pullRequestNumber: number }>> {
        const { organizationAndTeamData, repositoryIds, createdAtFrom } =
            params;

        try {
            const scoped = await this.pullRequestExecutionsOfTeam(
                organizationAndTeamData,
            );
            if (!scoped) {
                return [];
            }

            const queryBuilder = scoped.queryBuilder
                .select('automation_execution.repositoryId', 'repositoryId')
                .addSelect(
                    'automation_execution.pullRequestNumber',
                    'pullRequestNumber',
                )
                .groupBy('automation_execution.repositoryId')
                .addGroupBy('automation_execution.pullRequestNumber')
                // Skipped-only: the PR has no execution that ran a review. If
                // bool_or(status <> 'skipped') is false, every execution for
                // this PR was skipped → it's still waiting for its first review.
                .having(
                    "bool_or(automation_execution.status <> 'skipped') = false",
                );

            if (repositoryIds?.length) {
                queryBuilder.andWhere(
                    'automation_execution.repositoryId IN (:...repositoryIds)',
                    { repositoryIds },
                );
            }

            if (createdAtFrom) {
                queryBuilder.andWhere(
                    'automation_execution.createdAt >= :createdAtFrom',
                    { createdAtFrom },
                );
            }

            const rows = await queryBuilder.getRawMany();
            return rows.map((row) => ({
                repositoryId: String(row.repositoryId),
                pullRequestNumber: Number(row.pullRequestNumber),
            }));
        } catch (error) {
            this.logger.error({
                message: 'Failed to get awaiting-review pull request keys',
                context: AutomationExecutionRepository.name,
                error,
                metadata: { params },
            });
            // Not an empty list: "none" and "could not ask" are different
            // answers, and the caller decides what a failure means.
            throw error;
        }
    }

    async findStandingApprovalDecisions(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        pullRequests: Array<{
            repositoryId: string;
            pullRequestNumber: number;
        }>;
        teamAutomationIds?: string[];
    }): Promise<
        Array<{
            repositoryId: string;
            pullRequestNumber: number;
            approvalRecheck?: Record<string, any>;
            approvalDecision?: Record<string, any>;
        }>
    > {
        const { organizationAndTeamData, pullRequests } = params;
        if (!pullRequests.length) return [];
        try {
            const scoped = await this.pullRequestExecutionsOfTeam(
                organizationAndTeamData,
                params.teamAutomationIds,
            );
            if (!scoped) return [];

            const repositoryIds = [
                ...new Set(pullRequests.map((pr) => pr.repositoryId)),
            ];
            const pullRequestNumbers = [
                ...new Set(pullRequests.map((pr) => pr.pullRequestNumber)),
            ];
            // One row per PR: the newest run that finished and stored a
            // decision. Only the two decision objects leave the database, not
            // the run's whole data.
            const rows = await scoped.queryBuilder
                .select('automation_execution.repositoryId', 'repositoryId')
                .addSelect(
                    'automation_execution.pullRequestNumber',
                    'pullRequestNumber',
                )
                .addSelect(
                    `"automation_execution"."dataExecution"->'approvalRecheck'`,
                    'approvalRecheck',
                )
                .addSelect(
                    `"automation_execution"."dataExecution"->'approvalDecision'`,
                    'approvalDecision',
                )
                .distinctOn([
                    'automation_execution.repositoryId',
                    'automation_execution.pullRequestNumber',
                ])
                .andWhere(
                    'automation_execution.repositoryId IN (:...repositoryIds)',
                    {
                        repositoryIds,
                    },
                )
                .andWhere(
                    'automation_execution.pullRequestNumber IN (:...pullRequestNumbers)',
                    { pullRequestNumbers },
                )
                .andWhere('automation_execution.status NOT IN (:...running)', {
                    running: [
                        AutomationStatus.PENDING,
                        AutomationStatus.IN_PROGRESS,
                    ],
                })
                .andWhere(
                    `(jsonb_typeof("automation_execution"."dataExecution"->'approvalRecheck') = 'object'
                        OR jsonb_typeof("automation_execution"."dataExecution"->'approvalDecision') = 'object')`,
                )
                .orderBy('automation_execution.repositoryId')
                .addOrderBy('automation_execution.pullRequestNumber')
                .addOrderBy('automation_execution.createdAt', 'DESC')
                .addOrderBy('automation_execution.uuid', 'DESC')
                .getRawMany();

            // The two id lists are a cross product: keep the pairs asked for.
            const asked = new Set(
                pullRequests.map(
                    (pr) => `${pr.repositoryId}_${pr.pullRequestNumber}`,
                ),
            );
            return rows
                .filter((row) =>
                    asked.has(`${row.repositoryId}_${row.pullRequestNumber}`),
                )
                .map((row) => ({
                    repositoryId: String(row.repositoryId),
                    pullRequestNumber: Number(row.pullRequestNumber),
                    ...(row.approvalRecheck && {
                        approvalRecheck: row.approvalRecheck,
                    }),
                    ...(row.approvalDecision && {
                        approvalDecision: row.approvalDecision,
                    }),
                }));
        } catch (error) {
            this.logger.error({
                message: 'Failed to find standing approval decisions',
                context: AutomationExecutionRepository.name,
                error,
                metadata: { organizationAndTeamData },
            });
            // The caller decides what "could not ask" means.
            throw error;
        }
    }

    // Distinct reviewed PRs (one row per repo+PR) with whether any of that PR's
    // executions errored. Powers the segment facet counts (All / Errored) and
    // the reviewed-key set the Awaiting facet subtracts from. GROUP BY collapses
    // the per-execution rows so counts are per-PR, not per-execution.
    async getDistinctReviewedPullRequestKeys(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repositoryIds?: string[];
        createdAtFrom?: Date | string;
    }): Promise<
        Array<{
            repositoryId: string;
            pullRequestNumber: number;
            hasError: boolean;
        }>
    > {
        const { organizationAndTeamData, repositoryIds, createdAtFrom } =
            params;

        try {
            const scoped = await this.pullRequestExecutionsOfTeam(
                organizationAndTeamData,
            );
            if (!scoped) {
                return [];
            }

            const queryBuilder = scoped.queryBuilder
                .select('automation_execution.repositoryId', 'repositoryId')
                .addSelect(
                    'automation_execution.pullRequestNumber',
                    'pullRequestNumber',
                )
                .addSelect(
                    "bool_or(automation_execution.status IN ('error','partial_error'))",
                    'hasError',
                )
                .andWhere(
                    'EXISTS (SELECT 1 FROM "code_review_execution" "cre" WHERE "cre"."automation_execution_id" = "automation_execution"."uuid")',
                )
                .groupBy('automation_execution.repositoryId')
                .addGroupBy('automation_execution.pullRequestNumber');

            if (repositoryIds?.length) {
                queryBuilder.andWhere(
                    'automation_execution.repositoryId IN (:...repositoryIds)',
                    { repositoryIds },
                );
            }

            // Optional lower bound on execution time — powers the daily digest
            // (today's reviewed PRs) without loading raw executions into memory.
            if (createdAtFrom) {
                queryBuilder.andWhere(
                    'automation_execution.createdAt >= :createdAtFrom',
                    { createdAtFrom },
                );
            }

            const rows = await queryBuilder.getRawMany();
            return rows.map((row) => ({
                repositoryId: String(row.repositoryId),
                pullRequestNumber: Number(row.pullRequestNumber),
                hasError:
                    row.hasError === true ||
                    row.hasError === 'true' ||
                    row.hasError === 't',
            }));
        } catch (error) {
            this.logger.error({
                message: 'Failed to get distinct reviewed pull request keys',
                context: AutomationExecutionRepository.name,
                error,
                metadata: { params },
            });
            throw error;
        }
    }

    async findCliReviewExecutionsByOrganization(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repositoryId?: string;
        userEmail?: string;
        since?: Date;
        skip?: number;
        take?: number;
        order?: 'ASC' | 'DESC';
        includeTotal?: boolean;
    }): Promise<{ data: AutomationExecutionEntity[]; total: number }> {
        const {
            organizationAndTeamData,
            repositoryId,
            userEmail,
            since,
            skip = 0,
            take = 30,
            order = 'DESC',
            includeTotal = true,
        } = params;

        const { organizationId, teamId } = organizationAndTeamData ?? {};

        if (!organizationId) {
            return { data: [], total: 0 };
        }

        try {
            const queryBuilder =
                this.automationExecutionRepository.createQueryBuilder(
                    'automation_execution',
                );

            // LEFT JOIN: CLI reviews may be created without a teamAutomation
            // (the use case spreads it conditionally), so an INNER JOIN would
            // silently drop those rows. We scope by organization through
            // dataExecution.organizationAndTeamData.organizationId for rows
            // without a teamAutomation, and through team.organization.uuid
            // for the joined ones.
            queryBuilder
                .select([
                    'automation_execution.uuid',
                    'automation_execution.createdAt',
                    'automation_execution.updatedAt',
                    'automation_execution.status',
                    'automation_execution.errorMessage',
                    'automation_execution.origin',
                    'automation_execution.repositoryId',
                    'automation_execution.dataExecution',
                    'teamAutomation.uuid',
                    'team.uuid',
                    'team.name',
                ])
                .leftJoin(
                    'automation_execution.teamAutomation',
                    'teamAutomation',
                )
                .leftJoin('teamAutomation.team', 'team')
                .leftJoin('team.organization', 'organization')
                .where('automation_execution.origin = :origin', {
                    origin: 'cli',
                })
                .andWhere(
                    `(organization.uuid = :organizationId
                     OR "automation_execution"."dataExecution"->'organizationAndTeamData'->>'organizationId' = :organizationId::text)`,
                    { organizationId },
                );

            if (teamId) {
                queryBuilder.andWhere(
                    `(team.uuid = :teamId
                     OR "automation_execution"."dataExecution"->'organizationAndTeamData'->>'teamId' = :teamId::text)`,
                    { teamId },
                );
            }

            if (repositoryId) {
                queryBuilder.andWhere(
                    'automation_execution.repositoryId = :repositoryId',
                    { repositoryId },
                );
            }

            if (userEmail) {
                queryBuilder.andWhere(
                    `"automation_execution"."dataExecution"->>'userEmail' = :userEmail`,
                    { userEmail },
                );
            }

            if (since) {
                queryBuilder.andWhere(
                    'automation_execution.createdAt >= :since',
                    { since },
                );
            }

            // Keep ordering and pagination off the optional COUNT query.
            const executions = await queryBuilder
                .clone()
                .orderBy('automation_execution.createdAt', order)
                // Deterministic tiebreaker, mirroring the ordering the previous
                // DISTINCT-pagination wrapper produced (createdAt, uuid).
                .addOrderBy('automation_execution.uuid', 'ASC')
                // offset/limit instead of skip/take: only ManyToOne (LEFT) joins
                // are present, so TypeORM's DISTINCT pagination wrapper is
                // unnecessary and its full-set sort spilled to disk. Raw
                // offset/limit returns the identical rows.
                .offset(skip)
                .limit(take)
                .getMany();

            let total = 0;
            // A short page proves the exact total, except an empty page
            // beyond the first (the offset may overshoot the last row).
            if (
                includeTotal &&
                take > 0 &&
                executions.length < take &&
                (skip === 0 || executions.length > 0)
            ) {
                total = skip + executions.length;
            } else if (includeTotal) {
                // COUNT(*) instead of getCount()'s COUNT(DISTINCT uuid). The
                // teamAutomation/team/organization joins are LEFT JOINs onto
                // ManyToOne relations, so each automation_execution still yields
                // exactly one row (one match or null) — no fan-out, so
                // COUNT(*) === COUNT(DISTINCT uuid) without the disk-spilling sort.
                const countRow = await queryBuilder
                    .select('COUNT(*)', 'cnt')
                    .getRawOne<{ cnt: string }>();
                total = Number(countRow?.cnt ?? 0);
            }

            const mapped =
                (mapSimpleModelsToEntities(
                    executions,
                    AutomationExecutionEntity,
                ) as AutomationExecutionEntity[]) ?? [];

            return { data: mapped, total };
        } catch (error) {
            this.logger.error({
                message: 'Failed to find CLI review executions by organization',
                context: AutomationExecutionRepository.name,
                error,
                metadata: { params },
            });
            return { data: [], total: 0 };
        }
    }

    async findLatestExecutionByFilters(
        filters?: Partial<any>,
        options?: LatestExecutionOptions,
    ): Promise<AutomationExecutionEntity | null> {
        try {
            const queryBuilder =
                this.automationExecutionRepository.createQueryBuilder(
                    'automation_execution',
                );

            let result: AutomationExecutionModel | null = null;

            if (options?.ignoreVerifiedNoChange)
                queryBuilder.andWhere(
                    `NOT (automation_execution.status='skipped' AND COALESCE(automation_execution."dataExecution"->>'unchangedReviewedHead','false')='true')`,
                );
            if (options?.repositoryInstance) {
                // Unknown historical identities still supersede an older clean
                // run, but never establish readiness on their own.
                queryBuilder.andWhere(
                    `(automation_execution."dataExecution"->>'providerHost' IS NULL OR
                    (automation_execution."dataExecution"->>'platformType' = :instancePlatform AND
                     automation_execution."dataExecution"->>'providerHost' = :instanceHost))`,
                    {
                        instancePlatform: options.repositoryInstance.platform,
                        instanceHost: options.repositoryInstance.host,
                    },
                );
            }
            if (filters) {
                Object.keys(filters).forEach((key) => {
                    const value =
                        typeof filters[key] === 'object' && filters[key]?.uuid
                            ? filters[key].uuid
                            : filters[key];

                    queryBuilder.andWhere(
                        Array.isArray(value)
                            ? `automation_execution.${key} IN (:...${key})`
                            : `automation_execution.${key} = :${key}`,
                        { [key]: value },
                    );
                });

                result = await queryBuilder
                    .orderBy('automation_execution.createdAt', 'DESC')
                    .getOne();
            }

            return mapSimpleModelToEntity(result, AutomationExecutionEntity);
        } catch (error) {
            this.logger.error({
                message: 'Failed to find latest execution by filters',
                context: AutomationExecutionRepository.name,
                error,
                metadata: { filters },
            });
            if (options?.rethrow) throw error;
        }
    }

    async findPreviousPullRequestExecution(params: {
        teamAutomationId: string;
        repositoryId: string;
        pullRequestNumber: number;
        excludeUuid: string;
        before?: Date;
    }): Promise<AutomationExecutionEntity | null> {
        const queryBuilder = this.automationExecutionRepository
            .createQueryBuilder('automation_execution')
            .where(
                'automation_execution.team_automation_id = :teamAutomationId',
                { teamAutomationId: params.teamAutomationId },
            )
            .andWhere('automation_execution.repositoryId = :repositoryId', {
                repositoryId: params.repositoryId,
            })
            .andWhere(
                'automation_execution.pullRequestNumber = :pullRequestNumber',
                { pullRequestNumber: params.pullRequestNumber },
            )
            .andWhere('automation_execution.uuid != :excludeUuid', {
                excludeUuid: params.excludeUuid,
            });
        if (params.before) {
            queryBuilder.andWhere('automation_execution.createdAt < :before', {
                before: params.before,
            });
        }
        const result = await queryBuilder
            .orderBy('automation_execution.createdAt', 'DESC')
            .getOne();
        return mapSimpleModelToEntity(result, AutomationExecutionEntity);
    }

    async hasPullRequestExecutionWithDataKey(params: {
        teamAutomationId: string;
        repositoryId: string;
        pullRequestNumber: number;
        key: string;
    }): Promise<boolean> {
        return this.automationExecutionRepository
            .createQueryBuilder('automation_execution')
            .where(
                'automation_execution.team_automation_id = :teamAutomationId',
                { teamAutomationId: params.teamAutomationId },
            )
            .andWhere('automation_execution.repositoryId = :repositoryId', {
                repositoryId: params.repositoryId,
            })
            .andWhere(
                'automation_execution.pullRequestNumber = :pullRequestNumber',
                { pullRequestNumber: params.pullRequestNumber },
            )
            .andWhere(
                `"automation_execution"."dataExecution"->>:key IS NOT NULL`,
                { key: params.key },
            )
            .getExists();
    }

    async hasPullRequestExecutionWithDataValue(params: {
        teamAutomationId: string;
        repositoryId: string;
        pullRequestNumber: number;
        key: string;
        value: string;
    }): Promise<boolean> {
        return this.automationExecutionRepository
            .createQueryBuilder('automation_execution')
            .where(
                'automation_execution.team_automation_id = :teamAutomationId',
                { teamAutomationId: params.teamAutomationId },
            )
            .andWhere('automation_execution.repositoryId = :repositoryId', {
                repositoryId: params.repositoryId,
            })
            .andWhere(
                'automation_execution.pullRequestNumber = :pullRequestNumber',
                { pullRequestNumber: params.pullRequestNumber },
            )
            .andWhere(
                `"automation_execution"."dataExecution"->>:key = :value`,
                { key: params.key, value: params.value },
            )
            .getExists();
    }

    async findByPeriodAndTeamAutomationId(
        startDate: Date,
        endDate: Date,
        teamAutomationId: string,
        status?: string | string[],
    ): Promise<AutomationExecutionEntity[]> {
        try {
            const queryBuilder =
                this.automationExecutionRepository.createQueryBuilder(
                    'automation_execution',
                );
            queryBuilder.where(
                'automation_execution.createdAt BETWEEN :startDate AND :endDate',
                { startDate, endDate },
            );
            queryBuilder.andWhere(
                'automation_execution.team_automation_id = :teamAutomationId',
                { teamAutomationId },
            );

            if (status) {
                if (Array.isArray(status)) {
                    queryBuilder.andWhere(
                        'automation_execution.status IN (:...statuses)',
                        {
                            statuses: status,
                        },
                    );
                } else {
                    queryBuilder.andWhere(
                        'automation_execution.status = :status',
                        {
                            status,
                        },
                    );
                }
            }

            const result = await queryBuilder.getMany();
            return mapSimpleModelsToEntities(result, AutomationExecutionEntity);
        } catch (error) {
            this.logger.error({
                message:
                    'Failed to find automation executions by period and team automation id',
                context: AutomationExecutionRepository.name,
                error,
                metadata: { startDate, endDate, teamAutomationId, status },
            });
        }
    }

    async findEligiblePullRequestRefsForApprovalByPeriodAndTeamAutomationId(
        startDate: Date,
        endDate: Date,
        teamAutomationId: string,
    ): Promise<
        Array<{
            repositoryId: string;
            pullRequestNumber: number;
            mayAllowNoComments: boolean;
            /** A run in the window recorded an approval of Kody's own (#3101). */
            kodyApproved: boolean;
        }>
    > {
        try {
            const queryBuilder =
                this.automationExecutionRepository.createQueryBuilder(
                    'success',
                );

            const successRepositoryExpr = '"success"."repositoryId"';
            const successPullRequestExpr = '"success"."pullRequestNumber"';

            const inProgressRepositoryExpr = '"in_progress"."repositoryId"';
            const inProgressPullRequestExpr =
                '"in_progress"."pullRequestNumber"';

            const inProgressSubquery = queryBuilder
                .subQuery()
                .select('1')
                .from(AutomationExecutionModel, 'in_progress')
                .where('in_progress.team_automation_id = :teamAutomationId')
                .andWhere('in_progress.status = :inProgressStatus')
                .andWhere(`${inProgressRepositoryExpr} IS NOT NULL`)
                .andWhere(`${inProgressPullRequestExpr} IS NOT NULL`)
                .andWhere(
                    `${inProgressRepositoryExpr} = ${successRepositoryExpr}`,
                )
                .andWhere(
                    `${inProgressPullRequestExpr} = ${successPullRequestExpr}`,
                )
                .getQuery();

            const result = await queryBuilder
                .select(successRepositoryExpr, 'repositoryId')
                .addSelect(successPullRequestExpr, 'pullRequestNumber')
                .addSelect(
                    `BOOL_OR(("success"."dataExecution"->'approvalDecision'->>'kind') IN (:...allowNoCommentKinds))`,
                    'mayAllowNoComments',
                )
                .addSelect(
                    `BOOL_OR(("success"."dataExecution"->'kodyApproved') IS NOT NULL OR ("success"."dataExecution"->'approvalDecision'->>'kind') = 'approve' OR ("success"."dataExecution"->'approvalDecision'->>'alreadyApproved') = 'true' OR ("success"."dataExecution"->'approvalRecheck'->>'kind') = 'approve' OR ("success"."dataExecution"->'approvalRecheck'->'lastApproved') IS NOT NULL)`,
                    'kodyApproved',
                )
                .where('success.createdAt BETWEEN :startDate AND :endDate')
                .andWhere('success.team_automation_id = :teamAutomationId')
                .andWhere('success.status IN (:...reviewStatuses)')
                .andWhere(`${successRepositoryExpr} IS NOT NULL`)
                .andWhere(`${successPullRequestExpr} IS NOT NULL`)
                .andWhere(`NOT EXISTS (${inProgressSubquery})`)
                .groupBy(successRepositoryExpr)
                .addGroupBy(successPullRequestExpr)
                .setParameters({
                    startDate,
                    endDate,
                    teamAutomationId,
                    reviewStatuses: [
                        AutomationStatus.SUCCESS,
                        AutomationStatus.PARTIAL_ERROR,
                    ],
                    inProgressStatus: AutomationStatus.IN_PROGRESS,
                    allowNoCommentKinds: ['approve', 'hold', 'out-of-scope'],
                })
                .getRawMany<{
                    repositoryId: string;
                    pullRequestNumber: number | string;
                    mayAllowNoComments: boolean | null;
                    kodyApproved: boolean | null;
                }>();

            return (result ?? [])
                .map((item) => ({
                    repositoryId: item.repositoryId,
                    pullRequestNumber: Number(item.pullRequestNumber),
                    mayAllowNoComments: item.mayAllowNoComments === true,
                    kodyApproved: item.kodyApproved === true,
                }))
                .filter(
                    (item) =>
                        !!item.repositoryId &&
                        Number.isInteger(item.pullRequestNumber),
                );
        } catch (error) {
            this.logger.error({
                message:
                    'Failed to find eligible pull request refs for approval by period and team automation id',
                context: AutomationExecutionRepository.name,
                error,
                metadata: { startDate, endDate, teamAutomationId },
            });
            return [];
        }
    }

    /**
     * The team's automations that own at least one pull request execution —
     * in practice the single code review automation.
     *
     * The pull request queries used to reach the team only through joins
     * (execution → team automation → team → organization). The planner cannot
     * turn a join into a constant, so it never knew which executions belong to
     * the team until it had read them: a page ordered by date walked the
     * global `createdAt` index and threw away every other team's rows (a team
     * with old reviews scanned most of the table for 30 rows), and any filter
     * made it read the team's whole history and sort it.
     *
     * Resolving the ids first lets those queries filter
     * `automation_execution.team_automation_id` directly, which is what the
     * team-leading indexes need. The organization is checked here, so a team
     * id from another organization still resolves to nothing.
     */
    private async findPullRequestTeamAutomationIds(
        organizationId: string | undefined,
        teamId: string | undefined,
        automationType?: AutomationType,
    ): Promise<string[]> {
        if (!organizationId || !teamId) {
            return [];
        }

        const query = this.automationExecutionRepository.manager
            .createQueryBuilder(TeamAutomationModel, 'teamAutomation')
            .select('teamAutomation.uuid', 'uuid')
            .innerJoin('teamAutomation.team', 'team')
            .innerJoin('team.organization', 'organization')
            .where('team.uuid = :teamId', { teamId })
            .andWhere('organization.uuid = :organizationId', { organizationId })
            .andWhere(
                'EXISTS (SELECT 1 FROM "automation_execution" "pr_execution" WHERE "pr_execution"."team_automation_id" = "teamAutomation"."uuid" AND "pr_execution"."pullRequestNumber" IS NOT NULL AND "pr_execution"."repositoryId" IS NOT NULL)',
            );
        if (automationType) {
            query
                .innerJoin('teamAutomation.automation', 'automation')
                .andWhere('automation.automationType = :automationType', {
                    automationType,
                });
        }
        const rows = await query.getRawMany<{ uuid: string }>();

        return rows.map((row) => row.uuid);
    }

    /**
     * The query every pull request read starts from: the team's executions
     * that belong to a pull request, filtered by `team_automation_id` alone.
     * Null when the team has no such automation — there is nothing to query.
     *
     * No join to the team or the organization is needed to scope it: the
     * automations were resolved under both (findPullRequestTeamAutomationIds).
     * Callers add to it with `andWhere`; a `where` would drop the scope.
     *
     * A single id needs no special case. Postgres reads a one-element IN as
     * an equality, so the usual single automation still gets the rows of
     * `(team_automation_id, createdAt, uuid)` in the order the list wants and
     * a page stops after reading a page. With several ids the planner sorts.
     *
     * `knownTeamAutomationIds` skips the resolution and is trusted as given.
     */
    private async pullRequestExecutionsOfTeam(
        organizationAndTeamData: OrganizationAndTeamData | undefined,
        knownTeamAutomationIds?: string[],
        automationType?: AutomationType,
    ): Promise<{
        queryBuilder: SelectQueryBuilder<AutomationExecutionModel>;
        teamAutomationIds: string[];
    } | null> {
        const teamAutomationIds =
            (automationType ? undefined : knownTeamAutomationIds) ??
            (await this.findPullRequestTeamAutomationIds(
                organizationAndTeamData?.organizationId,
                organizationAndTeamData?.teamId,
                automationType,
            ));
        if (!teamAutomationIds.length) {
            return null;
        }

        const queryBuilder = this.automationExecutionRepository
            .createQueryBuilder('automation_execution')
            .where('automation_execution.pullRequestNumber IS NOT NULL')
            .andWhere('automation_execution.repositoryId IS NOT NULL')
            .andWhere(
                '"automation_execution"."team_automation_id" IN (:...teamAutomationIds)',
                { teamAutomationIds },
            );

        return { queryBuilder, teamAutomationIds };
    }

    private getFilterConditions(
        filter: Partial<IAutomationExecution>,
    ): FindOptionsWhere<AutomationExecutionModel> {
        const { teamAutomation, codeReviewExecutions, ...restFilter } =
            filter || {};

        const teamAutomationCondition = createNestedConditions(
            'teamAutomation',
            teamAutomation,
        );
        const codeReviewExecutionsCondition = createNestedConditions(
            'codeReviewExecutions',
            codeReviewExecutions,
        );

        return {
            ...restFilter,
            ...codeReviewExecutionsCondition,
            ...teamAutomationCondition,
        };
    }
}
