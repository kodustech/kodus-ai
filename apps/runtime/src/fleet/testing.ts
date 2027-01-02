import { FIRST_PASS_SUITE_KEY_PATTERN } from '@libs/runtime/fleet/warm-host';
import type { HostPool } from '@libs/runtime/fleet/pool';
import { isRunHostKey } from '@libs/runtime/placement/candidate-pools';

import type { Demand, FleetStore, HostFailure, HostTrouble, HostReason, HostRow, HostState, PoolStatus, StoredPool } from './fleet-store';
import type { HubFleetPort, PerRunHostDeps, StepRetry, TemplateResolver } from './per-run-host';
import { expiredRow, type KeptBuildHost, type KeptBuildHostKey, type KeptBuildHostStore } from './template/kept-build-hosts';
import { countsTowardStop, isPlatformBakeFailure, isStoppedPlatformBake, PLATFORM_BAKE_RETRY_HOURS, PROVIDER_BLOCKED_BACKOFF_HOURS, PROVIDER_BLOCKED_FAILURE, PROVIDER_TRANSIENT_FAILURE, RETRIES_STOPPED_PREFIX, SAVE_FAILED_BACKOFF_MINUTES, SAVE_FAILED_PREFIX, SETUP_REFUSED_FAILURE, stopsAtOnce, TEMPLATE_STOP_AFTER_FAILURES, type TemplateRow, type TemplateStore } from './template/template-store';
import { WATCHDOG_FAILURE_PREFIX } from './template/template-watchdog';

// Test doubles of runtime-fleet: the store in memory, a hub that mints and
// registers on cue, a step runner that records outputs like DBOS does and can
// crash, and a clock the durable sleeps move. Specs only.

export class InMemoryFleetStore implements FleetStore {
    readonly pools = new Map<string, StoredPool>();
    readonly demand = new Map<string, Demand & { expiresAt: number; since: number; failure?: HostFailure }>();
    readonly hosts = new Map<string, HostRow & { lastError?: string }>();
    readonly events: Array<{ hostId: string; from: HostState | null; to: HostState; reason: HostReason }> = [];
    /** Hosts whose cell registered and is connected. */
    readonly connected = new Set<string>();
    readonly claims = new Map<string, number>();
    /** When the Run or suite run a bound key names ended (a test says so), by bound key. */
    readonly consumerEndedAt = new Map<string, number>();
    /** Hosts with a claim held for diagnosis: its machines are evidence, never taken away on the consumer's word. */
    readonly heldOnHost = new Set<string>();
    /** PR image pushes still running from a host's cell after its builder claim was released. */
    readonly pushes = new Map<string, number>();
    /** The hosts whose pending PR image pushes the fleet ended (failed), and why. */
    readonly abandonedPushes: Array<{ hostId: string; reason: string }> = [];
    /** What went wrong on a host, by host id (a test says so); absent: a clean host. */
    readonly trouble = new Map<string, HostTrouble>();

    constructor(private readonly clock: { now(): number }) {}

    addPool(pool: HostPool, status: PoolStatus = { scalable: true }) {
        const poolId = pool.scope === 'kodus' ? pool.name : `${pool.scope}/${pool.name}`;
        this.pools.set(poolId, { poolId, pool, status });
        return poolId;
    }

    addDemand(d: Omit<Demand, 'hostId'> & { ttlMs?: number }) {
        this.demand.set(`${d.poolId}\n${d.boundKey}`, { ...d, hostId: null, since: this.clock.now(), expiresAt: this.clock.now() + (d.ttlMs ?? 120_000) });
    }

    /** Pool rows whose spec does not parse (a test names them), with the status the controller last wrote. */
    readonly invalidPools = new Map<string, PoolStatus>();

    async controlledPools() {
        return { pools: [...this.pools.values()].filter((p) => p.pool.provider !== 'static'), invalid: [...this.invalidPools.keys()] };
    }
    async pool(poolId: string) {
        return this.pools.get(poolId) ?? null;
    }
    async setPoolStatus(poolId: string, status: PoolStatus) {
        // As the SQL store: the view's reason replaces the last one, the failure counters stay.
        const merge = (old: PoolStatus): PoolStatus => {
            const { reason: _stale, ...rest } = old;
            return { ...rest, ...status };
        };
        const bad = this.invalidPools.get(poolId);
        if (bad) this.invalidPools.set(poolId, merge(bad));
        const p = this.pools.get(poolId);
        if (p) p.status = merge(p.status);
    }
    async recordPoolOutcome(poolId: string, outcome: { ok: true } | { ok: false; reason: string }) {
        const p = this.pools.get(poolId);
        if (!p) return;
        p.status =
            outcome.ok === false
                ? { ...p.status, consecutiveFailures: (p.status.consecutiveFailures ?? 0) + 1, lastFailureAt: new Date(this.clock.now()).toISOString(), lastError: outcome.reason }
                : { ...p.status, consecutiveFailures: 0 };
    }
    async openDemand(poolId: string) {
        return [...this.demand.values()].filter((d) => d.poolId === poolId && !d.failure && d.expiresAt > this.clock.now()).map(({ expiresAt: _e, since: _s, failure: _f, ...d }) => d);
    }
    async recentEnvironments(poolId: string, withinMs: number) {
        const seen = new Map<string, { organizationId: string; environmentId: string }>();
        for (const d of this.demand.values()) {
            if (d.poolId === poolId && d.environmentId && (isRunHostKey(d.boundKey) || new RegExp(FIRST_PASS_SUITE_KEY_PATTERN).test(d.boundKey)) && d.since > this.clock.now() - withinMs) seen.set(`${d.organizationId}/${d.environmentId}`, { organizationId: d.organizationId, environmentId: d.environmentId });
        }
        return [...seen.values()];
    }
    async rebindHost(hostId: string, from: string, to: string) {
        const h = this.hosts.get(hostId);
        if (!h || h.boundKey !== from || h.state !== 'ready') return false;
        h.boundKey = to;
        this.events.push({ hostId, from: 'ready', to: 'ready', reason: 'bound' });
        return true;
    }
    async expireWarmHost(hostId: string, boundKey: string) {
        const h = this.hosts.get(hostId);
        if (!h || h.boundKey !== boundKey || h.state !== 'ready') return false;
        h.state = 'terminating';
        this.events.push({ hostId, from: 'ready', to: 'terminating', reason: 'expired' });
        return true;
    }
    async claimDemand(poolId: string, boundKey: string, hostId: string) {
        const d = this.demand.get(`${poolId}\n${boundKey}`);
        if (!d || d.hostId) return false;
        d.hostId = hostId;
        return true;
    }
    async rebindDemand(poolId: string, boundKey: string, fromHostId: string, toHostId: string) {
        const d = this.demand.get(`${poolId}\n${boundKey}`);
        if (!d || d.hostId !== fromHostId) return false;
        d.hostId = toHostId;
        return true;
    }
    async demandLive(poolId: string, boundKey: string) {
        const d = this.demand.get(`${poolId}\n${boundKey}`);
        return !!d && !d.failure && d.expiresAt > this.clock.now();
    }
    async failDemand(poolId: string, boundKey: string, failure: HostFailure) {
        const d = this.demand.get(`${poolId}\n${boundKey}`);
        if (d && !d.failure) d.failure = failure;
    }
    async insertHost(h: Omit<HostRow, 'state' | 'providerId'>) {
        if (this.hosts.has(h.hostId)) return;
        this.hosts.set(h.hostId, { ...h, state: 'requested', providerId: null });
        this.events.push({ hostId: h.hostId, from: null, to: 'requested', reason: 'demand' });
    }
    async host(hostId: string) {
        const h = this.hosts.get(hostId);
        return h ? { ...h } : null;
    }
    async moveHost(hostId: string, to: HostState, reason: HostReason, patch: { providerId?: string; lastError?: string; cellBase?: string } = {}) {
        const h = this.hosts.get(hostId);
        if (!h || h.state === 'terminated' || h.state === to) return;
        this.events.push({ hostId, from: h.state, to, reason });
        h.state = to;
        if (patch.providerId) h.providerId = patch.providerId;
        if (patch.lastError) h.lastError = patch.lastError;
        if (patch.cellBase) h.cellBase = patch.cellBase;
    }
    async liveHosts(poolId?: string) {
        return [...this.hosts.values()].filter((h) => h.state !== 'terminated' && (!poolId || h.poolId === poolId));
    }
    async hostCell(hostId: string) {
        return this.connected.has(hostId) ? { cellId: `cell-of-${hostId}`, connected: true } : null;
    }
    async liveClaimsOnHost(hostId: string) {
        return this.claims.get(hostId) ?? 0;
    }
    /** Hosts a template build holds (its row is `building` with the host as its setup host); a test says so. */
    readonly buildingOnHost = new Set<string>();
    async templateBuildOnHost(hostId: string) {
        return this.buildingOnHost.has(hostId);
    }
    async hostLiveForBoundKey(boundKey: string, provider?: string) {
        return [...this.hosts.values()].some((h) => h.boundKey === boundKey && (!provider || h.provider === provider) && ['requested', 'provisioning', 'bootstrapping', 'ready'].includes(h.state));
    }
    async prPushesOnHost(hostId: string) {
        return this.pushes.get(hostId) ?? 0;
    }
    async runWaitingForRoom(poolId: string) {
        return [...this.demand.values()].some((d) => d.poolId === poolId && isRunHostKey(d.boundKey) && !d.hostId && !d.failure && d.expiresAt > this.clock.now());
    }
    async abandonPrPushesOnHost(hostId: string, reason: string) {
        const n = this.pushes.get(hostId) ?? 0;
        if (n > 0) {
            this.pushes.set(hostId, 0);
            this.abandonedPushes.push({ hostId, reason });
        }
        return n;
    }
    async hostTrouble(hostId: string): Promise<HostTrouble> {
        return this.trouble.get(hostId) ?? { claimIds: [], reasons: [] };
    }
    async consumerEnded(hostId: string, boundKey: string, graceMs: number) {
        const endedAt = this.consumerEndedAt.get(boundKey);
        return endedAt !== undefined && this.clock.now() - endedAt >= graceMs && !this.heldOnHost.has(hostId);
    }
}

/** The hub's fleet routes: mints tokens, and lets a test say when a host's cell registered. */
export class FakeHubFleet implements HubFleetPort {
    readonly minted: Array<{ hostId: string; token: string; ttlSeconds?: number }> = [];
    readonly retired: string[] = [];
    readonly bound: Array<{ hostId: string; from: string; to: string }> = [];
    refuse?: string;
    /** The hub refuses the bind (a cell that is not connected, or already taken). */
    refuseBind = false;
    /** The next this-many retire calls fail, as a hub that restarts or answers 5xx. */
    failRetires = 0;

    async mint(req: { hostId: string; ttlSeconds?: number }) {
        if (this.refuse) return { ok: false as const, reason: this.refuse };
        const token = `kcf_test-${req.hostId}-${this.minted.length}`;
        this.minted.push({ hostId: req.hostId, token, ttlSeconds: req.ttlSeconds });
        return { ok: true as const, token };
    }
    async bind(hostId: string, from: string, to: string) {
        if (this.refuseBind) return false;
        this.bound.push({ hostId, from, to });
        return true;
    }
    async retire(hostId: string) {
        if (this.failRetires > 0) {
            this.failRetires--;
            throw new Error('hub fleet retire answered 503');
        }
        this.retired.push(hostId);
    }
}

export class FixedTemplates implements TemplateResolver {
    constructor(private readonly name: string | null) {}
    async resolve() {
        return this.name;
    }
}

/** A clock that only the durable sleeps move. */
export class FakeClock {
    constructor(public t = Date.parse('2026-11-17T12:00:00Z')) {}
    now = () => this.t;
}

/**
 * DBOS's step semantics for a pure workflow: each named step runs once and its outcome is kept (its output,
 * or the error it ended with); a replay returns the kept output or throws the kept error. A step given a
 * retry runs up to `maxAttempts` times before its error is kept. `crashAfter`: once that many steps
 * completed, the next one never returns, as a process that died mid-workflow (nothing after it runs,
 * nothing is thrown); `crashed` then resolves.
 */
export class RecordingSteps {
    readonly outputs = new Map<string, unknown>();
    /** Steps that ended in an error, and that error (kept as DBOS keeps it). */
    readonly failures = new Map<string, unknown>();
    /** How many times each step's function ran. */
    readonly attempts = new Map<string, number>();
    readonly ran: string[] = [];
    crashAfter?: number;
    /** This step runs (its effect happens) and the process dies before its output is kept. */
    crashInside?: string;
    private done = 0;
    private died!: () => void;
    readonly crashed = new Promise<void>((resolve) => (this.died = resolve));

    constructor(private readonly clock: FakeClock, private readonly onSleep?: (clock: FakeClock) => void | Promise<void>) {}

    step = async <T>(name: string, fn: () => Promise<T>, retry?: StepRetry): Promise<T> => {
        if (this.failures.has(name)) throw this.failures.get(name);
        if (this.outputs.has(name)) return this.outputs.get(name) as T;
        if (this.crashAfter !== undefined && this.done >= this.crashAfter) {
            this.crashAfter = undefined;
            this.died();
            return new Promise<T>(() => undefined);
        }
        let out: T;
        for (let attempt = 1; ; attempt++) {
            this.attempts.set(name, attempt);
            try {
                out = await fn();
                break;
            } catch (e) {
                if (retry && attempt < retry.maxAttempts) {
                    this.clock.t += retry.intervalSeconds * retry.backoffRate ** (attempt - 1) * 1000;
                    continue;
                }
                this.failures.set(name, e);
                this.ran.push(name);
                this.done++;
                throw e;
            }
        }
        if (this.crashInside === name) {
            this.crashInside = undefined;
            this.died();
            return new Promise<T>(() => undefined);
        }
        this.outputs.set(name, out);
        this.ran.push(name);
        this.done++;
        return out;
    };

    sleep = async (ms: number) => {
        this.clock.t += ms;
        await this.onSleep?.(this.clock);
    };
}

export type FleetDepsOverrides = Partial<Omit<PerRunHostDeps, 'step' | 'sleep' | 'now'>>;

/** runtime_kept_build_hosts in memory, as PgKeptBuildHostStore. */
export class InMemoryKeptBuildHosts implements KeptBuildHostStore {
    readonly rows: Array<KeptBuildHost & { at: number }> = [];
    /** Milliseconds the clock has moved (a test's clock). */
    now = 0;
    private row(k: KeptBuildHostKey) {
        return this.rows.find((r) => r.organizationId === k.organizationId && r.environmentId === k.environmentId && r.poolId === k.poolId);
    }
    async take(k: KeptBuildHostKey, cellBase: string, buildHostId: string, idleMs: number) {
        const r = this.row(k);
        if (!r || r.state !== 'stopped' || r.cellBase !== cellBase || this.now - r.at > idleMs) return null;
        Object.assign(r, { state: 'in_use', buildHostId, at: this.now });
        return { ...r };
    }
    async keep(h: Omit<KeptBuildHost, 'state' | 'buildHostId'>, maxHosts: number) {
        const r = this.row(h);
        if (this.rows.filter((x) => x.poolId === h.poolId && x !== r).length >= maxHosts) return false;
        if (r && r.providerId !== h.providerId) return false;
        if (r) Object.assign(r, { state: 'stopping', buildHostId: null, cellBase: h.cellBase, at: this.now });
        else this.rows.push({ ...h, state: 'stopping', buildHostId: null, at: this.now });
        return true;
    }
    async markStopped(k: KeptBuildHostKey, providerId: string) {
        const r = this.row(k);
        if (!r || r.providerId !== providerId || r.state !== 'stopping') return false;
        Object.assign(r, { state: 'stopped', at: this.now });
        return true;
    }
    async drop(k: KeptBuildHostKey, providerId: string) {
        const i = this.rows.findIndex((r) => r.providerId === providerId && r.organizationId === k.organizationId && r.environmentId === k.environmentId && r.poolId === k.poolId);
        if (i >= 0) this.rows.splice(i, 1);
    }
    async expired(pools: Array<{ poolId: string; idleMs: number; cellBase: string }>) {
        return this.rows.filter((r) => expiredRow(r, this.now - r.at, pools)).map((r) => ({ ...r }));
    }
    async all() {
        return this.rows.map((r) => ({ ...r }));
    }
}

/** runtime_env_templates in memory, as PgTemplateStore. */
/** The fake's PgTemplateStore BACKS_OFF: failed after `failedAfter` (a save the provider failed or a passing provider error: in the last SAVE_FAILED_BACKOFF_MINUTES), or refused by the provider's account within PROVIDER_BLOCKED_BACKOFF_HOURS; a stopped failed image bake only for PLATFORM_BAKE_RETRY_HOURS; never a watchdog-ended build. */
const backsOff = (r: { state: string; failure?: string | null; failedAt?: number; cellBase: string; failures?: number; baseRevision?: string }, failedAfter: Date, cellBase: string, baseRevision?: string | null) =>
    r.state === 'failed' &&
    r.cellBase === cellBase &&
    (!baseRevision || !r.baseRevision || r.baseRevision === baseRevision) &&
    (((r.failures ?? 0) >= TEMPLATE_STOP_AFTER_FAILURES && !(isPlatformBakeFailure(r.failure ?? '') && (r.failedAt ?? 0) <= Date.now() - PLATFORM_BAKE_RETRY_HOURS * 3_600_000)) || (!r.failure?.startsWith(WATCHDOG_FAILURE_PREFIX) &&
    (((r.failedAt ?? 0) > failedAfter.getTime() && !r.failure?.startsWith(SAVE_FAILED_PREFIX) && !r.failure?.startsWith(PROVIDER_TRANSIENT_FAILURE)) ||
        ((!!r.failure?.startsWith(SAVE_FAILED_PREFIX) || !!r.failure?.startsWith(PROVIDER_TRANSIENT_FAILURE)) && (r.failedAt ?? 0) > Date.now() - SAVE_FAILED_BACKOFF_MINUTES * 60_000) ||
        (!!r.failure?.startsWith(PROVIDER_BLOCKED_FAILURE) && (r.failedAt ?? 0) > Date.now() - PROVIDER_BLOCKED_BACKOFF_HOURS * 3_600_000))));

export class InMemoryTemplateStore implements TemplateStore {
    readonly rows: Array<TemplateRow & { failure?: string; setupHostId?: string; failedAt?: number; retired?: string; seq?: number; touchedAt?: number; mainSha?: string; mainSeen?: string; behind?: number; gone?: boolean; failures?: number; baseRevision?: string }> = [];
    /** Milliseconds added to every ready template's age (a test's clock). */
    ageMs = 0;
    private at = 0;
    private readonly readyAt = new Map<TemplateRow, number>();

    private row(o: string, e: string, p: string, f: string) {
        return this.rows.find((t) => t.organizationId === o && t.environmentId === e && t.poolId === p && t.fingerprint === f);
    }
    async find(o: string, e: string, p: string, f: string) {
        const r = this.row(o, e, p, f);
        return r ? { ...r } : null;
    }
    async readyName(o: string, e: string, p: string, cellBase: string) {
        const ready = this.rows.filter((t) => t.organizationId === o && t.environmentId === e && t.poolId === p && t.state === 'ready' && t.cellBase === cellBase);
        ready.sort((a, b) => (this.readyAt.get(b) ?? 0) - (this.readyAt.get(a) ?? 0));
        return ready[0]?.name ?? null;
    }
    async readyBaseRevision(o: string, e: string, p: string, cellBase: string) {
        const ready = this.rows.filter((t) => t.organizationId === o && t.environmentId === e && t.poolId === p && t.state === 'ready' && t.cellBase === cellBase);
        ready.sort((a, b) => (this.readyAt.get(b) ?? 0) - (this.readyAt.get(a) ?? 0));
        return ready[0]?.baseRevision ?? null;
    }
    async begin(t: Omit<TemplateRow, 'state'> & { setupHostId?: string }) {
        const r = this.row(t.organizationId, t.environmentId, t.poolId, t.fingerprint);
        if (!r) this.rows.push({ ...t, inputKey: t.inputKey ?? t.fingerprint, state: 'building', touchedAt: Date.now() });
        else if (r.state === 'failed' || r.state === 'replaced' || (r.state === 'ready' && r.cellBase !== t.cellBase))
            Object.assign(r, { state: 'building', gone: false, failures: r.cellBase === t.cellBase && (!t.baseRevision || r.baseRevision === t.baseRevision) && !(r.state === 'failed' && isStoppedPlatformBake(r.failure ?? '')) ? (r.failures ?? 0) : 0, touchedAt: Date.now(), setupHostId: t.setupHostId, name: t.name, cellBase: t.cellBase, baseRevision: t.baseRevision, inputKey: t.inputKey ?? t.fingerprint, retired: r.state === 'ready' && r.name !== t.name ? r.name : r.retired });
        else return false;
        return true;
    }
    async buildingSetupHosts() {
        return this.rows.filter((r) => r.state === 'building' && r.setupHostId).map((r) => r.setupHostId!);
    }
    async fail(t: Pick<TemplateRow, 'organizationId' | 'environmentId' | 'poolId' | 'fingerprint'>, reason: string, setupHostId?: string) {
        const r = this.row(t.organizationId, t.environmentId, t.poolId, t.fingerprint);
        if (r?.state !== 'building' || (setupHostId !== undefined && r.setupHostId !== setupHostId)) return;
        const counted = countsTowardStop(reason);
        const n = (r.failures ?? 0) + (counted ? 1 : 0);
        const stop = counted && (stopsAtOnce(reason) || n >= TEMPLATE_STOP_AFTER_FAILURES);
        Object.assign(r, { state: 'failed', failures: n, failure: stop ? `${RETRIES_STOPPED_PREFIX}:${n}:${reason}` : reason, failedAt: Date.now(), seq: ++this.at });
        return stop ? { stopped: n } : undefined;
    }
    async releaseStopped(t: Pick<TemplateRow, 'organizationId' | 'environmentId' | 'poolId' | 'fingerprint'>, cellBase: string) {
        const r = this.row(t.organizationId, t.environmentId, t.poolId, t.fingerprint);
        if (r?.state === 'failed' && r.cellBase === cellBase) Object.assign(r, { failures: 0, failedAt: 0 });
    }
    async stillBuilding(t: Pick<TemplateRow, 'organizationId' | 'environmentId' | 'poolId' | 'fingerprint'>, setupHostId: string) {
        const r = this.row(t.organizationId, t.environmentId, t.poolId, t.fingerprint);
        return r?.state === 'building' && r.setupHostId === setupHostId;
    }
    async touch(t: Pick<TemplateRow, 'organizationId' | 'environmentId' | 'poolId' | 'fingerprint'>, setupHostId: string) {
        const r = this.row(t.organizationId, t.environmentId, t.poolId, t.fingerprint);
        if (r?.state === 'building' && r.setupHostId === setupHostId) r.touchedAt = Date.now();
    }
    async building() {
        return this.rows.filter((r) => r.state === 'building').map((r) => ({ organizationId: r.organizationId, environmentId: r.environmentId, poolId: r.poolId, fingerprint: r.fingerprint, cellBase: r.cellBase, setupHostId: r.setupHostId ?? null, idleMs: Date.now() - (r.touchedAt ?? Date.now()) }));
    }
    async failStale(t: Pick<TemplateRow, 'organizationId' | 'environmentId' | 'poolId' | 'fingerprint'>, setupHostId: string | null, reason: string) {
        const r = this.row(t.organizationId, t.environmentId, t.poolId, t.fingerprint);
        if (r?.state !== 'building' || (r.setupHostId ?? null) !== setupHostId) return false;
        Object.assign(r, { state: 'failed', failure: `${WATCHDOG_FAILURE_PREFIX}${reason}`, failedAt: Date.now(), seq: ++this.at });
        return true;
    }
    async lastFailure(o: string, e: string, p: string, cellBase: string) {
        const rows = this.rows.filter((t) => t.organizationId === o && t.environmentId === e && t.poolId === p && t.cellBase === cellBase && t.seq !== undefined && (t.state === 'failed' || t.state === 'ready' || t.state === 'replaced'));
        rows.sort((a, b) => b.seq! - a.seq!);
        return rows[0]?.state === 'failed' ? (rows[0].failure ?? '') : null;
    }
    async isBuilding(o: string, e: string, p: string, cellBase: string) {
        return this.rows.some((t) => t.organizationId === o && t.environmentId === e && t.poolId === p && t.cellBase === cellBase && t.state === 'building');
    }
    private ofKey(o: string, e: string, p: string, key: string) {
        return this.rows.filter((t) => t.organizationId === o && t.environmentId === e && t.poolId === p && (t.inputKey ?? t.fingerprint) === key);
    }
    /** The rows' last touch, for strandedSnapshots' hour (failedAt for a failed row, else touchedAt). */
    private touched(r: { failedAt?: number; touchedAt?: number }) {
        return r.failedAt ?? r.touchedAt ?? 0;
    }
    /** The names a purged organization left (`runtime_snapshot_removals`): due at `removeAfter`, once more at `againAt`. */
    readonly removals = new Map<string, { removeAfter: number; againAt?: number }>();
    async strandedSnapshots(limit: number) {
        const live = new Set(this.rows.filter((r) => r.state === 'ready' || r.state === 'building').map((r) => r.name));
        const purged = [...this.removals].filter(([name, q]) => q.removeAfter <= Date.now() && !live.has(name)).map(([name]) => name);
        const names = this.rows.filter((r) => (r.state === 'replaced' || r.state === 'failed') && !r.gone && this.touched(r) < Date.now() - 3_600_000 && !live.has(r.name)).map((r) => r.name);
        const left = this.rows.flatMap((r) => (r.state === 'failed' && r.retired && this.touched(r) < Date.now() - 3_600_000 && !live.has(r.retired) ? [r.retired] : []));
        return [...new Set([...purged, ...names, ...left])].slice(0, limit);
    }
    async nameInUse(name: string) {
        return this.rows.some((r) => r.name === name && (r.state === 'ready' || r.state === 'building'));
    }
    async markSnapshotGone(name: string) {
        for (const r of this.rows) if (r.name === name && (r.state === 'replaced' || r.state === 'failed')) r.gone = true;
        for (const r of this.rows) if (r.retired === name && r.state !== 'building') delete r.retired;
        const q = this.removals.get(name);
        if (q?.againAt !== undefined) this.removals.set(name, { removeAfter: q.againAt });
        else this.removals.delete(name);
    }
    async savedSnapshots() {
        return new Set([...this.rows.filter((r) => r.state === 'ready' || r.state === 'building' || ((r.state === 'replaced' || r.state === 'failed') && !r.gone)).map((r) => r.name), ...this.removals.keys()]).size;
    }
    /** A stopped setup refusal of the environment on any pool, newer than `setupAt` (PgTemplateStore's SETUP_REFUSED_HOLD). */
    private setupRefused(o: string, e: string, setupAt?: Date) {
        return this.rows.some((r) => r.organizationId === o && r.environmentId === e && r.state === 'failed' && (r.failures ?? 0) > 0 && !!r.failure?.startsWith(`${RETRIES_STOPPED_PREFIX}:`) && r.failure.includes(`:${SETUP_REFUSED_FAILURE}`) && (!setupAt || (r.failedAt ?? 0) > setupAt.getTime()));
    }
    async holds(t: Pick<TemplateRow, 'organizationId' | 'environmentId' | 'poolId' | 'fingerprint' | 'cellBase'> & { baseRevision?: string | null }, failedAfter: Date, setupAt?: Date) {
        if (this.setupRefused(t.organizationId, t.environmentId, setupAt)) return true;
        return this.ofKey(t.organizationId, t.environmentId, t.poolId, t.fingerprint).some(
            (r) => (r.state === 'ready' && r.cellBase === t.cellBase) || (r.state === 'building' && r.cellBase === t.cellBase) || backsOff(r, failedAfter, t.cellBase, t.baseRevision),
        );
    }
    async readyOfKey(t: { organizationId: string; environmentId: string; poolId: string; cellBase: string; inputKey: string }) {
        const r = this.ofKey(t.organizationId, t.environmentId, t.poolId, t.inputKey).filter((x) => x.state === 'ready' && x.cellBase === t.cellBase).sort((a, b) => (this.readyAt.get(b) ?? 0) - (this.readyAt.get(a) ?? 0))[0];
        return r ? { mainSha: r.mainSha ?? null, ageMs: this.ageMs, commitsBehind: r.behind ?? 0, baseRevision: r.baseRevision ?? null } : null;
    }
    async noteMain(t: { organizationId: string; environmentId: string; poolId: string; cellBase: string; inputKey: string }, sha: string) {
        for (const r of this.ofKey(t.organizationId, t.environmentId, t.poolId, t.inputKey))
            if (r.state === 'ready' && r.cellBase === t.cellBase && r.mainSha !== sha && r.mainSeen !== sha) Object.assign(r, { mainSeen: sha, behind: (r.behind ?? 0) + 1 });
    }
    async refreshInFlight(t: { organizationId: string; environmentId: string; poolId: string; cellBase: string; inputKey: string; baseRevision?: string | null }, failedAfter: Date, setupAt?: Date) {
        if (this.setupRefused(t.organizationId, t.environmentId, setupAt)) return true;
        return this.ofKey(t.organizationId, t.environmentId, t.poolId, t.inputKey).some(
            (r) => (r.state === 'building' && r.cellBase === t.cellBase) || backsOff(r, failedAfter, t.cellBase, t.baseRevision),
        );
    }
    async promote(t: Pick<TemplateRow, 'organizationId' | 'environmentId' | 'poolId' | 'fingerprint'>, mainSha?: string) {
        const r = this.row(t.organizationId, t.environmentId, t.poolId, t.fingerprint)!;
        r.state = 'ready';
        Object.assign(r, { mainSha, mainSeen: mainSha, behind: 0, failures: 0 });
        const retired = r.retired;
        delete r.retired;
        if (retired && !this.removals.has(retired)) this.removals.set(retired, { removeAfter: Date.now() + 3_600_000 });
        this.readyAt.set(r, ++this.at);
        r.seq = this.at;
        const older = this.rows.filter((x) => x !== r && x.organizationId === t.organizationId && x.environmentId === t.environmentId && x.poolId === t.poolId && x.state === 'ready');
        for (const o of older) o.state = 'replaced';
        return [...older.map((o) => o.name), ...(retired ? [retired] : [])];
    }
    async retireOtherPools(o: string, e: string, poolIds: string[]) {
        const ready = this.rows.filter((r) => r.organizationId === o && r.environmentId === e && r.state === 'ready');
        const newest = Math.max(-1, ...ready.filter((r) => poolIds.includes(r.poolId)).map((r) => this.readyAt.get(r) ?? 0));
        const left = ready.filter((r) => !poolIds.includes(r.poolId) && (this.readyAt.get(r) ?? 0) < newest);
        for (const r of left) Object.assign(r, { state: 'replaced', touchedAt: Date.now() });
        return left.length;
    }
}
