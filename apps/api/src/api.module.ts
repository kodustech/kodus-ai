import { AgentsModule } from '@libs/agents/modules/agents.module';
import { AIEngineModule } from '@libs/ai-engine/modules/ai-engine.module';
import { AnalyticsModule } from '@libs/analytics/modules/analytics.module';
import { SpendLimitModule } from '@libs/analytics/modules/spend-limit.module';
import { KodusCreditsModule } from '@libs/analytics/modules/kodus-credits.module';
import { FeatureGateModule } from '@libs/feature-gate/modules/feature-gate.module';
import { TelemetryModule } from '@libs/telemetry/modules/telemetry.module';
import { AnalyticsWarehouseModule } from '@libs/ee/analytics-warehouse';
import { CockpitModule } from '@libs/cockpit/modules/cockpit.module';
import { CockpitTimelineModule } from '@libs/cockpit/modules/cockpit-timeline.module';
import { AutomationModule } from '@libs/automation/modules/automation.module';
import { CliReviewModule } from '@libs/cli-review/cli-review.module';
import { CodeReviewConfigurationModule } from '@libs/code-review/modules/code-review-configuration.module';
import { ConditionalApprovalAccessService } from '@libs/code-review/infrastructure/approval/conditional-approval-access.service';
import { CONDITIONAL_APPROVAL_ACCESS_SERVICE_TOKEN } from '@libs/code-review/domain/approval/conditional-approval-access.contract';
import { CodeReviewDashboardModule } from '@libs/code-review/modules/code-review-dashboard.module';
import { CodebaseModule } from '@libs/code-review/modules/codebase.module';
import { PullRequestsModule } from '@libs/code-review/modules/pull-requests.module';
import { PullRequestMessagesModule } from '@libs/code-review/modules/pullRequestMessages.module';
import { GlobalCacheModule } from '@libs/core/cache/cache.module';
import { HealthModule } from '@libs/core/health/health.module';
import { IncidentModule } from '@libs/core/infrastructure/incident/incident.module';
import { MetricsModule } from '@libs/core/infrastructure/metrics/metrics.module';
import { RabbitMQWrapperModule } from '@libs/core/infrastructure/queue/rabbitmq.module';
import { LoggerWrapperService } from '@libs/core/log/loggerWrapper.service';
import { WorkflowModule } from '@libs/core/workflow/modules/workflow.module';
import { CodeReviewSettingsLogModule } from '@libs/ee/codeReviewSettingsLog/codeReviewSettingsLog.module';
import { LicenseModule } from '@libs/ee/license/license.module';
import { PermissionValidationModule } from '@libs/ee/shared/permission-validation.module';
import { SSOModule } from '@libs/ee/sso/sso.module';
import { AuthModule } from '@libs/identity/modules/auth.module';
import { PermissionsModule } from '@libs/identity/modules/permissions.module';
import { UserModule } from '@libs/identity/modules/user.module';
import { IntegrationConfigModule } from '@libs/integrations/modules/config.module';
import { IntegrationModule } from '@libs/integrations/modules/integrations.module';
import { IssuesModule } from '@libs/issues/issues.module';
import { SecurityScanModule } from '@libs/security-scan/security-scan.module';
import { KodyRulesModule } from '@libs/kodyRules/modules/kodyRules.module';
import { KodusIssuesMcpModule } from '@libs/mcp-server/kodus-issues-mcp.module';
import { EnvMcpModule } from '@libs/mcp-server/env-mcp.module';
import { McpModule } from '@libs/mcp-server/mcp.module';
import { OrganizationOnboardingModule } from '@libs/organization/modules/organization-onboarding.module';
import { OrganizationModule } from '@libs/organization/modules/organization.module';
import { OrganizationParametersModule } from '@libs/organization/modules/organizationParameters.module';
import { ParametersModule } from '@libs/organization/modules/parameters.module';
import { TeamModule } from '@libs/organization/modules/team.module';
import { TeamMembersModule } from '@libs/organization/modules/teamMembers.module';
import { PlatformModule } from '@libs/platform/modules/platform.module';
import { PlatformDataModule } from '@libs/platformData/platformData.module';
import { SharedMongoModule } from '@libs/shared/database/shared-mongo.module';
import { SharedPostgresModule } from '@libs/shared/database/shared-postgres.module';
import { SharedConfigModule } from '@libs/shared/infrastructure/shared-config.module';
import { SharedCoreModule } from '@libs/shared/infrastructure/shared-core.module';
import { SharedLogModule } from '@libs/shared/infrastructure/shared-log.module';
import { SharedObservabilityModule } from '@libs/shared/infrastructure/shared-observability.module';
import { Module } from '@nestjs/common';
import { RuntimeA2AController } from './controllers/runtime/runtime-a2a.controller';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { AgentController } from './controllers/agent.controller';
import { AuthController } from './controllers/auth.controller';
import { CliConfigController } from './controllers/cli/cli-config.controller';
import { CliCentralizedConfigController } from './controllers/cli/cli-centralized-config.controller';
import { CliKodyRulesController } from './controllers/cli/cli-kody-rules.controller';
import { CliAuthController } from './controllers/cli-auth.controller';
import { CliReviewController } from './controllers/cli/cli-review.controller';
import { CliReviewsController } from './controllers/cli-reviews.controller';
import { CodeBaseController } from './controllers/codeBase.controller';
import { CodeManagementController } from './controllers/codeManagement.controller';
import { GetAreaRiskMapUseCase } from './use-cases/get-area-risk-map.use-case';
import { CodeReviewSettingLogController } from './controllers/codeReviewSettingLog.controller';
import { GithubController } from './controllers/github.controller';
import { IntegrationController } from './controllers/integration.controller';
import { IntegrationConfigController } from './controllers/integrationConfig.controller';
import { IssuesController } from './controllers/issues.controller';
import { SecurityScansController } from './controllers/securityScans.controller';
import { KodyRulesController } from './controllers/kodyRules.controller';
import { LicenseController } from './controllers/license.controller';
import { OrganizationController } from './controllers/organization.controller';
import { TrialExtensionNotifierService } from './services/trial-extension-notifier.service';
import { OrganizationParametersController } from './controllers/organizationParameters.controller';
import { ParametersController } from './controllers/parameters.controller';
import { PermissionsController } from './controllers/permissions.controller';
import {
    CockpitAccessController,
    CockpitCodeHealthController,
    CockpitController,
    CockpitProductivityController,
    CockpitReviewAnalyticsController,
} from './controllers/cockpit.controller';
import { PullRequestController } from './controllers/pullRequest.controller';
import { PullRequestMessagesController } from './controllers/pullRequestMessages.controller';
import { RuleLikeController } from './controllers/ruleLike.controller';
import { BusinessLogicController } from './controllers/businessLogic.controller';
import { CustomAgentsController } from './controllers/customAgents.controller';
import { RiskAssessmentController } from './controllers/riskAssessment.controller';
import { SkillsController } from './controllers/skills.controller';
import { SSOConfigController } from './controllers/ssoConfig.controller';
import { TeamCliKeyController } from './controllers/team-cli-key.controller';
import { TeamController } from './controllers/team.controller';
import { TeamMembersController } from './controllers/teamMembers.controller';
import { TokenUsageController } from './controllers/tokenUsage.controller';
import { SpendLimitController } from './controllers/spendLimit.controller';
import { KodusCreditsController } from './controllers/kodusCredits.controller';
import { BillingEventsController } from './controllers/billingEvents.controller';
import { UsersController } from './controllers/user.controller';
import { CronModule } from './cron/cron.module';
import { CentralizedConfigModule } from '@libs/centralized-config/modules/centralized-config.module';
import { LangfuseShutdownProvider } from '@libs/core/log/langfuse-shutdown.provider';
import { ChatChannelsModule } from '@libs/chat-channels/chat-channels.module';
import { ChatConnectionsController } from './controllers/chat-connections.controller';
import { ChatNoticesController } from './controllers/chat-notices.controller';
import { PeopleController } from './controllers/people.controller';
import { NotificationModule } from '@libs/notifications/modules/notification.module';
import { NotificationController } from './controllers/notification.controller';
import { SelfHostedDoctorModule } from './doctor/self-hosted-doctor.module';
import { RuntimeApiModule } from '@libs/runtime/api/runtime-api.module';
import { RuntimeRunsController } from './controllers/runtime/runtime-runs.controller';
import { RuntimeKeptChecksController } from './controllers/runtime/runtime-kept-checks.controller';
import { RuntimePreviewsController } from './controllers/runtime/runtime-previews.controller';
import { RuntimeOrgAdminController } from './controllers/runtime/runtime-org-admin.controller';
import { RuntimeAuditController } from './controllers/runtime/runtime-audit.controller';
import { RuntimeSecretsController } from './controllers/runtime/runtime-secrets.controller';
import { RuntimeOpsController } from './controllers/runtime/runtime-ops.controller';
import { RuntimeEnvironmentsController } from './controllers/runtime/runtime-environments.controller';
import { SandboxCapacityController } from './controllers/sandbox-capacity.controller';
import { SandboxCapacityModule } from '@libs/sandbox/modules/sandbox-capacity.module';
import { RuntimeSettingsController } from './controllers/runtime/runtime-settings.controller';
import { RuntimeEntitlementController } from './controllers/runtime/runtime-entitlement.controller';
import { RuntimeLlmGatewayController } from './controllers/runtime/runtime-llm-gateway.controller';
import { RuntimeSourceTarballController } from './controllers/runtime/runtime-source-tarball.controller';
import { RuntimePublicEvidenceController } from './controllers/runtime/runtime-public-evidence.controller';
import { RuntimePullRequestRunsController } from './controllers/runtime/runtime-pull-request-runs.controller';
import { TeamCliKeyRepositoriesController } from './controllers/runtime/team-cli-key-repositories.controller';
import { RuntimeOncallGuard } from './controllers/runtime/runtime-oncall.guard';
import { RuntimeReleaseGuard } from './controllers/runtime/runtime-release.guard';
import { SetTeamCliKeyRepositoriesUseCase } from './use-cases/set-team-cli-key-repositories.use-case';

@Module({
    imports: [
        SandboxCapacityModule,
        // EventEmitterModule.forRoot() registers a @Global()
        // EventEmitterCoreModule, so exactly one call per process graph is
        // both necessary and sufficient. It used to reach the API only as a
        // side effect of importing DryRunModule (and a second time via
        // DryRunCoreModule) — two registrations meant two
        // EventSubscribersLoader instances and every @OnEvent handler bound
        // twice. Declaring it here at the root keeps a single binding and
        // stops the emitter's availability from depending on an unrelated
        // feature module.
        EventEmitterModule.forRoot(),
        SharedCoreModule,
        SharedConfigModule,
        SharedLogModule,
        SharedObservabilityModule,
        IncidentModule,
        MetricsModule,
        SharedPostgresModule.forRoot({ poolSize: 25 }),
        SharedMongoModule.forRoot(),
        RabbitMQWrapperModule.register({ enableConsumers: false }),
        AuthModule,
        UserModule,
        PermissionsModule,
        KodyRulesModule,
        IssuesModule,
        SecurityScanModule,
        OrganizationModule,
        TeamModule,
        TeamMembersModule,
        OrganizationParametersModule,
        ParametersModule,
        WorkflowModule.register({ type: 'api' }),
        PlatformModule,
        PlatformDataModule,
        AIEngineModule,
        AgentsModule,
        ChatChannelsModule,
        CodebaseModule,
        PullRequestsModule,
        PullRequestMessagesModule,
        IntegrationModule,
        IntegrationConfigModule,
        AnalyticsModule,
        SpendLimitModule,
        KodusCreditsModule,
        AnalyticsWarehouseModule.forRoot(),
        TelemetryModule,
        FeatureGateModule,
        CockpitModule,
        CockpitTimelineModule,
        CodeReviewSettingsLogModule,
        AutomationModule,
        CodeReviewConfigurationModule,
        OrganizationOnboardingModule,
        CodeReviewDashboardModule,
        CliReviewModule,
        PermissionValidationModule,
        LicenseModule,
        McpModule.forRoot(),
        KodusIssuesMcpModule.forRoot(),
        EnvMcpModule,
        HealthModule,
        CronModule,
        SSOModule,
        GlobalCacheModule,
        CentralizedConfigModule,
        NotificationModule,
        SelfHostedDoctorModule,
        RuntimeApiModule,
    ],
    controllers: [
        RuntimeA2AController,
        CodeManagementController,
        CodeReviewSettingLogController,
        PullRequestMessagesController,
        CodeBaseController,
        IssuesController,
        SecurityScansController,
        KodyRulesController,
        RuleLikeController,
        OrganizationController,
        ParametersController,
        OrganizationParametersController,
        SkillsController,
        BusinessLogicController,
        CustomAgentsController,
        RiskAssessmentController,
        TeamController,
        TeamCliKeyController,
        TeamMembersController,
        AgentController,
        ChatConnectionsController,
        ChatNoticesController,
        PeopleController,
        AuthController,
        TokenUsageController,
        SpendLimitController,
        KodusCreditsController,
        BillingEventsController,
        PermissionsController,
        GithubController,
        IntegrationController,
        IntegrationConfigController,
        PullRequestController,
        UsersController,
        CliAuthController,
        CliReviewController,
        CliReviewsController,
        CliConfigController,
        CliCentralizedConfigController,
        CliKodyRulesController,
        SSOConfigController,
        LicenseController,
        CockpitController,
        CockpitAccessController,
        CockpitCodeHealthController,
        CockpitProductivityController,
        CockpitReviewAnalyticsController,
        NotificationController,
        RuntimeRunsController,
        RuntimeKeptChecksController,
        RuntimePreviewsController,
        RuntimeOrgAdminController,
        RuntimeAuditController,
        RuntimeSecretsController,
        RuntimeOpsController,
        RuntimeEnvironmentsController,
        RuntimeSettingsController,
        RuntimeEntitlementController,
        SandboxCapacityController,
        RuntimeLlmGatewayController,
        RuntimeSourceTarballController,
        RuntimePublicEvidenceController,
        RuntimePullRequestRunsController,
        TeamCliKeyRepositoriesController,
    ],
    providers: [
        LangfuseShutdownProvider,
        TrialExtensionNotifierService,
        {
            provide: CONDITIONAL_APPROVAL_ACCESS_SERVICE_TOKEN,
            useClass: ConditionalApprovalAccessService,
        },
        GetAreaRiskMapUseCase,
        RuntimeOncallGuard,
        RuntimeReleaseGuard,
        SetTeamCliKeyRepositoriesUseCase,
    ],
})
export class ApiModule {}
