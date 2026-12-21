import { HumanReviewLabelCron } from './cron/human-review-label.cron';
import { DynamicModule, Module, Provider } from '@nestjs/common';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { ScheduleModule } from '@nestjs/schedule';

import { AnalyticsWarehouseModule } from '@libs/ee/analytics-warehouse';
import { AutomationModule } from '@libs/automation/modules/automation.module';
import { CockpitModule } from '@libs/cockpit/modules/cockpit.module';
import { CodebaseModule } from '@libs/code-review/modules/codebase.module';
import { CodeReviewFeedbackModule } from '@libs/code-review/modules/codeReviewFeedback.module';
import { IncidentModule } from '@libs/core/infrastructure/incident/incident.module';
import { ErrorRateMonitorService } from '@libs/core/infrastructure/metrics/error-rate-monitor.service';
import { MetricsModule } from '@libs/core/infrastructure/metrics/metrics.module';
import { ReviewResponseMonitorService } from '@libs/core/infrastructure/metrics/review-response-monitor.service';
import { WebhookFailureMonitorService } from '@libs/core/infrastructure/metrics/webhook-failure-monitor.service';
import { RabbitMQWrapperModule } from '@libs/core/infrastructure/queue/rabbitmq.module';
import { LangfuseShutdownProvider } from '@libs/core/log/langfuse-shutdown.provider';
import { OUTBOX_RELAY_HEALTH_TOKEN } from '@libs/core/workflow/domain/contracts/outbox-relay-health.contract';
import { OutboxRelayService } from '@libs/core/workflow/infrastructure/outbox-relay.service';
import { WorkflowJobRetentionService } from '@libs/core/workflow/infrastructure/workflow-job-retention.service';
import { isSecurityScanSliceProcess } from '@libs/core/workflow/infrastructure/security-scan-runtime';
import { WorkflowModule } from '@libs/core/workflow/modules/workflow.module';
import { OrganizationModule } from '@libs/organization/modules/organization.module';
import { PlatformModule } from '@libs/platform/modules/platform.module';
import { SharedMongoModule } from '@libs/shared/database/shared-mongo.module';
import { SharedPostgresModule } from '@libs/shared/database/shared-postgres.module';
import { SharedConfigModule } from '@libs/shared/infrastructure/shared-config.module';
import { SharedLogModule } from '@libs/shared/infrastructure/shared-log.module';
import { SharedObservabilityModule } from '@libs/shared/infrastructure/shared-observability.module';
import { SelfHostedBeaconModule } from '@libs/telemetry/modules/self-hosted-beacon.module';
import { TelemetryModule } from '@libs/telemetry/modules/telemetry.module';
import { FeatureGateModule } from '@libs/feature-gate/modules/feature-gate.module';
import { ConditionalApprovalAccessService } from '@libs/code-review/infrastructure/approval/conditional-approval-access.service';
import { CONDITIONAL_APPROVAL_ACCESS_SERVICE_TOKEN } from '@libs/code-review/domain/approval/conditional-approval-access.contract';
import { LicenseModule } from '@libs/ee/license/license.module';
import { PermissionValidationModule } from '@libs/ee/shared/permission-validation.module';
import { ParametersModule } from '@libs/organization/modules/parameters.module';
import { TeamModule } from '@libs/organization/modules/team.module';
import { PlatformDataModule } from '@libs/platformData/platformData.module';
import { SandboxModule } from '@libs/sandbox/modules/sandbox.module';
import { NotificationModule } from '@libs/notifications/modules/notification.module';
import { isKodyRuntimeEnabled } from '@libs/runtime-publish/runtime-feature';
import { RuntimePublishModule } from '@libs/runtime-publish/runtime-publish.module';
import { RuntimePullRequestGateModule } from '@libs/runtime-publish/runtime-pull-request-gate.module';
import { RuntimeTriggerModule } from '@libs/runtime/api/runtime-trigger.module';
import { RuntimeExternalMaintenanceModule } from './runtime-external-maintenance/maintenance.module';
import { isExternalMaintenanceEnabled } from './runtime-external-maintenance/maintenance.cron';

import { AnalyticsClassifierCron } from './cron/analytics-classifier.cron';
import { AnalyticsIngestionCron } from './cron/analytics-ingestion.cron';
import { KodyRulesAutoPauseCron } from './cron/kody-rules-auto-pause.cron';
import { KodyRulesAutoPauseDigestCron } from './cron/kody-rules-auto-pause-digest.cron';
import { SelfHostedBeaconCron } from './cron/self-hosted-beacon.cron';
import { BusinessLogicRecheckCron } from './cron/business-logic-recheck.cron';
import { OrgReportCron } from './cron/org-report.cron';
import { RepoReportCron } from './cron/repo-report.cron';
import { RefreshCodeAreaRiskMapCron } from './cron/refresh-code-area-risk-map.cron';
import { resolveWorkerRole, type WorkerRole } from './worker-role';
import { WorkerDrainService } from './worker-drain.service';
import { WorkerHealthGuardService } from './worker-health-guard.service';

/**
 * Worker boots code-review OR analytics — never both. See
 * `./worker-role.ts` for the contract. Self-hosted telemetry is wired to the
 * code-review role because that is the mandatory worker in every deployment;
 * analytics is optional for community installs.
 */
@Module({})
export class WorkerModule {
    static forRoot(): DynamicModule {
        const role: WorkerRole = resolveWorkerRole();

        const baseImports = [
            ScheduleModule.forRoot(),
            // Same rationale as apps/api/src/api.module.ts: the worker used
            // to inherit EventEmitter2 from CodebaseModule's DryRun import.
            // One root registration keeps @OnEvent handlers — including the
            // CrossProcessEventsBridge — bound exactly once.
            EventEmitterModule.forRoot(),
            SharedConfigModule,
            SharedLogModule,
            SharedObservabilityModule,
            TelemetryModule,
            FeatureGateModule,
            IncidentModule,
            MetricsModule,
            // Both roles read Mongo: code-review writes PR state; analytics
            // reads `pullRequests` for ingestion.
            SharedMongoModule.forRoot(),
        ];

        // The modules the job pipeline needs, for either consuming role.
        const jobImports = [
            CodebaseModule,
            CodeReviewFeedbackModule,
            AutomationModule,
            PlatformModule,
            PlatformDataModule,
            ParametersModule,
            TeamModule,
            OrganizationModule,
            LicenseModule,
            SandboxModule, // provides SANDBOX_LEASE_MANAGER_TOKEN for OutboxRelayService
            NotificationModule,
        ];

        if (role === 'security-scan') {
            return {
                module: WorkerModule,
                imports: [
                    ...baseImports,
                    // The slice host runs every slice of this worker at
                    // once; the parent only claims and heartbeats.
                    SharedPostgresModule.forRoot({
                        poolSize: isSecurityScanSliceProcess() ? 20 : 6,
                    }),
                    RabbitMQWrapperModule.register({
                        enableConsumers: !isSecurityScanSliceProcess(),
                        securityScanOnly: true,
                    }),
                    WorkflowModule.register({ type: 'security-scan-worker' }),
                    ...jobImports,
                ],
                providers: [
                    WorkerDrainService,
                    WorkerHealthGuardService,
                    {
                        provide: CONDITIONAL_APPROVAL_ACCESS_SERVICE_TOKEN,
                        useClass: ConditionalApprovalAccessService,
                    },
                    LangfuseShutdownProvider,
                ] satisfies Provider[],
            };
        }

        if (role === 'code-review') {
            return {
                module: WorkerModule,
                imports: [
                    ...baseImports,
                    SharedPostgresModule.forRoot({ poolSize: 12 }),
                    RabbitMQWrapperModule.register({ enableConsumers: true }),
                    WorkflowModule.register({ type: 'worker' }),
                    ...jobImports,
                    SelfHostedBeaconModule,
                    // Kody Runtime, only where it is on (API_RUNTIME_ENABLED): publishes
                    // the Runtime's comment and check with the product's Git
                    // credentials (ADR-052), turns pull request events into Runs
                    // (PR 2), and lets the webhook handlers record those events
                    // for repositories with a Runtime environment. Off, nothing
                    // consumes the Runtime queues and no outbox row is written;
                    // the queues themselves are declared by the shared topology
                    // (RabbitMQDLQInitializer) on every deployment, and the
                    // Runtime's retry topology only where it is on, on a
                    // channel of its own.
                    ...(isKodyRuntimeEnabled(process.env)
                        ? [
                              RuntimePublishModule,
                              RuntimeTriggerModule,
                              RuntimePullRequestGateModule,
                              ...(isExternalMaintenanceEnabled(process.env)
                                  ? [RuntimeExternalMaintenanceModule]
                                  : []),
                          ]
                        : []),
                ],
                providers: [
                    WorkerDrainService,
                    WorkerHealthGuardService,
                    OutboxRelayService,
                    // Read by the health probe (main.ts): a dead relay loop
                    // makes the worker unhealthy.
                    {
                        provide: OUTBOX_RELAY_HEALTH_TOKEN,
                        useExisting: OutboxRelayService,
                    },
                    ErrorRateMonitorService,
                    ReviewResponseMonitorService,
                    WebhookFailureMonitorService,
                    WorkflowJobRetentionService,
                    SelfHostedBeaconCron,
                    {
                        provide: CONDITIONAL_APPROVAL_ACCESS_SERVICE_TOKEN,
                        useClass: ConditionalApprovalAccessService,
                    },
                    HumanReviewLabelCron,
                    RefreshCodeAreaRiskMapCron,
                    BusinessLogicRecheckCron,
                    LangfuseShutdownProvider,
                ] satisfies Provider[],
            };
        }

        // analytics
        return {
            module: WorkerModule,
            imports: [
                ...baseImports,
                // LLM is needed by the PR-type classifier; the ingestion
                // hot path itself doesn't call any model.
                AnalyticsWarehouseModule.forRoot(),
                // Postgres for cockpit warehouse queries used by the
                // repo/org report crons.
                SharedPostgresModule.forRoot({ poolSize: 4 }),
                // Wired with `enableConsumers: false` because the
                // analytics role does NOT consume queue messages — but
                // OrganizationModule transitively pulls in PlatformModule
                // → WorkflowModule, which provides WorkflowJobQueueService.
                // That service constructor-injects MESSAGE_BROKER_SERVICE_TOKEN
                // and Nest fails to build the DI graph if the token isn't
                // provided, even though analytics never calls enqueue().
                // Wiring the wrapper here costs one idle AMQP connection
                // and unblocks the boot. Refactoring the OrganizationParametersModule
                // → PlatformModule edge is the cleaner long-term fix but
                // is out of scope here.
                RabbitMQWrapperModule.register({ enableConsumers: false }),
                // Cockpit pulls in EmailModule + UserModule for the report
                // email rendering. OrganizationModule is imported separately
                // because the report crons inject ORGANIZATION_SERVICE_TOKEN
                // to fan out across orgs, and CockpitModule doesn't re-export
                // that token.
                CockpitModule,
                OrganizationModule,
                // The PR-type classifier reads the self-hosted org's BYOK model.
                PermissionValidationModule,
            ],
            providers: [
                WorkerDrainService,
                WorkerHealthGuardService,
                AnalyticsIngestionCron,
                AnalyticsClassifierCron,
                OrgReportCron,
                RepoReportCron,
                KodyRulesAutoPauseCron,
                KodyRulesAutoPauseDigestCron,
                LangfuseShutdownProvider,
            ] satisfies Provider[],
        };
    }
}
