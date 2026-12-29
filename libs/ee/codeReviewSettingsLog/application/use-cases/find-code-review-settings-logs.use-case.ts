import { Inject, Injectable } from '@nestjs/common';
import { REQUEST } from '@nestjs/core';
import { Request } from 'express';
import { CodeReviewSettingsLogEntity } from '../../domain/entities/codeReviewSettingsLog.entity';
import { CODE_REVIEW_SETTINGS_LOG_SERVICE_TOKEN } from '../../domain/contracts/codeReviewSettingsLog.service.contract';
import { ICodeReviewSettingsLogService } from '../../domain/contracts/codeReviewSettingsLog.service.contract';
import { AuthorizationService } from '@libs/identity/infrastructure/adapters/services/permissions/authorization.service';
import {
    Action,
    ResourceType,
} from '@libs/identity/domain/permissions/enums/permissions.enum';
import { CodeReviewSettingsLogFiltersDto } from '@libs/ee/codeReviewSettingsLog/dtos/code-review-settings-log-filters.dto';

export interface FindCodeReviewSettingsLogsResponse {
    logs: CodeReviewSettingsLogEntity[];
    total: number;
    page: number;
    limit: number;
    totalPages: number;
}

/** The user's text is searched as typed, never as a pattern. */
const escapeRegExp = (text: string) =>
    text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

@Injectable()
export class FindCodeReviewSettingsLogsUseCase {
    constructor(
        @Inject(CODE_REVIEW_SETTINGS_LOG_SERVICE_TOKEN)
        private readonly codeReviewSettingsLogService: ICodeReviewSettingsLogService,
        @Inject(REQUEST)
        private readonly request: Request & {
            user: { uuid: string; organization: { uuid: string } };
        },
        private readonly authorizationService: AuthorizationService,
    ) {}

    async execute(
        filters: CodeReviewSettingsLogFiltersDto,
    ): Promise<FindCodeReviewSettingsLogsResponse> {
        const { page = 1, limit = 100, skip, ...filterParams } = filters;

        const filter: any = {};

        filter.organizationId = this.request.user.organization.uuid;

        if (filterParams.teamId) {
            filter.teamId = filterParams.teamId;
        }

        if (filterParams.action) {
            filter.action = filterParams.action;
        }

        if (filterParams.configLevel) {
            filter.configLevel = filterParams.configLevel;
        }

        if (filterParams.userId) {
            filter['userInfo.userId'] = filterParams.userId;
        }

        if (filterParams.userEmail) {
            filter['userInfo.userEmail'] = filterParams.userEmail;
        }

        if (filterParams.repositoryId) {
            await this.authorizationService.ensure({
                user: this.request.user,
                action: Action.Read,
                resource: ResourceType.CodeReviewSettings,
                repoIds: [filterParams.repositoryId],
            });

            filter['repository.id'] = filterParams.repositoryId;
        }

        // Adicionar filtros de data se fornecidos
        if (filterParams.startDate || filterParams.endDate) {
            filter.createdAt = {};

            if (filterParams.startDate) {
                filter.createdAt.$gte = filterParams.startDate;
            }

            if (filterParams.endDate) {
                filter.createdAt.$lte = filterParams.endDate;
            }
        }

        // Each group narrows the one before: the scope never replaces the
        // `repositoryId` filter above.
        const conditions: Record<string, unknown>[] = [];

        const assignedRepositoryIds =
            await this.authorizationService.getRepositoryScope({
                user: this.request.user,
                action: Action.Read,
                resource: ResourceType.Logs,
            });

        if (assignedRepositoryIds !== null) {
            conditions.push({
                'repository.id': { $in: assignedRepositoryIds },
            });
        }

        if (filterParams.search) {
            const contains = {
                $regex: escapeRegExp(filterParams.search),
                $options: 'i',
            };
            conditions.push({
                $or: [
                    { 'userInfo.userEmail': contains },
                    { 'changedData.description': contains },
                    { 'changedData.actionDescription': contains },
                ],
            });
        }

        if (conditions.length) {
            filter.$and = conditions;
        }

        const { logs, total } =
            await this.codeReviewSettingsLogService.findPage(filter, {
                skip: skip || (page - 1) * limit,
                limit,
            });

        return {
            logs,
            total,
            page,
            limit,
            totalPages: Math.ceil(total / limit),
        };
    }
}
