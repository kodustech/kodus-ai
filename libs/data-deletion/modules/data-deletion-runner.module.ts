import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';

import { analyticsPostgresConfigLoader } from '@libs/core/infrastructure/config/loaders/analytics-postgres.config.loader';

import { EmailModule } from '@libs/common/email/email.module';
import { McpCoreModule } from '@libs/mcp-server/mcp-core.module';
import { PlatformCoreModule } from '@libs/platform/modules/platform-core.module';
import { RuntimeApiModule } from '@libs/runtime/api/runtime-api.module';
import { isKodyRuntimeEnabled } from '@libs/runtime-publish/runtime-feature';
import { EXECUTOR_LIVENESS_TOKEN } from '@libs/data-deletion/domain/contracts/executor-liveness.contract';
import { ResendSentEmails } from '@libs/data-deletion/infrastructure/external/resend-sent-emails';
import { DELETION_STEPS_TOKEN } from '@libs/data-deletion/infrastructure/runner/deletion-step';
import { EcsExecutorLiveness } from '@libs/data-deletion/infrastructure/runner/ecs-executor-liveness';
import { OrganizationDeletionRunner } from '@libs/data-deletion/infrastructure/runner/organization-deletion.runner';
import {
    BillingCloseStep,
    BillingPurgeStep,
    FreezeStep,
} from '@libs/data-deletion/infrastructure/runner/steps/billing.steps';
import { DrainStep } from '@libs/data-deletion/infrastructure/runner/steps/drain.step';
import { ExternalStep } from '@libs/data-deletion/infrastructure/runner/steps/external.step';
import { GitStep } from '@libs/data-deletion/infrastructure/runner/steps/git.step';
import { McpStep } from '@libs/data-deletion/infrastructure/runner/steps/mcp.step';
import { MongoStep } from '@libs/data-deletion/infrastructure/runner/steps/mongo.step';
import { NotifyStep } from '@libs/data-deletion/infrastructure/runner/steps/notify.step';
import { PostgresStep } from '@libs/data-deletion/infrastructure/runner/steps/postgres.step';
import { RuntimeStep } from '@libs/data-deletion/infrastructure/runner/steps/runtime.step';
import { VerifyStep } from '@libs/data-deletion/infrastructure/runner/steps/verify.step';
import { WarehouseStep } from '@libs/data-deletion/infrastructure/runner/steps/warehouse.step';
import {
    TypeOrmWarehouseConnection,
    WAREHOUSE_CONNECTION_TOKEN,
} from '@libs/data-deletion/infrastructure/warehouse/warehouse-connection';

import { DataDeletionModule } from './data-deletion.module';

const STEPS = [
    FreezeStep,
    BillingCloseStep,
    DrainStep,
    GitStep,
    McpStep,
    RuntimeStep,
    ExternalStep,
    MongoStep,
    PostgresStep,
    WarehouseStep,
    VerifyStep,
    NotifyStep,
    BillingPurgeStep,
];

/**
 * The organization deletion runner (worker). Steps run in this order: the
 * billing freeze and close, the drain, provider cleanup, mcp-manager, the
 * Kody Runtime (before Postgres drops its secret ids), external processors
 * (while users still exist), Mongo, Postgres, the
 * analytics warehouse, the delayed verify, the completion email, and billing's purge after Stripe's
 * retry window.
 */
@Module({
    imports: [
        DataDeletionModule,
        PlatformCoreModule,
        McpCoreModule,
        EmailModule,
        ConfigModule.forFeature(analyticsPostgresConfigLoader),
        // The Runtime's purge, where the Runtime is on (as in the worker module).
        ...(isKodyRuntimeEnabled(process.env) ? [RuntimeApiModule] : []),
    ],
    providers: [
        ...STEPS,
        {
            provide: DELETION_STEPS_TOKEN,
            inject: STEPS,
            useFactory: (...steps: unknown[]) => steps,
        },
        { provide: EXECUTOR_LIVENESS_TOKEN, useClass: EcsExecutorLiveness },
        {
            provide: WAREHOUSE_CONNECTION_TOKEN,
            useClass: TypeOrmWarehouseConnection,
        },
        ResendSentEmails,
        OrganizationDeletionRunner,
    ],
    exports: [OrganizationDeletionRunner],
})
export class DataDeletionRunnerModule {}
