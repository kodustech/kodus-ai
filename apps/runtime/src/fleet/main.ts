import 'reflect-metadata';

import { NestFactory } from '@nestjs/core';
import { Pool } from 'pg';

import { NEST_APP_OPTIONS } from '@libs/core/infrastructure/nest/nest-app-options';

import { loadFleetApplyConfig, loadFleetConfig } from '../shared/config';
import { assertDegradeConfigured } from '../shared/observability/degrade';
import { RuntimeLogger } from '../shared/observability/logger';
import { setupRuntimeOtel } from '../shared/observability/otel';
import { ensureRuntimeSchema } from '../shared/persistence/runtime-schema';
import { runFleetCommand } from './fleet-command';
import { PgPoolSpecWriter } from './pool-apply';
import { RuntimeFleetModule } from './runtime-fleet.module';

async function bootstrap() {
    // Fails here, before anything connects, on a missing seal key, installation or hub URL.
    const config = loadFleetConfig();
    const logger = new RuntimeLogger('runtime-fleet');
    const shutdownOtel = await setupRuntimeOtel({ serviceName: 'runtime-fleet', serviceVersion: config.releaseVersion }, config.metricsPort);
    const app = await NestFactory.createApplicationContext(RuntimeFleetModule.forConfig(config), { ...NEST_APP_OPTIONS, logger });
    app.enableShutdownHooks();
    // The module wired degrade while the context was created; assert it before the loops start.
    assertDegradeConfigured();
    await app.init();
    process.once('SIGTERM', () => void shutdownOtel());
}

/** `runtime-fleet apply -f <dir>`, or `apply` with RUNTIME_FLEET_POOLS (§5.2): writes pool specs and exits; it starts no loop and holds no provider key. */
async function command(argv: string[]) {
    const config = loadFleetApplyConfig();
    const code = await runFleetCommand(argv, {
        writer: async () => {
            const pool = new Pool({ connectionString: config.databaseUrl, max: 1, connectionTimeoutMillis: 5000 });
            await ensureRuntimeSchema(pool);
            return new PgPoolSpecWriter(pool);
        },
        out: (line) => process.stdout.write(`${line}\n`),
        err: (line) => process.stderr.write(`${line}\n`),
        allowFake: config.allowFake,
        poolsFromEnv: config.poolsFromEnv,
    });
    process.exit(code);
}

const argv = process.argv.slice(2);
if (argv.length) void command(argv);
else void bootstrap();
