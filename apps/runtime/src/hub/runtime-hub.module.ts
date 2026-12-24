import { Inject, Module, OnApplicationShutdown, OnModuleDestroy } from '@nestjs/common';
import { Pool } from 'pg';

import { FileRunStreamStore } from '@libs/runtime/run/adapters/file-run-stream.store';
import { RuntimeMetrics } from '@libs/runtime/telemetry';

import { loadHubConfig, RUNTIME_CONFIG, RUNTIME_PG_POOL, RuntimeConfig } from '../shared/config';
import { pgTransaction } from '../shared/persistence/cell-directory';
import { PgHostPoolReader } from '../shared/persistence/host-pools';
import { PgAdmissionStore } from '../shared/admission/pg-admission-store';
import { PgPhysicalAdmissionDirectory } from '../shared/admission/physical-admission-directory';
import { FleetAuthGuard, WorkerAuthGuard } from '../shared/identity/internal-auth.guard';
import { configureDegrade } from '../shared/observability/degrade';
import { placementLog, RuntimeLogger } from '../shared/observability/logger';
import { PgRunStreamStore } from '@libs/runtime/run/adapters/pg-run-stream.store';
import { ensureDatabase, ensureRuntimeSchema } from '../shared/persistence/runtime-schema';
import { createCa } from './ca/x509';
import { CellGatewayService } from './cell-gateway.service';
import { PgPreviewStore } from '../shared/persistence/preview-store';
import { CellHub } from './cell-hub';
import { CELL_CERT_HOURS } from './enrollment/cell-identity.service';
import { PgHubStore } from './hub-store';
import { InternalController } from './http/internal.controller';
import { FleetInternalController } from './http/fleet.controller';
import { FleetEnrollment } from './enrollment/fleet-enrollment';
import { PgFleetTokenStore } from './enrollment/pg-fleet-token.store';
import { FleetTokenLedger } from '@libs/runtime/contracts/fleet-token';
import { PublicCellController } from './http/public-cell.controller';
import { TraceContextInterceptor } from './http/trace-context.interceptor';
import { PgMachineMinuteStore } from './claims/pg-machine-minutes.store';
import { loadOpenBaoClaimTokensConfig, OpenBaoClaimSecretTokens, startClaimSecretTokens } from './claims/claim-secret-tokens';
import { PgClaimTokenAccessors } from './claims/pg-claim-token-accessors';
import { PgOrgSecretRefs } from './claims/org-secret-refs';
import { imageStoreProviders } from './claims/image-store-providers';
import { PgImageStoreBook } from './claims/pg-image-store.book';
import { PgPoolImageStores } from '../shared/persistence/host-pools';

/** The product Postgres the org secrets' references are read from (names and hosts only), when configured. */
export const PRODUCT_SECRETS_POOL = Symbol('PRODUCT_SECRETS_POOL');

/** The CA from config; an ephemeral one only in the test-only plaintext mode (no cell can then use mTLS). */
function hubCa(c: RuntimeConfig) {
    if (c.tls?.caKey) return { certPem: c.tls.ca, keyPem: c.tls.caKey };
    if (c.testOnlyPlaintext) return createCa('ephemeral test CA');
    throw new Error('RUNTIME_TLS_CA and RUNTIME_TLS_CA_KEY are required (or RUNTIME_TEST_ONLY_PLAINTEXT=1 in tests)');
}

export const HUB_LOGGER = Symbol('HUB_LOGGER');

/** The hub's OpenBao claim tokens and their sweep, or null when claims carry no secrets token. */
export const CLAIM_SECRET_TOKENS = Symbol('CLAIM_SECRET_TOKENS');
type ClaimSecretTokensAtStart = { tokens: OpenBaoClaimSecretTokens; stop(): void } | null;

@Module({
    controllers: [PublicCellController, InternalController, FleetInternalController],
    providers: [
        { provide: RUNTIME_CONFIG, useFactory: () => loadHubConfig() },
        { provide: HUB_LOGGER, useFactory: () => new RuntimeLogger('runtime-hub') },
        {
            provide: RUNTIME_PG_POOL,
            inject: [RUNTIME_CONFIG],
            useFactory: async (c: RuntimeConfig) => {
                await ensureDatabase(c.databaseUrl);
                const pool = new Pool({ connectionString: c.databaseUrl, max: 10, ...(c.durableAdmission ? { connectionTimeoutMillis: 5000 } : {}) });
                await ensureRuntimeSchema(pool);
                return pool;
            },
        },
        {
            provide: PRODUCT_SECRETS_POOL,
            inject: [RUNTIME_CONFIG],
            useFactory: (c: RuntimeConfig) => (c.productSecretsReadUrl ? new Pool({ connectionString: c.productSecretsReadUrl, max: 2, connectionTimeoutMillis: 5000 }) : null),
        },
        {
            // The hub's own OpenBao AppRole (RUNTIME_OPENBAO_*). A store still on the old per-org policy model stops the
            // hub here (docs/runtime/sandbox.md); without RUNTIME_OPENBAO_ADDR claims carry no secrets token.
            provide: CLAIM_SECRET_TOKENS,
            inject: [RUNTIME_PG_POOL, HUB_LOGGER, PRODUCT_SECRETS_POOL],
            useFactory: async (pool: Pool, logger: RuntimeLogger, secretsPool: Pool | null): Promise<ClaimSecretTokensAtStart> => {
                const openBao = secretsPool ? loadOpenBaoClaimTokensConfig() : undefined;
                if (secretsPool && !openBao) logger.write('warn', 'RUNTIME_OPENBAO_ADDR is not set: a cell that holds no OpenBao identity gets claims without the secrets token, and its injector refuses their secrets.');
                if (!openBao) return null;
                const tokens = new OpenBaoClaimSecretTokens(openBao, Date.now, undefined, new PgClaimTokenAccessors(pool));
                const started = await startClaimSecretTokens(tokens, { log: (level, msg, fields) => logger.write(level, msg, fields), sweepEveryMs: openBao.sweepEveryMs });
                return { tokens, stop: started.stop };
            },
        },
        {
            provide: CellHub,
            inject: [RUNTIME_CONFIG, RUNTIME_PG_POOL, HUB_LOGGER, PRODUCT_SECRETS_POOL, CLAIM_SECRET_TOKENS],
            useFactory: async (c: RuntimeConfig, pool: Pool, logger: RuntimeLogger, secretsPool: Pool | null, claimTokens: ClaimSecretTokensAtStart) => {
                // The directory is this process's: the purge removes an organization's stream files through it, with either store.
                const streamFiles = new FileRunStreamStore(c.streamDir);
                const streams = c.streamStore === 'postgres' ? new PgRunStreamStore(pool) : streamFiles;
                const metrics = new RuntimeMetrics();
                const secretTokens = claimTokens?.tokens;
                // Survived failures are counted and logged (degrade.ts); production refuses to start without this.
                configureDegrade({ log: logger.child('Degrade'), metrics });
                const hub = new CellHub(new PgHubStore(pool), streams, metrics, {
                    replicaId: c.replicaId,
                    replicaUrl: c.replicaUrl,
                    ca: hubCa(c),
                    allowInsecureCells: c.allowInsecureCells,
                    logger: logger.child('CellHub'),
                    streamFiles,
                    machineMinutes: { store: new PgMachineMinuteStore(pool), limitMinutes: c.machineMinutesPerOrgDay },
                    sandboxMemoryMb: c.sandboxMemoryMb,
                    // The same store the source relay reads: without it the hub refuses a staged source before recording or sending.
                    ...(c.sourceStore ? { sourceStore: c.sourceStore } : {}),
                    imageStore: { book: new PgImageStoreBook(pool), pools: new PgPoolImageStores(pool), providerFor: imageStoreProviders(c.imageStoreSigningKey), waitMs: c.prImageWaitMs },
                    ...(c.previewTunnelUrl ? { preview: { tunnelUrl: c.previewTunnelUrl, tickets: new PgPreviewStore(pool) } } : {}),
                    ...(secretsPool ? { secrets: new PgOrgSecretRefs(secretsPool) } : {}),
                    // The hub's own OpenBao AppRole (RUNTIME_OPENBAO_*): it mints the per-claim token a cell reads that claim's secrets with.
                    ...(secretTokens ? { secretTokens } : {}),
                    ...(c.durableAdmission ? { admission: {
                        ownership: new PgAdmissionStore(pool),
                        directory: new PgPhysicalAdmissionDirectory(pool, { sharedClaimCap: c.orgSharedClaimCap, inTransaction: pgTransaction(pool), pools: new PgHostPoolReader(pool), log: placementLog('runtime-hub') }),
                    } } : {}),
                });
                if (c.allowInsecureCells) logger.write('warn', 'RUNTIME_DEV_ALLOW_INSECURE_CELLS=1: cells with isolation none are accepted. Never in production.');
                // Managed certificates from the CA are short; the row's expiry is the CA's own bound (24 h after boot, renewed by the cell).
                await hub.ensureManagedCells(c.managedCells, new Date(Date.now() + CELL_CERT_HOURS * 3_600_000).toISOString());
                // Pins and revoked serials are in memory before the port opens: until then handshakeAllowed refuses every certificate.
                await hub.refreshPins();
                return hub;
            },
        },
        {
            // runtime-fleet's door to cell identity (docs/runtime/host-providers.md §8.1); FleetAuthGuard admits only its CN.
            provide: FleetEnrollment,
            inject: [RUNTIME_PG_POOL, HUB_LOGGER, CellHub],
            useFactory: (pool: Pool, logger: RuntimeLogger, hub: CellHub) =>
                new FleetEnrollment(new PgHubStore(pool), new FleetTokenLedger(new PgFleetTokenStore(pool)), (level, msg, fields) => logger.write(level, msg, fields), hub.connections),
        },
        WorkerAuthGuard,
        FleetAuthGuard,
        TraceContextInterceptor,
        CellGatewayService,
    ],
})
export class RuntimeHubModule implements OnModuleDestroy, OnApplicationShutdown {
    constructor(
        @Inject(RUNTIME_PG_POOL) private readonly pool: Pool,
        @Inject(PRODUCT_SECRETS_POOL) private readonly secretsPool: Pool | null,
        @Inject(CLAIM_SECRET_TOKENS) private readonly claimTokens: ClaimSecretTokensAtStart,
    ) {}

    onModuleDestroy() {
        this.claimTokens?.stop();
    }

    async onApplicationShutdown() {
        // Pool end on shutdown: a connection that fails to close goes with the process, and the second pool still ends.
        await this.pool.end().catch(() => undefined);
        await this.secretsPool?.end().catch(() => undefined);
    }
}
