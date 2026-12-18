import { AutomationModule } from '@libs/automation/modules/automation.module';
import { CodeReviewConfigurationModule } from '@libs/code-review/modules/code-review-configuration.module';
import { CodeReviewPipelineModule } from '@libs/code-review/pipeline/code-review-pipeline.module';
import { CodebaseModule } from '@libs/code-review/modules/codebase.module';
import { PullRequestsModule } from '@libs/code-review/modules/pull-requests.module';
import { PullRequestMessagesModule } from '@libs/code-review/modules/pullRequestMessages.module';
import { ChecksAdapterFactory } from '@libs/core/infrastructure/pipeline/services/checks-adapter.factory';
import { NullChecksAdapter } from '@libs/core/infrastructure/pipeline/services/null-checks.adapter';
import { DistributedLockService } from '@libs/core/workflow/infrastructure/distributed-lock.service';
import { IntegrationConfigModule } from '@libs/integrations/modules/config.module';
import { IntegrationModule } from '@libs/integrations/modules/integrations.module';
import { KodyRulesModule } from '@libs/kodyRules/modules/kodyRules.module';
import { ParametersModule } from '@libs/organization/modules/parameters.module';
import { TeamModule } from '@libs/organization/modules/team.module';
import { CliReviewModule } from '@libs/cli-review/cli-review.module';
import { PlatformModule } from '@libs/platform/modules/platform.module';
import { GithubModule } from '@libs/platform/modules/github.module';
import { ForgejoModule } from '@libs/platform/modules/forgejo.module';
import { forwardRef, Module } from '@nestjs/common';
import { ScheduleModule } from '@nestjs/schedule';

import { SpendLimitModule } from '@libs/analytics/modules/spend-limit.module';
import { KodusCreditsModule } from '@libs/analytics/modules/kodus-credits.module';

import { ForgejoChecksService } from '@libs/platform/infrastructure/adapters/services/forgejo/forgejo-checks.service';
import { GithubChecksService } from '@libs/platform/infrastructure/adapters/services/github/github-checks.service';

import { CheckIfPRCanBeApprovedCronProvider } from './approval-check.cron';
import { PullRequestApprovalCheckModule } from '@libs/code-review/modules/pull-request-approval-check.module';
import { ClassifyOrphanedSessionsCronProvider } from './classifyOrphanedSessions.cron';
import { CodeReviewFeedbackCronProvider } from './codeReviewFeedback.cron';
import { KodyLearningCronProvider } from './kodyLearning.cron';
import { KodusCreditsSweepCronProvider } from './kodusCreditsSweep.cron';
import { PruneLicenseSeatsCronProvider } from './pruneLicenseSeats.cron';
import { PullRequestStateReconciliationCronProvider } from './pullRequestStateReconciliation.cron';
import { SpendLimitAlertCronProvider } from './spendLimitAlert.cron';
import { SSOTestSessionCleanupCronProvider } from './ssoTestSessionCleanup.cron';
import { StaleReviewWatchdogCronProvider } from './staleReviewWatchdog.cron';
import { SyncAllRepositoriesCronProvider } from './syncAllRepositories.cron';
import { DeepScanSchedulesCronProvider } from './deepScanSchedules.cron';
import { SecurityScanModule } from '@libs/security-scan/security-scan.module';
import { SSOModule } from '@libs/ee/sso/sso.module';
import { PlatformDataModule } from '@libs/platformData/platformData.module';
import { ConditionalApprovalAccessService } from '@libs/code-review/infrastructure/approval/conditional-approval-access.service';
import { CONDITIONAL_APPROVAL_ACCESS_SERVICE_TOKEN } from '@libs/code-review/domain/approval/conditional-approval-access.contract';
import { FeatureGateModule } from '@libs/feature-gate';
import { LicenseModule } from '@libs/ee/license/license.module';
import { OrganizationModule } from '@libs/organization/modules/organization.module';
import { OrganizationParametersModule } from '@libs/organization/modules/organizationParameters.module';

@Module({
    imports: [
        forwardRef(() => CodeReviewPipelineModule),
        PullRequestApprovalCheckModule,
        OrganizationParametersModule,
        ScheduleModule.forRoot(),
        AutomationModule,
        ParametersModule,
        TeamModule,
        PullRequestsModule,
        CodeReviewConfigurationModule,
        PlatformModule,
        GithubModule,
        ForgejoModule,
        PullRequestMessagesModule,
        forwardRef(() => KodyRulesModule),
        forwardRef(() => CodebaseModule),
        IntegrationModule,
        IntegrationConfigModule,
        forwardRef(() => CliReviewModule),
        forwardRef(() => SSOModule),
        SpendLimitModule,
        KodusCreditsModule,
        PlatformDataModule,
        FeatureGateModule,
        forwardRef(() => LicenseModule),
        forwardRef(() => OrganizationModule),
        forwardRef(() => SecurityScanModule),
    ],
    providers: [
        {
            provide: CONDITIONAL_APPROVAL_ACCESS_SERVICE_TOKEN,
            useClass: ConditionalApprovalAccessService,
        },
        CheckIfPRCanBeApprovedCronProvider,
        ClassifyOrphanedSessionsCronProvider,
        DeepScanSchedulesCronProvider,
        CodeReviewFeedbackCronProvider,
        KodyLearningCronProvider,
        PruneLicenseSeatsCronProvider,
        PullRequestStateReconciliationCronProvider,
        SSOTestSessionCleanupCronProvider,
        SpendLimitAlertCronProvider,
        KodusCreditsSweepCronProvider,
        StaleReviewWatchdogCronProvider,
        SyncAllRepositoriesCronProvider,
        DistributedLockService,
        // Checks adapters for the stale review watchdog (same registration
        // pattern as code-review-pipeline.module — the factory is not
        // exported by any module).
        GithubChecksService,
        ForgejoChecksService,
        NullChecksAdapter,
        ChecksAdapterFactory,
    ],
})
export class CronModule {}
