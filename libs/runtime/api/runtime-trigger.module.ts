import { forwardRef, Module } from '@nestjs/common';

import { createLogger } from '@libs/core/log/logger';
import { CodeManagementService } from '@libs/platform/infrastructure/adapters/services/codeManagement.service';
import { PlatformModule } from '@libs/platform/modules/platform.module';
import { IntegrationConfigRepositoryResolver } from '@libs/runtime-publish/infrastructure/integration-config-repository.resolver';
import { type ISandboxProvider, SANDBOX_PROVIDER_TOKEN } from '@libs/sandbox/domain/contracts/sandbox.provider';
import { SandboxModule } from '@libs/sandbox/modules/sandbox.module';

import { RuntimeE2eRepair } from './application/e2e-repair/e2e-repair.service';
import { RUNTIME_E2E_REPAIR_CONFIG, RUNTIME_E2E_REPAIR_READER, RUNTIME_REPAIR_COMMENTS, RUNTIME_REPAIR_WORKSPACES } from './domain/e2e-repair';
import { CodeManagementRepairComments, SandboxRepairWorkspaces } from './infrastructure/e2e-repair.adapters';
import { PgE2eRepairReader } from './infrastructure/pg-e2e-repair.reader';
import { loadE2eRepairConfig } from './infrastructure/runtime-api.config';
import { RuntimeE2eRepairCron } from './infrastructure/runtime-e2e-repair.cron';
import { RuntimePushSetupCron } from './infrastructure/runtime-push-setup.cron';
import { RuntimeReadDb } from './infrastructure/runtime-read-db';
import { RuntimeTriggerConsumer } from './infrastructure/runtime-trigger.consumer';
import { RuntimeWebhookReconcilerCron } from './infrastructure/runtime-webhook-reconciler.cron';
import { RuntimeApiModule } from './runtime-api.module';

/**
 * The product worker's side of the PR trigger (PR 2): consumes the pull
 * request events the webhook handler wrote and enqueues Runs. Only the worker
 * imports it, so the API never subscribes to the queue. The lost-webhook
 * reconciler is scheduled here too (off unless API_RUNTIME_WEBHOOK_RECONCILER_ENABLED=true), and so is the drain of the
 * setups a default-branch push held back (RuntimePushSetupCron), and Kody's repair of e2e tests that fail on main
 * (RuntimeE2eRepairCron, off unless API_RUNTIME_E2E_REPAIR_ENVIRONMENTS names an environment).
 */
@Module({
    imports: [RuntimeApiModule, forwardRef(() => PlatformModule), forwardRef(() => SandboxModule)],
    providers: [
        RuntimeTriggerConsumer,
        RuntimeWebhookReconcilerCron,
        RuntimePushSetupCron,
        { provide: RUNTIME_E2E_REPAIR_CONFIG, useFactory: () => loadE2eRepairConfig(process.env, (message) => createLogger('RuntimeE2eRepair').error({ message, context: 'RuntimeE2eRepair' })) },
        { provide: RUNTIME_E2E_REPAIR_READER, inject: [RuntimeReadDb], useFactory: (db: RuntimeReadDb) => new PgE2eRepairReader(db) },
        {
            provide: RUNTIME_REPAIR_WORKSPACES,
            inject: [SANDBOX_PROVIDER_TOKEN, CodeManagementService, IntegrationConfigRepositoryResolver],
            useFactory: (sandboxes: ISandboxProvider, codeManagement: CodeManagementService, repositories: IntegrationConfigRepositoryResolver) =>
                new SandboxRepairWorkspaces(sandboxes, codeManagement, repositories),
        },
        {
            provide: RUNTIME_REPAIR_COMMENTS,
            inject: [CodeManagementService, IntegrationConfigRepositoryResolver],
            useFactory: (codeManagement: CodeManagementService, repositories: IntegrationConfigRepositoryResolver) => new CodeManagementRepairComments(codeManagement, repositories),
        },
        RuntimeE2eRepair,
        RuntimeE2eRepairCron,
    ],
})
export class RuntimeTriggerModule {}
