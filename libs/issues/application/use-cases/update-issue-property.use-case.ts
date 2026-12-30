import {
    BadRequestException,
    Injectable,
    Inject,
    NotFoundException,
} from '@nestjs/common';
import { REQUEST } from '@nestjs/core';

import { KODY_ISSUES_MANAGEMENT_SERVICE_TOKEN } from '@libs/code-review/domain/contracts/KodyIssuesManagement.contract';
import { IUseCase } from '@libs/core/domain/interfaces/use-case.interface';
import { IssueStatus } from '@libs/core/infrastructure/config/types/general/issues.type';
import { LabelType } from '@libs/common/utils/codeManagement/labels';
import { SeverityLevel } from '@libs/common/utils/enums/severityLevel.enum';
import {
    Action,
    ResourceType,
} from '@libs/identity/domain/permissions/enums/permissions.enum';
import { AuthorizationService } from '@libs/identity/infrastructure/adapters/services/permissions/authorization.service';
import { ISSUES_SERVICE_TOKEN } from '@libs/issues/domain/contracts/issues.service.contract';
import { ScanIssueDecisions } from '@libs/issues/application/scan-issue-decisions';
import { IssueSource } from '@libs/issues/domain/interfaces/issues.interface';
import { IssuesEntity } from '@libs/issues/domain/entities/issues.entity';
import { KodyIssuesManagementService } from '@libs/issues/infrastructure/adapters/service/kodyIssuesManagement.service';
import { IssuesService } from '@libs/issues/infrastructure/adapters/service/issues.service';

@Injectable()
export class UpdateIssuePropertyUseCase implements IUseCase {
    constructor(
        @Inject(ISSUES_SERVICE_TOKEN)
        private readonly issuesService: IssuesService,

        @Inject(KODY_ISSUES_MANAGEMENT_SERVICE_TOKEN)
        private readonly kodyIssuesManagementService: KodyIssuesManagementService,

        @Inject(REQUEST)
        private readonly request: Request & {
            user: {
                uuid: string;
                email?: string;
                organization: { uuid: string };
            };
        },

        private readonly authorizationService: AuthorizationService,

        private readonly scanDecisions: ScanIssueDecisions,
    ) {}

    async execute(
        uuid: string,
        field: 'severity' | 'label' | 'status',
        value: string,
    ): Promise<IssuesEntity | null> {
        const issue = await this.issuesService.findById(uuid);

        // The repository-scoped check below builds its subject from the
        // caller's organization, never the issue's, so an issue of another
        // organization must be rejected here.
        if (
            !issue ||
            !issue.repository?.id ||
            issue.organizationId !== this.request.user?.organization?.uuid
        ) {
            throw new NotFoundException('Issue not found');
        }

        await this.authorizationService.ensure({
            user: this.request.user,
            action: Action.Update,
            resource: ResourceType.Issues,
            repoIds: [issue.repository.id],
        });

        // A finding of a deep scan is dismissed with a category and a reason,
        // through its own route, and reopened with a record of who did it.
        if (field === 'status' && issue.source === IssueSource.SECURITY_SCAN) {
            if (value === IssueStatus.DISMISSED)
                throw new BadRequestException(
                    'Choose why this finding is dismissed.',
                );
            if (
                value === IssueStatus.OPEN &&
                issue.status === IssueStatus.DISMISSED
            ) {
                await this.kodyIssuesManagementService.clearIssuesCache(
                    issue.organizationId,
                );
                return this.scanDecisions.reopen(issue, {
                    userId: this.request.user.uuid,
                    email: this.request.user.email,
                });
            }
        }

        await this.kodyIssuesManagementService.clearIssuesCache(
            issue.organizationId,
        );

        switch (field) {
            case 'severity':
                return await this.issuesService.updateSeverity(
                    uuid,
                    value as SeverityLevel,
                );
            case 'label':
                return await this.issuesService.updateLabel(
                    uuid,
                    value as LabelType,
                );
            case 'status':
                return await this.issuesService.updateStatus(
                    uuid,
                    value as IssueStatus,
                );
            default:
                throw new Error(`Invalid field: ${field}`);
        }
    }
}
