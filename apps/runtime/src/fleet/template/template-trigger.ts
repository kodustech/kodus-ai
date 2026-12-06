import { randomBytes } from 'crypto';

import { cellBaseOf, IMAGE_PROVIDERS, type HostPool } from '@libs/runtime/fleet/pool';
import { parseRecipe } from '@libs/runtime/protocol/recipe';
import { HARD_EXPIRY_MINUTES } from '@libs/runtime/environment';
import type { EnvironmentSetupRecord } from '@libs/runtime/run';

import type { TemplateResolver } from '../per-run-host';
import { bakeFingerprintOf, templateSetupCommandKey } from './bake-probe';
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

export interface TemplateTriggerDeps {
    store: Pick<TemplateStore, 'find' | 'readyName' | 'holds'>;
    /** The environment's own latest setup, by environment id (runtime_environment_setups); never a template build's setup record. */
    environmentSetups: { get(environmentId: string): Promise<EnvironmentSetupRecord | null> };
    /** The pool a Run's demand is on. */
    poolOf(poolId: string): Promise<{ poolId: string; pool: HostPool } | null>;
    /** The perRun pools of the installation's image provider (IMAGE_PROVIDERS) that may build templates for the org. */
    imagePoolsOf(organizationId: string): Promise<Array<{ poolId: string; pool: HostPool }>>;
    build(req: BuildTemplateRequest): Promise<BuildTemplateResult>;
    /** Absent: no baseline is asked for when a template turns ready. */
    baselines?: SuiteBaselineRequester;
    log?(msg: string, fields: Record<string, unknown>): void;
    /** Absent: Date.now. */
    now?(): number;
    /** Absent: no metric. */
    metrics?: Pick<FleetMetrics, 'templateBuilt'>;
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
            for (const p of await this.d.imagePoolsOf(rec.organizationId)) await this.start(rec.organizationId, rec.environmentId, p.poolId, p.pool, opts?.refresh);
        } catch (e) {
            this.d.log?.('template.trigger_failed', { environmentId: rec.environmentId, error: (e as Error).message });
        }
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
            for (const p of await this.d.imagePoolsOf(rec.organizationId)) {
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
            // Ready on the pool's base now: nothing to build. Ready on another base holds the old cell, and is built again.
            if (found?.state === 'ready' && found.cellBase === (cellBaseOf(pool.hostClass) ?? '')) return;
            // A Run's demand backs off a key whose build failed lately as the rebuild pass does (TemplateStore.holds): without it
            // every Run of an environment whose build keeps failing paid a setup host for the same failure. A refresh is the
            // rebuild pass's own decision, already taken against the same bound.
            if (!refresh) {
                const failedAfter = new Date((this.d.now?.() ?? Date.now()) - TEMPLATE_FAILURE_BACKOFF_MS);
                if (await this.d.store.holds({ organizationId, environmentId, poolId, fingerprint: inputKey, cellBase: cellBaseOf(pool.hostClass) ?? '' }, failedAfter)) {
                    this.d.log?.('template.held', { environmentId, poolId });
                    return;
                }
            }
            building = true;
            // An async body: a build that throws synchronously is a rejection like any other. Every outcome ends in the finally.
            hold.state = (async () => {
                try {
                    const r = await this.d.build({ organizationId, environmentId, poolId, pool, fingerprint, ...(refresh ? { inputKey } : {}), begun: hold.markBegun });
                    // A build another one already holds (already_building, superseded) ended nothing of its own.
                    if (r.ok === true || (r.reason !== 'already_building' && r.reason !== 'superseded')) this.d.metrics?.templateBuilt(r);
                    this.d.log?.('template.built', { environmentId, poolId, ok: r.ok, ...(refresh ? { refresh } : {}), ...(r.source ? { source: r.source } : {}), ...(r.ok === false ? { reason: r.reason, ...(r.cause ? { cause: r.cause } : {}) } : {}) });
                    // A template that turned ready now (not one that was already there) holds a main commit nobody ran the suite on.
                    if (r.ok && !r.reused && rec.sha && wantsBaseline(rec)) await this.requestBaseline({ organizationId, environmentId, repositoryId: rec.repositoryId, mainSha: rec.sha, fingerprint: inputKey });
                } catch (e) {
                    this.d.metrics?.templateBuilt({ ok: false, reason: 'build_error' });
                    this.d.log?.('template.build_error', { environmentId, poolId, error: (e as Error).message });
                } finally {
                    this.release(key, hold);
                }
            })();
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
