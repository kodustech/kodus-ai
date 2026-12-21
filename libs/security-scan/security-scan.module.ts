import {
    IssuesModel,
    IssuesSchema,
} from '@libs/issues/infrastructure/adapters/repositories/schemas/issues.model';
import { ScanFixReview } from './application/scan-fix-review';
import {
    ScanFixJob,
    ScanFixJobSchema,
} from '@libs/platformData/infrastructure/adapters/repositories/schemas/scan-fix-job.model';
import { AdvisoryMonitor } from '@libs/security-scan/application/advisory-monitor';
import {
    AdvisoryMonitorModel,
    AdvisoryMonitorSchema,
} from './infrastructure/advisory-monitor.model';
import { NotificationModule } from '@libs/notifications/modules/notification.module';
import { ScanNotifications } from './application/scan-notifications';
import { CloudConnections } from './application/cloud-connections';
import { AcceptedRisks } from './application/accepted-risks';
import { DecisionLog } from './application/decision-log';
import { ThreatModels } from './application/threat-models';
import { ReleaseGateUseCase } from './application/release-gate.use-case';
import { TerraformCode } from './application/terraform-code';
import {
    CLOUD_SIGNER_TOKEN,
    createCloudSigner,
} from './infrastructure/cloud-signer';
import { forwardRef, Module } from '@nestjs/common';
import { CodebaseModule } from '@libs/code-review/modules/codebase.module';
import { LinkedRepositories } from './application/linked-repositories';
import { LicenseModule } from '@libs/ee/license/license.module';
import { UserCoreModule } from '@libs/identity/modules/user-core.module';
import { PermissionsModule } from '@libs/identity/modules/permissions.module';
import { ParametersModule } from '@libs/organization/modules/parameters.module';
import { MongooseModule } from '@nestjs/mongoose';

import { JOB_QUEUE_SERVICE_TOKEN } from '@libs/core/workflow/domain/contracts/job-queue.service.contract';
import { WorkflowJobQueueService } from '@libs/core/workflow/infrastructure/workflow-job-queue.service';
import { SandboxModule } from '@libs/sandbox/modules/sandbox.module';
import { PlatformModule } from '@libs/platform/modules/platform.module';
import { PermissionValidationModule } from '@libs/ee/shared/permission-validation.module';
import { AnalyticsModule } from '@libs/analytics/modules/analytics.module';
import { SpendLimitModule } from '@libs/analytics/modules/spend-limit.module';
import { IssuesModule } from '@libs/issues/issues.module';
import { IntegrationConfigModule } from '@libs/integrations/modules/config.module';
import { OrganizationModule } from '@libs/organization/modules/organization.module';

import {
    SecurityScanModel,
    SecurityScanSchema,
} from './infrastructure/security-scan.model';
import {
    SecurityScanCoverageModel,
    SecurityScanCoverageSchema,
} from './infrastructure/security-scan-coverage.model';
import {
    SecurityScanScheduleModel,
    SecurityScanScheduleSchema,
} from './infrastructure/security-scan-schedule.model';
import {
    SECURITY_SCAN_REPOSITORY_TOKEN,
    SecurityScanRepository,
} from './infrastructure/security-scan.repository';
import { SecurityScanJobProcessor } from './application/security-scan-job.processor';
import { StartSecurityScanUseCase } from './application/start-security-scan.use-case';
import { GetSecurityScansUseCase } from './application/get-security-scans.use-case';
import { CancelSecurityScanUseCase } from './application/cancel-security-scan.use-case';
import { DeepScanGate } from './application/deep-scan.gate';
import { SecurityScanSchedulesUseCase } from './application/security-scan-schedules.use-case';
import { LostScanJobs } from './application/lost-scan-jobs';
import {
    SECURITY_SCAN_SCHEDULE_REPOSITORY_TOKEN,
    SecurityScanScheduleRepository,
} from './infrastructure/security-scan-schedule.repository';
import {
    SECURITY_SCAN_QUEUE_PROBE_TOKEN,
    SecurityScanQueueProbe,
} from './infrastructure/security-scan-queue.probe';

@Module({
    imports: [
        NotificationModule,
        MongooseModule.forFeature([
            { name: IssuesModel.name, schema: IssuesSchema },
            { name: ScanFixJob.name, schema: ScanFixJobSchema },
            { name: AdvisoryMonitorModel.name, schema: AdvisoryMonitorSchema },
            { name: SecurityScanModel.name, schema: SecurityScanSchema },
            {
                name: SecurityScanCoverageModel.name,
                schema: SecurityScanCoverageSchema,
            },
            {
                name: SecurityScanScheduleModel.name,
                schema: SecurityScanScheduleSchema,
            },
        ]),
        SandboxModule,
        UserCoreModule,
        forwardRef(() => CodebaseModule),
        forwardRef(() => PermissionsModule),
        forwardRef(() => ParametersModule),
        forwardRef(() => LicenseModule),
        forwardRef(() => PlatformModule),
        forwardRef(() => PermissionValidationModule),
        AnalyticsModule,
        SpendLimitModule,
        forwardRef(() => IssuesModule),
        forwardRef(() => IntegrationConfigModule),
        forwardRef(() => OrganizationModule),
    ],
    providers: [
        ScanFixReview,
        AdvisoryMonitor,
        ScanNotifications,
        CloudConnections,
        AcceptedRisks,
        DecisionLog,
        ThreatModels,
        ReleaseGateUseCase,
        TerraformCode,
        // The key of each cloud connection lives in OpenBao (API_DEEP_SCAN_OPENBAO_*); unset: connections are refused.
        { provide: CLOUD_SIGNER_TOKEN, useFactory: () => createCloudSigner() },
        {
            provide: SECURITY_SCAN_REPOSITORY_TOKEN,
            useClass: SecurityScanRepository,
        },
        // Provided here, as AutomationModule does: importing
        // WorkflowModule.register() would close a cycle (the worker's
        // WorkflowModule imports this module for the job processor).
        // Repositories come from the global WorkflowCoreModule.
        {
            provide: JOB_QUEUE_SERVICE_TOKEN,
            useClass: WorkflowJobQueueService,
        },
        LinkedRepositories,
        SecurityScanJobProcessor,
        {
            provide: SECURITY_SCAN_QUEUE_PROBE_TOKEN,
            useClass: SecurityScanQueueProbe,
        },
        StartSecurityScanUseCase,
        GetSecurityScansUseCase,
        CancelSecurityScanUseCase,
        DeepScanGate,
        {
            provide: SECURITY_SCAN_SCHEDULE_REPOSITORY_TOKEN,
            useClass: SecurityScanScheduleRepository,
        },
        SecurityScanSchedulesUseCase,
        LostScanJobs,
    ],
    exports: [
        ScanFixReview,
        AdvisoryMonitor,
        CloudConnections,
        AcceptedRisks,
        DecisionLog,
        ThreatModels,
        ReleaseGateUseCase,
        SECURITY_SCAN_REPOSITORY_TOKEN,
        SecurityScanJobProcessor,
        StartSecurityScanUseCase,
        GetSecurityScansUseCase,
        CancelSecurityScanUseCase,
        DeepScanGate,
        SecurityScanSchedulesUseCase,
        LostScanJobs,
    ],
})
export class SecurityScanModule {}
