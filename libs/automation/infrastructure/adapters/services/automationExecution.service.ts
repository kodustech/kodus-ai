import { createLogger } from '@libs/core/log/logger';
import { Inject, Injectable } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';

import { AutomationStatus } from '@libs/automation/domain/automation/enum/automation-status';
import {
    AUTOMATION_EXECUTION_REPOSITORY_TOKEN,
    type LatestExecutionOptions,
    IAutomationExecutionRepository,
} from '@libs/automation/domain/automationExecution/contracts/automation-execution.repository';
import { IAutomationExecutionService } from '@libs/automation/domain/automationExecution/contracts/automation-execution.service';
import { AutomationExecutionEntity } from '@libs/automation/domain/automationExecution/entities/automation-execution.entity';
import { IAutomationExecution } from '@libs/automation/domain/automationExecution/interfaces/automation-execution.interface';
import {
    CODE_REVIEW_EXECUTION_SERVICE,
    ICodeReviewExecutionService,
} from '@libs/automation/domain/codeReviewExecutions/contracts/codeReviewExecution.service.contract';
import { CodeReviewExecutionEntity } from '@libs/automation/domain/codeReviewExecutions/entities/codeReviewExecution.entity';
import { CodeReviewExecution } from '@libs/automation/domain/codeReviewExecutions/interfaces/codeReviewExecution.interface';
import { OrganizationAndTeamData } from '@libs/core/infrastructure/config/types/general/organizationAndTeamData';
import { isTerminalAutomationStatus } from './codeReviewExecution.service';

export const PR_EXECUTION_UPDATED_EVENT = 'pr-execution.updated';

@Injectable()
export class AutomationExecutionService implements IAutomationExecutionService {
    private readonly logger = createLogger(AutomationExecutionService.name);
    constructor(
        @Inject(AUTOMATION_EXECUTION_REPOSITORY_TOKEN)
        private readonly automationExecutionRepository: IAutomationExecutionRepository,
        @Inject(CODE_REVIEW_EXECUTION_SERVICE)
        private readonly codeReviewExecutionService: ICodeReviewExecutionService<IAutomationExecution>,
        private readonly eventEmitter: EventEmitter2,
    ) {}

    private emitExecutionUpdate(execution: AutomationExecutionEntity) {
        try {
            const orgId =
                execution?.dataExecution?.organizationAndTeamData
                    ?.organizationId;
            if (orgId) {
                // Cross-process delivery to the API's SSE endpoint happens
                // via CrossProcessEventsBridge, which forwards this local
                // emit over Postgres NOTIFY.
                this.eventEmitter.emit(PR_EXECUTION_UPDATED_EVENT, {
                    organizationId: orgId,
                    executionUuid: execution.uuid,
                    repositoryId: execution.repositoryId,
                    status: execution.status,
                    timestamp: new Date().toISOString(),
                });
            }
        } catch {
            // fire-and-forget
        }
    }

    findLatestExecutionByFilters(
        filters?: Partial<any>,
        options?: LatestExecutionOptions,
    ): Promise<AutomationExecutionEntity | null> {
        return this.automationExecutionRepository.findLatestExecutionByFilters(
            filters,
            options,
        );
    }

    findPreviousPullRequestExecution(params: {
        teamAutomationId: string;
        repositoryId: string;
        pullRequestNumber: number;
        excludeUuid: string;
        before?: Date;
    }): Promise<AutomationExecutionEntity | null> {
        return this.automationExecutionRepository.findPreviousPullRequestExecution(
            params,
        );
    }

    hasPullRequestExecutionWithDataKey(params: {
        teamAutomationId: string;
        repositoryId: string;
        pullRequestNumber: number;
        key: string;
    }): Promise<boolean> {
        return this.automationExecutionRepository.hasPullRequestExecutionWithDataKey(
            params,
        );
    }

    async findOneByOrganizationIdAndIssueId(
        organizationId: string,
        issueId: string,
    ): Promise<boolean> {
        const automation = await this.automationExecutionRepository.find();

        return automation?.some(
            (item) =>
                item?.dataExecution?.issueId === issueId &&
                item?.dataExecution?.organizationId === organizationId,
        );
    }

    async create(
        automationExecution: Omit<IAutomationExecution, 'uuid'>,
    ): Promise<AutomationExecutionEntity> {
        const result =
            await this.automationExecutionRepository.create(
                automationExecution,
            );

        if (result) {
            this.emitExecutionUpdate(result);
        }

        return result;
    }

    async update(
        filter: Partial<IAutomationExecution>,
        data: Omit<
            Partial<IAutomationExecution>,
            'uuid' | 'createdAt' | 'updatedAt'
        >,
    ): Promise<AutomationExecutionEntity | null> {
        const result = await this.automationExecutionRepository.update(
            filter,
            data,
        );
        if (result) {
            this.emitExecutionUpdate(result);
        }
        return result;
    }

    touchInProgress(uuid: string): Promise<void> {
        return this.automationExecutionRepository.touchInProgress(uuid);
    }

    delete(uuid: string): Promise<void> {
        return this.automationExecutionRepository.delete(uuid);
    }

    findStaleInProgress(
        cutoffDate: Date,
        limit?: number,
        options?: { excludeOrigins?: string[] },
    ): Promise<AutomationExecutionEntity[]> {
        return this.automationExecutionRepository.findStaleInProgress(
            cutoffDate,
            limit,
            options,
        );
    }

    findById(uuid: string): Promise<AutomationExecutionEntity> {
        return this.automationExecutionRepository.findById(uuid);
    }

    find(
        filter?: Partial<IAutomationExecution>,
    ): Promise<AutomationExecutionEntity[]> {
        return this.automationExecutionRepository.find(filter);
    }

    findPullRequestExecutionsByOrganizationAndTeam(params: {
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
        cursor?: { createdAt: string | Date; uuid: string };
        take?: number;
        order?: 'ASC' | 'DESC';
        countOnly?: boolean;
        teamAutomationIds?: string[];
    }): Promise<{
        data: AutomationExecutionEntity[];
        total: number;
        distinctPrTotal: number;
        teamAutomationIds?: string[];
    }> {
        return this.automationExecutionRepository.findPullRequestExecutionsByOrganizationAndTeam(
            params,
        );
    }

    getDistinctReviewedPullRequestKeys(params: {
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
        return this.automationExecutionRepository.getDistinctReviewedPullRequestKeys(
            params,
        );
    }

    getAwaitingReviewPullRequestKeys(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repositoryIds?: string[];
        createdAtFrom?: Date | string;
    }): Promise<Array<{ repositoryId: string; pullRequestNumber: number }>> {
        return this.automationExecutionRepository.getAwaitingReviewPullRequestKeys(
            params,
        );
    }

    findCliReviewExecutionsByOrganization(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repositoryId?: string;
        userEmail?: string;
        since?: Date;
        skip?: number;
        take?: number;
        order?: 'ASC' | 'DESC';
        includeTotal?: boolean;
    }): Promise<{ data: AutomationExecutionEntity[]; total: number }> {
        return this.automationExecutionRepository.findCliReviewExecutionsByOrganization(
            params,
        );
    }

    findByPeriodAndTeamAutomationId(
        startDate: Date,
        endDate: Date,
        teamAutomationId: string,
        status?: string | string[],
    ): Promise<AutomationExecutionEntity[]> {
        return this.automationExecutionRepository.findByPeriodAndTeamAutomationId(
            startDate,
            endDate,
            teamAutomationId,
            status,
        );
    }

    findEligiblePullRequestRefsForApprovalByPeriodAndTeamAutomationId(
        startDate: Date,
        endDate: Date,
        teamAutomationId: string,
    ): Promise<
        Array<{
            repositoryId: string;
            pullRequestNumber: number;
            mayAllowNoComments: boolean;
        }>
    > {
        return this.automationExecutionRepository.findEligiblePullRequestRefsForApprovalByPeriodAndTeamAutomationId(
            startDate,
            endDate,
            teamAutomationId,
        );
    }

    async createCodeReview(
        automationExecution: Omit<IAutomationExecution, 'uuid'>,
        message: string,
        stageName?: string,
        metadata?: Record<string, any>,
    ): Promise<{
        execution: AutomationExecutionEntity;
        stageLog?: CodeReviewExecutionEntity<IAutomationExecution>;
    } | null> {
        try {
            if (!automationExecution || !automationExecution.status) {
                this.logger.warn({
                    message: 'Invalid parameters provided to createCodeReview',
                    context: AutomationExecutionService.name,
                    metadata: { automationExecution, message, stageName },
                });
                return null;
            }

            const newAutomationExecution =
                await this.automationExecutionRepository.create(
                    automationExecution,
                );

            if (!newAutomationExecution) {
                this.logger.warn({
                    message:
                        'Failed to create automation execution before creating code review',
                    context: AutomationExecutionService.name,
                    metadata: { automationExecution, message, stageName },
                });
                return null;
            }

            const stageLog = await this.codeReviewExecutionService.create({
                automationExecution: {
                    uuid: newAutomationExecution.uuid,
                },
                status: automationExecution.status,
                message,
                stageName,
                metadata,
            });

            this.emitExecutionUpdate(newAutomationExecution);

            return {
                execution: newAutomationExecution,
                stageLog: stageLog || undefined,
            };
        } catch (error) {
            this.logger.error({
                message: 'Error creating automation execution with code review',
                error,
                context: AutomationExecutionService.name,
                metadata: { automationExecution, message, stageName },
            });
            return null;
        }
    }

    async updateCodeReview(
        filter: Partial<IAutomationExecution>,
        automationExecution: Partial<
            Omit<IAutomationExecution, 'uuid' | 'createdAt' | 'updatedAt'>
        >,
        message: string,
        stageName?: string,
        metadata?: Record<string, any>,
    ): Promise<{
        execution: AutomationExecutionEntity;
        stageLog?: CodeReviewExecutionEntity<IAutomationExecution>;
    } | null> {
        try {
            if (
                !filter ||
                !automationExecution ||
                !automationExecution.status
            ) {
                this.logger.warn({
                    message: 'Invalid parameters provided to updateCodeReview',
                    context: AutomationExecutionService.name,
                    metadata: {
                        filter,
                        message,
                        automationExecution,
                        stageName,
                    },
                });
                return null;
            }

            const updatedAutomationExecution =
                await this.automationExecutionRepository.update(
                    filter,
                    automationExecution,
                );

            if (!updatedAutomationExecution) {
                this.logger.warn({
                    message:
                        'Failed to update automation execution before updating code review',
                    context: AutomationExecutionService.name,
                    metadata: {
                        filter,
                        message,
                        automationExecution,
                        stageName,
                    },
                });
                return null;
            }

            const stageLog = await this.codeReviewExecutionService.create({
                automationExecution: {
                    uuid: updatedAutomationExecution.uuid,
                },
                status: automationExecution.status,
                message,
                stageName,
                metadata,
                ...(isTerminalAutomationStatus(automationExecution.status) && {
                    finishedAt: new Date(),
                }),
            });

            // Close the TOCTOU window where an in-flight IN_PROGRESS trace
            // passed the parent status guard right before finalization swept
            // logs and transitioned the parent to a terminal status.
            if (
                stageLog?.uuid &&
                !isTerminalAutomationStatus(automationExecution.status) &&
                typeof this.automationExecutionRepository.findById ===
                    'function'
            ) {
                let latestParent: AutomationExecutionEntity | null = null;
                try {
                    latestParent =
                        await this.automationExecutionRepository.findById(
                            updatedAutomationExecution.uuid,
                        );
                } catch (rereadError) {
                    this.logger.warn({
                        message:
                            'Failed to re-read parent execution after creating stage log',
                        context: AutomationExecutionService.name,
                        error:
                            rereadError instanceof Error
                                ? rereadError
                                : undefined,
                        metadata: {
                            executionUuid: updatedAutomationExecution.uuid,
                            stageLogUuid: stageLog.uuid,
                        },
                    });
                }
                if (
                    latestParent &&
                    isTerminalAutomationStatus(latestParent.status)
                ) {
                    const compensationData = {
                        status: latestParent.status,
                        message:
                            latestParent.errorMessage ||
                            'Review already finished',
                        finishedAt: new Date(),
                    };
                    let closedOrphan = false;
                    try {
                        if (
                            typeof this.codeReviewExecutionService.update ===
                            'function'
                        ) {
                            // Only close if the child is still in its initial
                            // non-terminal status so a concurrent terminal
                            // child update is not clobbered.
                            const closed =
                                await this.codeReviewExecutionService.update(
                                    {
                                        uuid: stageLog.uuid,
                                        status:
                                            stageLog.status ??
                                            automationExecution.status,
                                    } as any,
                                    compensationData,
                                );
                            if (closed) {
                                closedOrphan = true;
                            } else if (
                                typeof this.codeReviewExecutionService
                                    .findOne === 'function'
                            ) {
                                const currentChild =
                                    await this.codeReviewExecutionService.findOne(
                                        { uuid: stageLog.uuid } as any,
                                    );
                                closedOrphan = Boolean(
                                    currentChild &&
                                    isTerminalAutomationStatus(
                                        currentChild.status,
                                    ),
                                );
                            }
                        } else {
                            const closed =
                                await this.codeReviewExecutionService.updateById(
                                    stageLog.uuid,
                                    compensationData,
                                );
                            closedOrphan = Boolean(closed);
                        }
                    } catch {
                        closedOrphan = false;
                    }
                    // If the compensating close failed, return the stageLog so
                    // the tracker retains its uuid for retry without emitting a
                    // stale IN_PROGRESS parent event.
                    if (!closedOrphan) {
                        return {
                            execution: latestParent,
                            stageLog,
                        };
                    }
                    return null;
                }
            }

            // Sweep lingering IN_PROGRESS child stage logs BEFORE emitting the
            // terminal execution event so a PR list refetch triggered by SSE
            // never observes stale IN_PROGRESS stages alongside a finished run.
            if (
                isTerminalAutomationStatus(automationExecution.status) &&
                typeof this.codeReviewExecutionService.find === 'function'
            ) {
                await this.finalizeInProgressStageLogs(
                    updatedAutomationExecution.uuid,
                    automationExecution.status,
                    message,
                );
            }

            this.emitExecutionUpdate(updatedAutomationExecution);

            return {
                execution: updatedAutomationExecution,
                stageLog: stageLog || undefined,
            };
        } catch (error) {
            this.logger.error({
                message: 'Error updating automation execution with code review',
                error,
                context: AutomationExecutionService.name,
                metadata: {
                    filter,
                    message,
                    automationExecution,
                    stageName,
                },
            });
            return null;
        }
    }

    async finalizeInProgressStageLogs(
        executionUuid: string,
        status: AutomationStatus,
        message: string,
    ): Promise<number> {
        try {
            const inProgressLogs = await this.codeReviewExecutionService.find({
                automationExecution: { uuid: executionUuid },
                status: AutomationStatus.IN_PROGRESS,
            } as any);

            if (!inProgressLogs?.length) {
                return 0;
            }

            // allSettled, not all: these stage-log updates are independent, so
            // one failing update must not reject the whole batch and mask the
            // progress of the others.
            const results = await Promise.allSettled(
                inProgressLogs.map((log) => {
                    const existingMetadata =
                        log.metadata && typeof log.metadata === 'object'
                            ? (log.metadata as Record<string, unknown>)
                            : undefined;
                    const existingLabel =
                        typeof existingMetadata?.label === 'string'
                            ? existingMetadata.label.trim()
                            : '';
                    const updatedMetadata = existingLabel
                        ? {
                              ...existingMetadata,
                              label: existingLabel.endsWith(`(${message})`)
                                  ? existingLabel
                                  : `${existingLabel} (${message})`,
                          }
                        : undefined;

                    const payload = {
                        status,
                        message,
                        ...(updatedMetadata && {
                            metadata: updatedMetadata,
                        }),
                        finishedAt: new Date(),
                    } as any;

                    return this.codeReviewExecutionService.update(
                        {
                            uuid: log.uuid,
                            status: AutomationStatus.IN_PROGRESS,
                        } as any,
                        payload,
                    );
                }),
            );
            const failed = results.filter((r) => r.status === 'rejected');
            const updatedCount = results.filter(
                (r) => r.status === 'fulfilled' && r.value !== null,
            ).length;
            if (failed.length) {
                this.logger.warn({
                    message: `finalizeInProgressStageLogs: ${failed.length}/${inProgressLogs.length} stage-log updates failed`,
                    context: AutomationExecutionService.name,
                    metadata: { executionUuid, status },
                });
            }

            return updatedCount;
        } catch (error) {
            this.logger.error({
                message: 'Error finalizing in-progress stage logs',
                error,
                context: AutomationExecutionService.name,
                metadata: { executionUuid, status },
            });
            return 0;
        }
    }

    async updateStageLog(
        uuid: string,
        data: Partial<
            Omit<
                CodeReviewExecution<IAutomationExecution>,
                'uuid' | 'createdAt' | 'updatedAt'
            >
        >,
    ): Promise<boolean> {
        try {
            const updated = await this.codeReviewExecutionService.updateById(
                uuid,
                data,
            );
            if (!updated) {
                return false;
            }
            // updateById returns the existing terminal row when rejecting a
            // non-terminal status regression; report false since nothing wrote.
            if (
                data.status !== undefined &&
                !isTerminalAutomationStatus(data.status) &&
                isTerminalAutomationStatus(updated.status)
            ) {
                return false;
            }
            return true;
        } catch (error) {
            this.logger.error({
                message: 'Error updating stage log',
                error,
                context: AutomationExecutionService.name,
                metadata: { uuid, data },
            });
            return false;
        }
    }

    /** The execution's finished stage rows of one name, newest first. */
    async findSuccessfulStageLogs(
        executionId: string,
        stageName: string,
    ): Promise<CodeReviewExecutionEntity<IAutomationExecution>[]> {
        const found = await this.codeReviewExecutionService.find({
            automationExecution: { uuid: executionId } as any,
            stageName,
            status: AutomationStatus.SUCCESS,
        });
        return [...(found ?? [])].sort(
            (a, b) =>
                new Date(b.createdAt).getTime() -
                new Date(a.createdAt).getTime(),
        );
    }

    async findLatestStageLog(
        executionId: string,
        stageName: string,
    ): Promise<CodeReviewExecutionEntity<IAutomationExecution> | null> {
        return this.codeReviewExecutionService.findLatestInProgress(
            executionId,
            stageName,
        );
    }

    async hasStageWithStatus(
        executionId: string,
        stageNames: string[],
        statuses: AutomationStatus[],
    ): Promise<boolean> {
        if (!executionId || stageNames.length === 0 || statuses.length === 0) {
            return false;
        }

        return this.codeReviewExecutionService.existsByAutomationExecutionAndStageStatus(
            executionId,
            stageNames,
            statuses,
        );
    }
}
