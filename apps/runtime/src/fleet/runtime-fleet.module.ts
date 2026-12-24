import { DynamicModule, Inject, Injectable, Module, Optional, OnApplicationBootstrap, OnApplicationShutdown } from '@nestjs/common';
import { Pool } from 'pg';

import { FakeHostProvider } from '@libs/runtime/fleet/fake-provider';
import type { HostProvider } from '@libs/runtime/fleet/host-provider';
import { cellBaseOf } from '@libs/runtime/fleet/pool';
import { RuntimeMetrics } from '@libs/runtime/telemetry';

import { type FleetConfig, RUNTIME_CONFIG, RUNTIME_PG_POOL } from '../shared/config';
import { configureDegrade, degrade } from '../shared/observability/degrade';
import { RuntimeLogger } from '../shared/observability/logger';
import { PgDistributedLocks } from '../shared/persistence/locks';
import { ensureDatabase, ensureRuntimeSchema } from '../shared/persistence/runtime-schema';
import { FleetEngine, pruneFleetHistory } from './fleet-engine';
import { FleetReconciler } from './fleet-reconciler';
import { PgEgressHostsReader } from './egress-hosts';
import { PgFleetStore } from './fleet-store';
import { fleetPost, HubFleetClient } from './hub-fleet-client';
import type { TemplateResolver } from './per-run-host';
import { Agent37HostProvider } from './providers/agent37/agent37-provider';
import { ProviderRegistry } from './providers/registry';
import { PgTemplateSetupStore } from '@libs/runtime/run/adapters/pg-template-setup.store';
import { PgEnvironmentSetupReads } from '@libs/runtime/run/adapters/pg-environment-setup.store';
import { boundKeyOfSetup } from '@libs/runtime/placement/candidate-pools';
import { EnvironmentRecordBakeProbe, SetupRecordBakeProbe } from './template/bake-probe';
import { SetupHost, type HostSealer } from './template/setup-host';
import { HubHostSealer } from './template/hub-host-sealer';
import { buildEnvironmentTemplate } from './template/build-template';
import { PgSpareHostStore } from './spare-hosts';
import { PgKeptBuildHostStore } from './template/kept-build-hosts';
import { KeptBuildHostSweep } from './template/kept-build-hosts-sweep';
import { fleetTemplateTrigger } from './template/fleet-template-trigger';
import { RequestingSetupHost, type TemplateBuildTrigger, type TemplateSetupRequester, TriggeringTemplateResolver } from './template/template-trigger';
import { PgSetupCandidates } from './template/setup-candidates-store';
import { FLEET_GAUGE_FRESH_MS, FleetMetrics } from './fleet-metrics';
import { TemplateRebuildPass } from './template/template-rebuild';
import { PgTemplateSetupRequester } from './template/pg-template-setup-requester';
import { PgTemplateStore, StoreTemplateResolver } from './template/template-store';
import { BASE_REVISION_TTL_MS, baseRevisionCache } from './template/base-revision-cache';

// runtime-fleet (docs/runtime/host-providers.md §4.1): the reconcile loop and
// the host workflows. It holds the provider credentials and nothing else of
// value: no Git credential, no product data, no cell identity of its own.

/** How often the fleet looks for default-branch setups that ended with a fingerprint no template holds. */
const TEMPLATE_REBUILD_INTERVAL_MS = 60_000;
/** How often kept build hosts past their idle days are ended (docs/runtime/host-providers.md section 8.2.3). */
const KEPT_SWEEP_INTERVAL_MS = 10 * 60_000;

export const FLEET_LOGGER = Symbol('FLEET_LOGGER');
export const FLEET_TEMPLATES = Symbol('FLEET_TEMPLATES');
/** The `HostSealer` that makes a template host's disk safe to save (stops the cell, removes identity, token file and /tmp). Absent: the hub-to-cell seal adapter (HubHostSealer: cell.seal through the hub's fleet route) is used. */
export const FLEET_HOST_SEALER = Symbol('FLEET_HOST_SEALER');
/** The `TemplateSetupRequester` that asks the setup request path for an environment's setup on its template host. Absent: no template is built. */
export const FLEET_TEMPLATE_SETUP_REQUESTER = Symbol('FLEET_TEMPLATE_SETUP_REQUESTER');

/** The providers this config holds: agent37 when its key is configured, the fake one only in dev. */
export function providersOf(config: FleetConfig, extra: HostProvider[] = []): ProviderRegistry {
    return new ProviderRegistry([
        ...(config.agent37 ? [new Agent37HostProvider({ ...config.agent37, installation: config.installation, platformHosts: config.platformHosts })] : []),
        ...(config.fakeProvider ? [new FakeHostProvider({ installation: config.installation, startState: 'running' })] : []),
        ...extra,
    ]);
}

@Injectable()
class FleetRunner implements OnApplicationBootstrap, OnApplicationShutdown {
    private engine?: FleetEngine;
    private reconciler?: FleetReconciler;
    private rebuildTimer?: NodeJS.Timeout;
    private keptTimer?: NodeJS.Timeout;
    /** The fleet's own signals (fleet-metrics.ts): provider refusals, template builds, pools that take no host, saved snapshots. */
    private readonly metrics: FleetMetrics;
    /** Started by a Run's demand and by the rebuild pass (`TemplateRebuildPass`), which finds the setups that ended with a new fingerprint. */
    templateTrigger?: TemplateBuildTrigger;

    constructor(
        @Inject(RUNTIME_CONFIG) private readonly config: FleetConfig,
        @Inject(RUNTIME_PG_POOL) private readonly pool: Pool,
        @Inject(FLEET_LOGGER) private readonly logger: RuntimeLogger,
        @Inject(FLEET_TEMPLATES) private readonly templates: TemplateResolver | null,
        @Inject(ProviderRegistry) private readonly providers: ProviderRegistry,
        @Optional() @Inject(FLEET_HOST_SEALER) private readonly sealer?: HostSealer | null,
        @Optional() @Inject(FLEET_TEMPLATE_SETUP_REQUESTER) private readonly requester?: TemplateSetupRequester | null,
    ) {
        // Fresh for three reconcile intervals at least: a gauge never blinks out between two passes.
        this.metrics = new FleetMetrics(undefined, Date.now, Math.max(FLEET_GAUGE_FRESH_MS, 3 * config.reconcileIntervalMs));
    }

    async onApplicationBootstrap() {
        const c = this.config;
        await ensureDatabase(c.systemDatabaseUrl);
        const store = new PgFleetStore(this.pool);
        const tls = c.tls?.workerCert && c.tls.workerKey ? { cert: c.tls.workerCert, key: c.tls.workerKey, ca: c.tls.ca } : undefined;
        const hub = new HubFleetClient(c.hubUrl, fleetPost({ tls, testOnlyToken: c.testOnlyPlaintext?.fleetToken }));
        const log = (msg: string, fields: Record<string, unknown>) => this.logger.write('info', msg, fields);
        const templateStore = new PgTemplateStore(this.pool);
        const keptHosts = new PgKeptBuildHostStore(this.pool);
        // Stopped spare hosts (docs §7.0.2): only where a pool sets perRun.spares; the store is read by the orphan pass either way.
        const spareStore = new PgSpareHostStore(this.pool);
        // What a class with a provider network policy adds to its own list: the recommended list and the environment's approvals.
        const egressHosts = new PgEgressHostsReader(this.pool);
        let templates: TemplateResolver = this.templates ?? new StoreTemplateResolver(templateStore);
        // What warm hosts read: the same rows, never the resolver that starts a build for an environment with no template.
        const warmTemplates: TemplateResolver = this.templates ?? new StoreTemplateResolver(templateStore);
        // The environment template builder runs only where it can seal a host and ask for the setup on it.
        // The image provider (agent37) builds the environment templates.
        const imageProvider = this.providers.get('agent37');
        if (imageProvider && this.requester && !this.templates) {
            // A template build's own setup record (runtime_template_setups, by setup key): only the bake probe reads it.
            const templateSetups = new PgTemplateSetupStore(this.pool);
            const allImagePools = async () => (await store.controlledPools()).pools.filter((p) => p.pool.provider === imageProvider.kind && p.pool.lifecycle === 'perRun').map((p) => ({ poolId: p.poolId, pool: p.pool, maxHosts: p.status.maxHosts }));
            const imagePoolsOf = async (organizationId: string) => (await allImagePools()).filter((p) => !p.pool.admission || p.pool.admission.allowOrgs.includes(organizationId));
            const poll = { sleep: (ms: number) => new Promise<void>((r) => setTimeout(r, ms)), attempts: 360, intervalMs: 10_000 };
            const setupHostDeps = {
                provider: imageProvider,
                hub,
                probe: new SetupRecordBakeProbe(templateSetups),
                sealer: this.sealer ?? new HubHostSealer({ hub, poll: { sleep: poll.sleep, attempts: 40, intervalMs: 3_000 } }),
                poolOf: async (poolId: string) => (await store.pool(poolId))?.pool,
                installation: c.installation,
                bootstrap: { hubUrl: c.hubPublicUrl, hubCa: c.hubCa, ...(c.hostVault ? { vault: c.hostVault } : {}) },
                poll,
                log,
                egressHosts,
            };
            const setupHosts = new RequestingSetupHost(new SetupHost(setupHostDeps), this.requester);
            // A host the environment's own setup ran on (docs/runtime/host-providers.md section 8.2.4): its bake is read from the environment's record, not a template setup's.
            const adoptedHosts = new SetupHost({ ...setupHostDeps, probe: new EnvironmentRecordBakeProbe(new PgEnvironmentSetupReads(this.pool)) });
            const trigger = fleetTemplateTrigger(this.pool, {
                store: templateStore,
                // Only the image provider's pools: a pool of another provider builds no template here.
                poolOf: async (poolId) => {
                    const p = await store.pool(poolId);
                    return p && p.pool.provider === imageProvider.kind ? { poolId, pool: p.pool } : null;
                },
                imagePoolsOf,
                // The rebuild pass leaves a setup whose own per-run host is still up: its workflow offers the host to the build as it ends.
                // Only a host the build can adopt (the image provider's): a setup host of any other pool ends with its setup and builds nothing.
                setupHostLive: (rec) => store.hostLiveForBoundKey(boundKeyOfSetup(rec.organizationId, rec.key), imageProvider.kind),
                // A Run's demand retries a template that failed on an older revision of the cell base (rebuilt under its name).
                // Cached a minute per base: every Run of an environment with no template asks it, and a base is rebuilt rarely.
                baseRevisionOf: baseRevisionCache(imageProvider.images, BASE_REVISION_TTL_MS),
                build: (req) => buildEnvironmentTemplate(req, { store: templateStore, kept: keptHosts, provider: imageProvider, setupHosts, adoptedHosts, cellBase: cellBaseOf(req.pool.hostClass) ?? '', poll, log }),
                log,
                metrics: this.metrics,
            });
            templates = new TriggeringTemplateResolver(templates, trigger);
            this.templateTrigger = trigger;
            const pass = new TemplateRebuildPass(new PgDistributedLocks(this.pool), { setups: new PgSetupCandidates(this.pool), templates: templateStore, freshness: c.templateFreshness,
                imagePools: allImagePools,
                // A setup host the provider lists as gone or failed (or does not list) belongs to no live build.
                liveSetupHosts: async () => {
                    try {
                        const live = (await imageProvider.list({ installation: c.installation })).filter((h) => h.state !== 'gone' && h.state !== 'failed');
                        // A resumed kept host keeps the tag it was created with; the build running on it is enrolled under its own id.
                        const resumed = new Map<string, string>();
                        for (const k of await keptHosts.all()) if (k.buildHostId) resumed.set(k.hostTag, k.buildHostId);
                        return new Set(live.flatMap((h): string[] => (h.tags.host ? [h.tags.host, ...(resumed.has(h.tags.host) ? [resumed.get(h.tags.host)!] : [])] : [])));
                    } catch (error) {
                        // Unknown, not empty: the pass skips this tick. Counted, not lost.
                        degrade('template_setup_host_live', error);
                        return null;
                    }
                },
                trigger, images: imageProvider.images, metrics: this.metrics, now: () => Date.now(), log });
            this.rebuildTimer = setInterval(() => void pass.tick(), TEMPLATE_REBUILD_INTERVAL_MS);
            this.rebuildTimer.unref?.();
            const keptSweep = new KeptBuildHostSweep({ store: keptHosts, provider: imageProvider, pools: allImagePools, log });
            this.keptTimer = setInterval(() => void keptSweep.tick().catch((e) => log('template.kept_sweep_failed', { error: (e as Error).name })), KEPT_SWEEP_INTERVAL_MS);
            this.keptTimer.unref?.();
        }
        this.engine = new FleetEngine(c, {
            store,
            hub,
            providerFor: (k) => this.providers.get(k),
            // A Run host starts from its environment's ready template on its pool (runtime_env_templates).
            templates,
            warmTemplates,
            installation: c.installation,
            bootstrap: { hubUrl: c.hubPublicUrl, hubCa: c.hubCa, ...(c.hostVault ? { vault: c.hostVault } : {}) },
            sealKey: c.secretSealKey,
            egressHosts,
            spares: spareStore,
            metrics: this.metrics,
            log: (msg, fields) => this.logger.write('warn', msg, fields),
            // An environment setup's host is adopted by its template build, where templates are built (§8.2.4); elsewhere it ends as any per-run host.
            ...(this.templateTrigger ? { adopter: { adopt: (req) => this.templateTrigger!.adoptSetupHost(req), ended: (req) => this.templateTrigger!.setupHostEnded(req) } } : {}),
        });
        await this.engine.launch();
        const engine = this.engine;
        this.reconciler = new FleetReconciler(
            new PgDistributedLocks(this.pool),
            { store, start: (input) => engine.start(input), providerFor: (k) => this.providers.get(k), installation: c.installation, now: () => Date.now(), log, hub, templates: warmTemplates, // A kept build host is named by its row, in use or stopped: never an orphan.
            templateSetupHosts: async () => [...(await templateStore.buildingSetupHosts()), ...(await keptHosts.all()).map((k) => k.hostTag)], metrics: this.metrics, orgMinHosts: c.orgMinHosts,
            spares: { store: spareStore, installation: c.installation, recentEnvironments: (poolId, withinMs) => store.recentEnvironments(poolId, withinMs), templates: warmTemplates, egressHosts, sleep: (ms) => new Promise<void>((r) => setTimeout(r, ms)), log } },
            c.reconcileIntervalMs,
            { prune: (now) => pruneFleetHistory(store, now) },
            () => store.newestOpenDemand(),
        );
        this.reconciler.start();
        this.logger.write('info', 'runtime-fleet started', { installation: c.installation, providers: this.providers.kinds() });
    }

    async onApplicationShutdown() {
        this.reconciler?.stop();
        if (this.rebuildTimer) clearInterval(this.rebuildTimer);
        if (this.keptTimer) clearInterval(this.keptTimer);
        await this.engine?.shutdown();
        await this.pool.end().catch(() => undefined);
    }
}

@Module({})
export class RuntimeFleetModule {
    static forConfig(config: FleetConfig, opts: { templates?: TemplateResolver; providers?: HostProvider[] } = {}): DynamicModule {
        return {
            module: RuntimeFleetModule,
            providers: [
                { provide: RUNTIME_CONFIG, useValue: config },
                {
                    provide: FLEET_LOGGER,
                    useFactory: () => {
                        const logger = new RuntimeLogger('runtime-fleet');
                        // Survived failures (spare hosts, template setup hosts) are counted and logged (degrade.ts); main.ts asserts it.
                        configureDegrade({ log: logger.child('Degrade'), metrics: new RuntimeMetrics() });
                        return logger;
                    },
                },
                { provide: FLEET_TEMPLATES, useValue: opts.templates ?? null },
                { provide: ProviderRegistry, useValue: providersOf(config, opts.providers) },
                {
                    provide: RUNTIME_PG_POOL,
                    useFactory: async () => {
                        await ensureDatabase(config.databaseUrl);
                        const pool = new Pool({ connectionString: config.databaseUrl, max: 5, connectionTimeoutMillis: 5000 });
                        await ensureRuntimeSchema(pool);
                        return pool;
                    },
                },
                { provide: FLEET_TEMPLATE_SETUP_REQUESTER, useFactory: (pool: Pool) => new PgTemplateSetupRequester(pool), inject: [RUNTIME_PG_POOL] },
                FleetRunner,
            ],
        };
    }
}
