import 'reflect-metadata';

import { NestFactory } from '@nestjs/core';

import { NEST_APP_OPTIONS } from '@libs/core/infrastructure/nest/nest-app-options';
import { credentialsReady } from '@libs/runtime/contracts/container-credentials';

import { loadWorkerConfig } from '../shared/config';
import { assertDegradeConfigured } from '../shared/observability/degrade';
import { RuntimeLogger } from '../shared/observability/logger';
import { setupRuntimeOtel } from '../shared/observability/otel';
import { resolveExecutorIdentity } from './drain/executor-identity';
import { RuntimeWorkerModule } from './runtime-worker.module';

async function bootstrap() {
    // Fails here, before anything connects, on a missing seal key or a bad setting.
    // RUNTIME_EXECUTOR_ID=@auto reads this task's id from the ECS task metadata here, before anything connects.
    const config = await resolveExecutorIdentity(loadWorkerConfig());
    // An evidence bucket signed with the task role: its first credentials before any Run is taken.
    if (config.evidence.s3) await credentialsReady(config.evidence.s3.credentials);
    const logger = new RuntimeLogger('runtime-worker');
    const shutdownOtel = await setupRuntimeOtel({ serviceName: 'runtime-worker', serviceVersion: config.releaseVersion }, config.metricsPort);
    const app = await NestFactory.createApplicationContext(RuntimeWorkerModule.forConfig(config), { ...NEST_APP_OPTIONS, logger });
    app.enableShutdownHooks();
    // The module factories wired degrade while the context was created; assert it before init
    // starts consuming workflows, so no degrade in the consuming window is lost.
    assertDegradeConfigured();
    await app.init();
    logger.write('info', 'runtime-worker consuming workflow.jobs.runtime_run.queue');
    process.once('SIGTERM', () => void shutdownOtel());
}

void bootstrap();
