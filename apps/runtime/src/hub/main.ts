import 'reflect-metadata';

import { credentialsReady } from '@libs/runtime/contracts/container-credentials';

import { loadHubConfig } from '../shared/config';
import { assertDegradeConfigured } from '../shared/observability/degrade';
import { RuntimeLogger } from '../shared/observability/logger';
import { setupRuntimeOtel } from '../shared/observability/otel';
import { createRuntimeHubApp, listenRuntimeHub } from './hub-app';

async function bootstrap() {
    const config = loadHubConfig();
    if (config.sourceStore) await credentialsReady(config.sourceStore.credentials);
    const logger = new RuntimeLogger('runtime-hub');
    const shutdownOtel = await setupRuntimeOtel({ serviceName: 'runtime-hub', serviceInstanceId: config.replicaId }, config.metricsPort);
    const { app, mtls } = await createRuntimeHubApp(config, logger);
    app.enableShutdownHooks();
    // The CellHub factory wired degrade; production does not run without it.
    assertDegradeConfigured();
    const listeners = await listenRuntimeHub(app, config);
    logger.write('info', 'runtime-hub listening', {
        replicaId: config.replicaId,
        publicPort: config.hubPort,
        internalPort: config.internalPort,
        transport: mtls ? 'mTLS' : 'PLAINTEXT test mode',
    });
    process.once('SIGTERM', () => void listeners.close().then(shutdownOtel));
}

void bootstrap();
