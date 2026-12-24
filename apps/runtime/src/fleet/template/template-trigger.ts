import { randomBytes } from 'crypto';

import { cellBaseOf, IMAGE_PROVIDERS, presetOfPoolClass, type HostPool } from '@libs/runtime/fleet/pool';
import { DEFAULT_MACHINE_SIZE_PRESET, presetOfSize, runnableShapesOf, shapeFor } from '@libs/runtime/contracts/machine-size';
import { boundKeyOfSetup } from '@libs/runtime/placement/candidate-pools';
import { parseRecipe } from '@libs/runtime/protocol/recipe';
import { HARD_EXPIRY_MINUTES } from '@libs/runtime/environment';
import type { EnvironmentSetupRecord } from '@libs/runtime/run';

import { degrade } from '../../shared/observability/degrade';
import type { AdoptionAnswer, SetupHostAdoption, TemplateResolver } from '../per-run-host';
import { bakeFingerprintOf, setupAtOf, templateSetupCommandKey } from './bake-probe';
import type { BuildTemplateRequest, BuildTemplateResult, SetupHostPort } from './build-template';
import { refreshFingerprintOf } from './template-freshness';
import type { FleetMetrics } from '../fleet-metrics';
import { TEMPLATE_FAILURE_BACKOFF_MS, type TemplateStore } from './template-store';

// When an environment's template gets built (docs/runtime/host-providers.md §8.2): (a) a perRun image pool has
// demand for a Run whose environment has no ready template, without blocking that Run (it boots from the cell
// base meanwhile); (b) an environment's setup finishes on the default branch with a new fingerprint. At most one
// build per environment at a time (this process; the template row's `building` state is the durable mark).

export interface TemplateSetupRequester {
    /** Asks the existing setup request path for the environment's setup, bound to its template host (`boundKey`), under `key`. */
    request(req: { organizationId: string; environmentId: string; poolId: string; fingerprint: string; key: string; boundKey: string }): Promise<void>;
}

/**
 * Records that an environment's main commit wants a baseline suite run (docs/runtime/e2e-suites.md section 2.1). The
 * fleet process holds no repository credentials, so it cannot produce the command itself: the product reads the
 * recorded requests and issues `RuntimeSuiteRequested`, as it does for a template's setup.
 */
export interface SuiteBaselineRequester {
    request(req: { organizationId: string; environmentId: string; repositoryId: string; mainSha: string; fingerprint: string }): Promise<void>;
}

/** An image pool as the template steps read it: its spec, and the hosts its account holds awake at once (status `maxHosts`). */
export interface ImagePool {
    poolId: string;
    pool: HostPool;
    maxHosts?: number | null;
}

/**
 * The image pools whose hosts are the shape the environment runs on (the size IS the VM): a template lives on one pool, so a
 * pool of another shape would pay a setup host for a template no Run of the environment boots from. The shape is placement's
 * (candidate-pools.ts shapeOfAsk): the setup's size, or the default preset S when it names none, on its own pool, else on the
 * smallest larger shape a pool runs (an upsize during a rollout); a pool of unknown shape is kept, as before. No pool of a known
 * shape: every pool, as before shapes.
 */
export function shapedPools<P extends ImagePool>(rec: Pick<EnvironmentSetupRecord, 'machineSize'>, pools: readonly P[]): P[] {
    const shaped = pools.map((p) => ({ p, serves: presetOfPoolClass(p.pool.hostClass) }));
    if (!shaped.some((x) => x.serves !== undefined)) return [...pools];
    const runsOn = shapeFor(rec.machineSize ? presetOfSize(rec.machineSize) : DEFAULT_MACHINE_SIZE_PRESET, runnableShapesOf(shaped.map((x) => ({ serves: x.serves, maxHosts: x.p.maxHosts }))));
    return shaped.filter((x) => x.serves === undefined || x.serves === runsOn).map((x) => x.p);
}

export interface TemplateTriggerDeps {
    // lastFailure: said on template.held, so a held build names why it failed. Optional: a store without it logs the hold alone.
    store: Pick<TemplateStore, 'find' | 'readyName' | 'holds'> & Partial<Pick<TemplateStore, 'lastFailure'>>;
    /** The environment's own latest setup, by environment id (runtime_environment_setups); never a template build's setup record. */
    environmentSetups: { get(environmentId: string): Promise<EnvironmentSetupRecord | null> };
    /** The pool a Run's demand is on. */
    poolOf(poolId: string): Promise<{ poolId: string; pool: HostPool } | null>;
    /**
     * The perRun pools of the installation's image provider (IMAGE_PROVIDERS) that may build templates for the org, with the hosts
     * each one's account holds awake at once (its status `maxHosts`; absent or null: unknown), which the shape rule reads.
     */
    imagePoolsOf(organizationId: string): Promise<ImagePool[]>;
    build(req: BuildTemplateRequest): Promise<BuildTemplateResult>;
    /** Absent: no baseline is asked for when a template turns ready. */
    baselines?: SuiteBaselineRequester;
    log?(msg: string, fields: Record<string, unknown>): void;
    /** Absent: Date.now. */
    now?(): number;
    /** Absent: no metric. */
    metrics?: Pick<FleetMetrics, 'templateBuilt'>;
    /**
     * Whether the host the environment's own setup ran on (its per-run host, bound `setup:<org>/<hash>`) is still up, so the build may
     * adopt it (§8.2.4). While it is, the rebuild pass leaves the setup alone instead of booting a second host. Absent: never deferred.
     */
    setupHostLive?(rec: EnvironmentSetupRecord): Promise<boolean>;
    /**
     * The provider's revision of the cell base now (null: unknown). A build that failed on an older revision of the same base never
     * holds a new one back: the base rebuilt under its name may fix what failed. Absent: unknown, every failure backs off as before.
     */
    baseRevisionOf?(cellBase: string): Promise<string | null>;
}

/** The environment's own recipe declares a suite whose baseline is not turned off (`suite.baseline: false`); a recipe that does not parse declares none. */
function wantsBaseline(rec: EnvironmentSetupRecord): boolean {
    const content = rec.recipe?.content;
    if (!content) return false;
    const parsed = parseRecipe(content);
    return parsed.ok && !!parsed.recipe.suite && parsed.recipe.suite.baseline !== false;
}

/**
 * How long past a setup's own ceiling (HARD_EXPIRY_MINUTES.setup, the single source) an environment's in-process key is held
 * before it is given up on. The build is not killed; the template row's own guards (markBuilding, stillBuilding) keep a late
 * completion from overwriting a takeover.
 */
export const ENVIRONMENT_KEY_MARGIN_MS = 5 * 60_000;
export const environmentKeyBoundMs = (): number => HARD_EXPIRY_MINUTES.setup * 60_000 + ENVIRONMENT_KEY_MARGIN_MS;

/** The most a Run's template check waits for the build's row to be written. */
export const BEGIN_WAIT_MS = 15_000;

/** The in-process mark of an environment whose build is being decided or run: `true` until the build starts, then its promise. */
interface Hold {
    state: Promise<void> | true;
    timer: NodeJS.Timeout;
    /** Settles once the build's row is written (`building`), or when the decision ends with no build: what a Run host's template check waits on. */
    begun: Promise<void>;
    markBegun: () => void;
}

export class TemplateBuildTrigger {
    /** One key per environment, per process: cross-replica dedupe is the template row's `begin` (per fingerprint), see fleet/AGENTS.md. */
    private readonly inflight = new Map<string, Hold>();

    /** Environments whose build this process is deciding or running (for an invariant test or a gauge). */
    heldKeys(): number {
        return this.inflight.size;
    }

    /** Takes the environment's key in this tick (no await between the check and the set), bounded; undefined when it is held. */
    private take(key: string, environmentId: string): Hold | undefined {
        if (this.inflight.has(key)) return undefined;
        let markBegun!: () => void;
        const begun = new Promise<void>((r) => (markBegun = r));
        const hold: Hold = {
            state: true,
            begun,
            markBegun,
            timer: setTimeout(() => {
                if (this.inflight.get(key) !== hold) return;
                this.inflight.delete(key);
                hold.markBegun();
                this.d.log?.('template.key_expired', { environmentId, boundMs: environmentKeyBoundMs() });
            }, environmentKeyBoundMs()),
        };
        hold.timer.unref?.();
        this.inflight.set(key, hold);
        return hold;
    }

    /** Frees the key if it is still this hold's (an expired hold's late release never frees its successor's). */
    private release(key: string, hold: Hold): void {
        clearTimeout(hold.timer);
        hold.markBegun();
        if (this.inflight.get(key) === hold) this.inflight.delete(key);
    }

    constructor(private readonly d: TemplateTriggerDeps) {}

    /**
     * A Run's host is being made on `poolId`: start the environment's build when it has no ready template. Never throws. It waits
     * until the build's template row is written `building` (a few reads and one insert, not the build), so the Run host's next
     * look at the build (`TemplateResolver.build`) sees it and waits; it never waits for the build itself.
     */
    async onDemand(req: { organizationId: string; environmentId: string | null; poolId: string; provider: string }): Promise<void> {
        if (!req.environmentId || !IMAGE_PROVIDERS.has(req.provider)) return;
        try {
            const stored = await this.d.poolOf(req.poolId);
            if (!stored || (await this.d.store.readyName(req.organizationId, req.environmentId, req.poolId, cellBaseOf(stored.pool.hostClass) ?? ''))) return;
            const begun = this.start(req.organizationId, req.environmentId, stored.poolId, stored.pool);
            // Bounded: a row write that stalls never holds the Run's host step for long (the Run's host then boots cold, as before).
            let timer: NodeJS.Timeout | undefined;
            await Promise.race([begun, new Promise<void>((r) => (timer = setTimeout(r, BEGIN_WAIT_MS)))]).finally(() => clearTimeout(timer));
        } catch (e) {
            this.d.log?.('template.trigger_failed', { environmentId: req.environmentId, error: (e as Error).message });
        }
    }

    /**
     * An environment's setup finished: when it is active on the default branch with a key no template holds yet, build it on every
     * image pool. `refresh` (a freshness bound's reason): build the key again beside its ready template, which serves until then.
     */
    async onSetupFinished(rec: EnvironmentSetupRecord, opts?: { refresh?: string }): Promise<void> {
        try {
            if (rec.state !== 'active' || rec.refSource !== 'default_branch') return;
            // The setup's own host is still up: the per-run workflow asks to adopt it (adoptSetupHost) as it ends, and a build booted
            // here would run the whole setup again on a second host. A refresh has no setup to adopt (a ready template of its key exists).
            if (!opts?.refresh && (await this.setupHostLive(rec))) {
                this.d.log?.('template.deferred_to_setup_host', { environmentId: rec.environmentId });
                return;
            }
            await this.startAll(rec, opts?.refresh);
        } catch (e) {
            this.d.log?.('template.trigger_failed', { environmentId: rec.environmentId, error: (e as Error).message });
        }
    }

    /** A build for the setup's environment on every admitted image pool of its shape (each start is its own guard: held key, ready template, failure backoff). */
    private async startAll(rec: EnvironmentSetupRecord, refresh?: string, except?: string): Promise<void> {
        for (const p of await this.shapedPoolsOf(rec)) if (p.poolId !== except) await this.start(rec.organizationId, rec.environmentId, p.poolId, p.pool, refresh);
    }

    /** The admitted image pools of the shape the environment runs on (`shapedPools`). */
    private async shapedPoolsOf(rec: EnvironmentSetupRecord): Promise<ImagePool[]> {
        return shapedPools(rec, await this.d.imagePoolsOf(rec.organizationId));
    }

    /**
     * The host of an environment's own setup is gone and was not adopted (it expired, failed, was abandoned, nobody asked within
     * ADOPT_WAIT_MS, the pool is not adoptable): the build the setup's end deferred to that host starts the old way, for the admitted
     * image pools (§8.2.4). Only for the setup the host ran: a newer setup decides for itself. Idempotent with an adoption and with
     * the rebuild pass: `start` skips a held key, a ready or building template and a lately failed build. Never throws.
     */
    async setupHostEnded(req: Omit<SetupHostAdoption, 'providerId' | 'source' | 'cellBase'>): Promise<void> {
        try {
            const rec = await this.d.environmentSetups.get(req.environmentId);
            if (!rec || rec.organizationId !== req.organizationId || boundKeyOfSetup(rec.organizationId, rec.key) !== req.boundKey) return;
            if (rec.state !== 'active' || rec.refSource !== 'default_branch') return;
            this.d.log?.('template.setup_host_ended', { environmentId: req.environmentId, poolId: req.poolId, hostId: req.hostId });
            await this.startAll(rec);
        } catch (e) {
            this.d.log?.('template.trigger_failed', { environmentId: req.environmentId, error: (e as Error).message });
        }
    }

    /** The base's revision now, or null when unknown (no name, no reader, a read that failed: every failure then backs off, as before). */
    private async baseRevisionOf(cellBase: string): Promise<string | null> {
        if (!cellBase || !this.d.baseRevisionOf) return null;
        try {
            return await this.d.baseRevisionOf(cellBase);
        } catch (e) {
            this.d.log?.('template.base_revision_unreadable', { cellBase, error: (e as Error).message });
            return null;
        }
    }

    /** A host read that fails is no host: a store blip never loses the build. */
    private async setupHostLive(rec: EnvironmentSetupRecord): Promise<boolean> {
        try {
            return (await this.d.setupHostLive?.(rec)) ?? false;
        } catch (error) {
            degrade('template_setup_host_live', error);
            return false;
        }
    }

    /**
     * The per-run host of an environment's own setup is idle: its setup ended (docs/runtime/host-providers.md §8.2.4). When that
     * setup is the default branch's, ended active, and no template holds its key, the template build takes the host: no second boot,
     * no second setup. The workflow keeps the host while the row is `building`. Never throws; never starts a build for a setup
     * that is not the one the host ran (S-52), nor for an org or pool the template step does not admit.
     */
    async adoptSetupHost(req: SetupHostAdoption): Promise<AdoptionAnswer> {
        const key = `${req.organizationId}/${req.environmentId}`;
        let hold: Hold | undefined;
        let building = false;
        const skipped = (reason: string): 'no' => {
            this.d.log?.('template.adopt_skipped', { environmentId: req.environmentId, poolId: req.poolId, hostId: req.hostId, reason });
            return 'no';
        };
        try {
            // Decided and taken before the first await, as `start` does: two concurrent decisions cannot both pass.
            hold = this.take(key, req.environmentId);
            if (!hold) return skipped('environment_busy');
            const stored = await this.d.poolOf(req.poolId);
            if (!stored) return skipped('pool_gone');
            const pool = stored.pool;
            const rec = await this.d.environmentSetups.get(req.environmentId);
            if (!rec) return skipped('no_setup');
            // Only the setup this host ran: its key names the host's bound key.
            if (rec.organizationId !== req.organizationId || boundKeyOfSetup(rec.organizationId, rec.key) !== req.boundKey) return skipped('setup_superseded');
            if (rec.state === 'setting_up') return 'wait';
            if (rec.state !== 'active') return skipped('setup_blocked');
            // S-52: only what the default branch's setup baked is a template.
            if (rec.refSource !== 'default_branch') return skipped('not_default_branch');
            if (pool.admission && !pool.admission.allowOrgs.includes(req.organizationId)) return skipped('org_not_admitted');
            const inputKey = bakeFingerprintOf(rec);
            if (!inputKey) {
                this.d.log?.('template.skipped', { environmentId: req.environmentId, poolId: req.poolId, reason: 'no_bake_fingerprint' });
                return 'no';
            }
            const cellBase = cellBaseOf(pool.hostClass) ?? '';
            // The pool moved to another base while the setup ran: this disk holds the old cell, so the build boots the new one.
            if (req.cellBase !== cellBase) return skipped('other_cell_base');
            const found = await this.d.store.find(req.organizationId, req.environmentId, req.poolId, inputKey);
            if (found?.state === 'ready' && found.cellBase === cellBase) return skipped('template_ready');
            const failedAfter = new Date((this.d.now?.() ?? Date.now()) - TEMPLATE_FAILURE_BACKOFF_MS);
            if (await this.d.store.holds({ organizationId: req.organizationId, environmentId: req.environmentId, poolId: req.poolId, fingerprint: inputKey, cellBase, baseRevision: await this.baseRevisionOf(cellBase) }, failedAfter, setupAtOf(rec))) return skipped('held');
            let began: boolean | undefined;
            building = true;
            // The other admitted image pools build the old way once this one ends (the environment's key is one per process, so not before).
            hold.state = this.run(hold, key, rec, inputKey, { organizationId: req.organizationId, environmentId: req.environmentId, poolId: req.poolId, pool, fingerprint: inputKey, adopt: { hostId: req.hostId, providerId: req.providerId, source: req.source, setupKey: rec.key } }, undefined, (b) => (began = b), () => this.startAll(rec, undefined, req.poolId));
            await hold.begun;
            return began === true ? 'adopted' : 'no';
        } catch (e) {
            this.d.log?.('template.trigger_failed', { environmentId: req.environmentId, error: (e as Error).message });
            return 'no';
        } finally {
            if (hold && !building) this.release(key, hold);
        }
    }

    /**
     * Runs the build under the environment's key and releases the key on every outcome. `onBegun`: told whether the build's row was
     * written (`begun`'s argument; a build that calls it with none counts as written), or never (a refusal before the row).
     */
    private async run(hold: Hold, key: string, rec: EnvironmentSetupRecord, inputKey: string, req: Omit<BuildTemplateRequest, 'begun'>, refresh: string | undefined, onBegun?: (began: boolean) => void, after?: () => Promise<void>): Promise<void> {
        const { organizationId, environmentId, poolId } = req;
        try {
            const r = await this.d.build({ ...req, begun: (began?: boolean) => { onBegun?.(began !== false); hold.markBegun(); } });
            // A build another one already holds (already_building, superseded) ended nothing of its own.
            if (r.ok === true || (r.reason !== 'already_building' && r.reason !== 'superseded')) this.d.metrics?.templateBuilt(r);
            this.d.log?.('template.built', { environmentId, poolId, ok: r.ok, ...(refresh ? { refresh } : {}), ...(req.adopt ? { adopted: true } : {}), ...(r.source ? { source: r.source } : {}), ...(r.ok === false ? { reason: r.reason, ...(r.cause ? { cause: r.cause } : {}) } : {}) });
            // A template that turned ready now (not one that was already there) holds a main commit nobody ran the suite on.
            if (r.ok && !r.reused && rec.sha && wantsBaseline(rec)) await this.requestBaseline({ organizationId, environmentId, repositoryId: rec.repositoryId, mainSha: rec.sha, fingerprint: inputKey });
        } catch (e) {
            this.d.metrics?.templateBuilt({ ok: false, reason: 'build_error' });
            this.d.log?.('template.build_error', { environmentId, poolId, error: (e as Error).message });
        } finally {
            this.release(key, hold);
        }
        // Once the key is free: the work the build's end leaves to do (the other pools of an adopted setup). Never throws.
        if (after) await after().catch((e) => this.d.log?.('template.trigger_failed', { environmentId, error: (e as Error).message }));
    }

    /**
     * An environment's setup finished on a main commit and its template is kept (the build inputs did not change): the commit still
     * gets its baseline suite run, "once per main commit" (e2e-suites.md section 2.1), when a ready template exists on an image pool for
     * the shards to start from. The request is idempotent per commit. Never throws.
     */
    async onMainKept(rec: EnvironmentSetupRecord): Promise<void> {
        try {
            const inputKey = bakeFingerprintOf(rec);
            if (!inputKey || !rec.sha || !this.d.baselines || !wantsBaseline(rec)) return;
            for (const p of await this.shapedPoolsOf(rec)) {
                if (!(await this.d.store.readyName(rec.organizationId, rec.environmentId, p.poolId, cellBaseOf(p.pool.hostClass) ?? ''))) continue;
                await this.requestBaseline({ organizationId: rec.organizationId, environmentId: rec.environmentId, repositoryId: rec.repositoryId, mainSha: rec.sha, fingerprint: inputKey });
                return;
            }
        } catch (e) {
            this.d.log?.('template.trigger_failed', { environmentId: rec.environmentId, error: (e as Error).message });
        }
    }

    private async requestBaseline(req: Parameters<SuiteBaselineRequester['request']>[0]): Promise<void> {
        if (!this.d.baselines) return;
        try {
            await this.d.baselines.request(req);
        } catch (e) {
            // The template stays; the next main commit asks again.
            this.d.log?.('template.baseline_request_failed', { environmentId: req.environmentId, error: (e as Error).message });
        }
    }

    private async start(organizationId: string, environmentId: string, poolId: string, pool: HostPool, refresh?: string): Promise<void> {
        const key = `${organizationId}/${environmentId}`;
        // Decided and taken before the first await: two concurrent starts cannot both pass.
        const hold = this.take(key, environmentId);
        // Held by a decision or build of this process: the caller still waits for its row to be written.
        if (!hold) return this.inflight.get(key)?.begun;
        let building = false;
        try {
            const rec = await this.d.environmentSetups.get(environmentId);
            // Only what the environment's active default-branch setup baked can be templated.
            if (!rec || rec.organizationId !== organizationId || rec.state !== 'active' || rec.refSource !== 'default_branch') return;
            const inputKey = bakeFingerprintOf(rec);
            if (!inputKey) {
                // Said, not silent: an environment with no bake to template builds every Run host from the cell base.
                this.d.log?.('template.skipped', { environmentId, poolId, reason: 'no_bake_fingerprint' });
                return;
            }
            // A freshness rebuild of an unchanged key is a row of its own, so the ready template keeps serving while it builds.
            const fingerprint = refresh ? refreshFingerprintOf(inputKey, randomBytes(8).toString('hex')) : inputKey;
            const found = await this.d.store.find(organizationId, environmentId, poolId, fingerprint);
            const cellBase = cellBaseOf(pool.hostClass) ?? '';
            // Ready on the pool's base now: nothing to build. Ready on another base holds the old cell, and is built again.
            if (found?.state === 'ready' && found.cellBase === cellBase) return;
            // A Run's demand backs off a key whose build failed lately as the rebuild pass does (TemplateStore.holds): without it
            // every Run of an environment whose build keeps failing paid a setup host for the same failure. A refresh is the
            // rebuild pass's own decision, already taken against the same bound.
            if (!refresh) {
                const failedAfter = new Date((this.d.now?.() ?? Date.now()) - TEMPLATE_FAILURE_BACKOFF_MS);
                if (await this.d.store.holds({ organizationId, environmentId, poolId, fingerprint: inputKey, cellBase, baseRevision: await this.baseRevisionOf(cellBase) }, failedAfter, setupAtOf(rec))) {
                    const failure = await this.d.store.lastFailure?.(organizationId, environmentId, poolId, cellBase).catch((err: unknown) => {
                        // The hold is still logged; only its cause could not be read.
                        this.d.log?.('template.held_failure_unread', { environmentId, poolId, error: err instanceof Error ? err.message : String(err) });
                        return null;
                    });
                    this.d.log?.('template.held', { environmentId, poolId, ...(failure ? { failure } : {}) });
                    return;
                }
            }
            building = true;
            // An async body: a build that throws synchronously is a rejection like any other. Every outcome ends in the finally.
            hold.state = this.run(hold, key, rec, inputKey, { organizationId, environmentId, poolId, pool, fingerprint, ...(refresh ? { inputKey } : {}) }, refresh);
        } finally {
            if (!building) this.release(key, hold);
        }
        // The build runs on; the caller waits only for its row (`begun`), which the build, its end or the key's bound settles.
        await hold.begun;
    }
}

/** What a Run host starts from, and the build trigger on a miss. The trigger itself never waits for the build; a Run host does, once a build is under way (`build`, per-run-host.ts). */
export class TriggeringTemplateResolver implements TemplateResolver {
    constructor(
        private readonly inner: TemplateResolver,
        private readonly trigger: Pick<TemplateBuildTrigger, 'onDemand'>,
    ) {}

    async resolve(req: { organizationId: string; environmentId: string | null; poolId: string; provider: string; cellBase?: string }) {
        const name = await this.inner.resolve(req);
        // Awaited up to the template row being `building`, so the host step's build check right after sees it (per-run-host.ts waitForTemplate).
        if (!name) await this.trigger.onDemand(req);
        return name;
    }

    peek(req: Parameters<TemplateResolver['resolve']>[0]) {
        return this.inner.peek?.(req) ?? this.inner.resolve(req);
    }

    build(req: Parameters<NonNullable<TemplateResolver['build']>>[0]) {
        return this.inner.build?.(req) ?? Promise.resolve(null);
    }
}

/** The setup host port that, once the host is booted, asks for the environment's setup on it through the setup request path. */
export class RequestingSetupHost implements SetupHostPort {
    constructor(
        private readonly inner: SetupHostPort,
        private readonly requester: TemplateSetupRequester,
    ) {}

    async boot(req: Parameters<SetupHostPort['boot']>[0]) {
        const host = await this.inner.boot(req);
        // The hub holds the claim until the template cell registers (no cell yet is a retryable wait).
        await this.requester.request({ organizationId: req.organizationId, environmentId: req.environmentId, poolId: req.poolId, fingerprint: req.fingerprint, key: templateSetupCommandKey(req.organizationId, req.environmentId, req.hostId), boundKey: `template:${req.organizationId}/${req.environmentId}` });
        return host;
    }
    waitForBake(req: Parameters<SetupHostPort['waitForBake']>[0]) {
        return this.inner.waitForBake(req);
    }
    seal(hostId: string) {
        return this.inner.seal(hostId);
    }
    destroy(hostId: string) {
        return this.inner.destroy(hostId);
    }
    release(hostId: string) {
        return this.inner.release ? this.inner.release(hostId) : Promise.resolve(null);
    }
}
