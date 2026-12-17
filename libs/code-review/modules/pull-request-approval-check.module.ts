import { APPROVAL_RECHECK_TOKEN } from '@libs/code-review/domain/approval/approval-recheck.contract';
import { CONDITIONAL_APPROVAL_ACCESS_SERVICE_TOKEN } from '@libs/code-review/domain/approval/conditional-approval-access.contract';
import { ConditionalApprovalAccessService } from '@libs/code-review/infrastructure/approval/conditional-approval-access.service';
import { PullRequestApprovalCheckService } from '@libs/code-review/infrastructure/approval/pull-request-approval-check.service';
import { DistributedLockService } from '@libs/core/workflow/infrastructure/distributed-lock.service';
import { CodeReviewPipelineModule } from '@libs/code-review/pipeline/code-review-pipeline.module';
import { AutomationModule } from '@libs/automation/modules/automation.module';
import { LicenseModule } from '@libs/ee/license/license.module';
import { FeatureGateModule } from '@libs/feature-gate';
import { OrganizationModule } from '@libs/organization/modules/organization.module';
import { OrganizationParametersModule } from '@libs/organization/modules/organizationParameters.module';
import { ParametersModule } from '@libs/organization/modules/parameters.module';
import { TeamModule } from '@libs/organization/modules/team.module';
import { PlatformModule } from '@libs/platform/modules/platform.module';
import { PlatformDataModule } from '@libs/platformData/platformData.module';
import { forwardRef, Global, Module } from '@nestjs/common';

import { CodebaseModule } from './codebase.module';
import { PullRequestMessagesModule } from './pullRequestMessages.module';

/**
 * The approval check: the API cron's pass over every PR, and the re-check of
 * one PR the webhook handlers ask for. Global so the handlers (PlatformModule)
 * can take the re-check as an optional dependency: imported by the API and the
 * code-review worker; elsewhere the handlers leave approval to the cron.
 */
@Global()
@Module({
    imports: [
        FeatureGateModule,
        forwardRef(() => CodeReviewPipelineModule),
        forwardRef(() => CodebaseModule),
        forwardRef(() => PullRequestMessagesModule),
        forwardRef(() => ParametersModule),
        forwardRef(() => TeamModule),
        forwardRef(() => OrganizationModule),
        forwardRef(() => OrganizationParametersModule),
        forwardRef(() => PlatformModule),
        forwardRef(() => PlatformDataModule),
        forwardRef(() => AutomationModule),
        forwardRef(() => LicenseModule),
    ],
    providers: [
        {
            provide: CONDITIONAL_APPROVAL_ACCESS_SERVICE_TOKEN,
            useClass: ConditionalApprovalAccessService,
        },
        DistributedLockService,
        PullRequestApprovalCheckService,
        {
            provide: APPROVAL_RECHECK_TOKEN,
            useExisting: PullRequestApprovalCheckService,
        },
    ],
    exports: [PullRequestApprovalCheckService, APPROVAL_RECHECK_TOKEN],
})
export class PullRequestApprovalCheckModule {}
