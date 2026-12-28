import type { AccountUse, HostProvider } from '@libs/runtime/fleet/host-provider';
import { cellBaseOf, IMAGE_PROVIDERS } from '@libs/runtime/fleet/pool';
import { isWarmKey, mayBindWarm, newWarmKey, parseWarmKey, warmHostId } from '@libs/runtime/fleet/warm-host';
import { isPreviewHostKey, isRunHostKey } from '@libs/runtime/placement/candidate-pools';

import type { FleetMetrics } from './fleet-metrics';
import { fleetHostId, type Demand, type FleetStore, type StoredPool } from './fleet-store';
import type { HubFleetPort, PerRunHostInput, TemplateResolver } from './per-run-host';
import { refillSpares, sweepSpares, type SpareDeps } from './spare-hosts';

// One pass of the fleet controller (docs/runtime/host-providers.md §7.0): a
// level-triggered loop over Postgres rows (the Runs that asked for a host)
// and the provider's own list (what exists). It decides; each host's life is
// its own DBOS workflow, started here and idempotent by its id. Runs under
// the fleet's DistributedLocks lock, so one replica decides at a time.

/** After this long with no new failure, a pool whose breaker opened tries one host again (half-open). */
export const BREAKER_COOLDOWN_MS = 5 * 60_000;

export interface ReconcileDeps {
    store: FleetStore;
    /** Starts the host's workflow; a second start of the same host is a no-op. */
    start(input: PerRunHostInput): Promise<void>;
    providerFor(kind: string): HostProvider | undefined;
    installation: string;
    now(): number;
    /** Warm hosts only (docs section 7.0.1): the hub's rebind of a warm host's cell. Absent with `templates`: no warm host is made or taken. */
    hub?: Pick<HubFleetPort, 'bind'>;
    /** What tells a warm host's template is ready; never starts a build. */
    templates?: Pick<TemplateResolver, 'resolve'>;
    log(msg: string, fields: Record<string, unknown>): void;
    /** The setup hosts of environment templates building now (runtime_env_templates): not in the host rows, never orphans. */
    templateSetupHosts?(): Promise<string[]>;
    /** Absent: no metric. */
    metrics?: Pick<FleetMetrics, 'poolStatuses'>;
    /**
     * RUNTIME_FLEET_ORG_MIN_HOSTS: the hosts an organization may always hold before its fair share of a pool holds it back while
     * other organizations wait (`fairShare`). Absent: `ORG_MIN_HOSTS_DEFAULT`.
     */
    orgMinHosts?: number;
    /** Stopped spare hosts (docs §7.0.2): refilled on a pass that left no Run waiting, swept on the orphan pass. Absent: off. */
    spares?: SpareDeps;
}

/** What an organization may always hold of a pool, whatever its fair share comes to. */
export const ORG_MIN_HOSTS_DEFAULT = 1;

export interface ReconcileResult {
    started: string[];
    destroyed: string[];
}

const invalidWarned = new WeakMap<object, Set<string>>();
const warnedInvalid = (store: object): Set<string> => {
    let s = invalidWarned.get(store);
    if (!s) invalidWarned.set(store, (s = new Set()));
    return s;
};

const accountWarned = new WeakMap<object, Map<string, string>>();

/**
 * A full account named once per change, not on every tick: the line carries the figures and the instances that fill the account
 * (ours or not), the one thing an operator needs when `waiting_for_room` repeats. A pool whose account has room is forgotten, so
 * the next fill logs again.
 */
function logAccountFull(poolId: string, account: AccountUse | undefined, d: ReconcileDeps): void {
    let seen = accountWarned.get(d.store);
    if (!seen) accountWarned.set(d.store, (seen = new Map()));
    if (!account) {
        seen.delete(poolId);
        return;
    }
    const sig = JSON.stringify(account);
    if (seen.get(poolId) === sig) return;
    seen.set(poolId, sig);
    d.log('fleet.pool.account_full', { poolId, ...account });
}

export async function reconcileOnce(d: ReconcileDeps, opts: { orphans?: boolean } = {}): Promise<ReconcileResult> {
    const out: ReconcileResult = { started: [], destroyed: [] };
    const { pools, invalid } = await d.store.controlledPools();
    const statuses: Array<{ scalable: boolean; reason?: string }> = [];
    // A spec this fleet cannot read (a provider it no longer has, a field it does not know) takes no Run: its last status
    // would otherwise keep placement sending Runs to a pool nothing scales.
    // Logged once per pool, not on every tick: it is a standing condition an operator fixes by applying a valid spec, and a
    // line per tick would bury the log. A pool whose spec reads again is forgotten, so a later break logs again.
    const warned = warnedInvalid(d.store);
    for (const poolId of [...warned]) if (!invalid.includes(poolId)) warned.delete(poolId);
    for (const poolId of invalid) {
        if (!warned.has(poolId)) {
            warned.add(poolId);
            d.log('fleet.pool.invalid_spec', { poolId });
        }
        const status = { scalable: false, reason: 'invalid_spec' };
        statuses.push(status);
        await d.store.setPoolStatus(poolId, status);
    }
    for (const p of pools) {
        const { room, account, ...status } = await statusOf(p, d);
        logAccountFull(p.poolId, account, d);
        statuses.push(status);
        await d.store.setPoolStatus(p.poolId, status);
        if (!status.scalable) continue;
        let made = 0;
        let waiting = 0;
        // Of them, previews: they never have a warm host given up for them.
        let waitingPreviews = 0;
        let left = room;
        let reserved = 0;
        const warm = warmEnabled(p, d) ? await warmHosts(p, d) : [];
        const open = byPriority(await d.store.openDemand(p.poolId));
        // The demand that needs a host started on this pass, with the host it replaces (if any), in priority order.
        const wants: Array<{ demand: Demand; replaces?: string }> = [];
        for (const demand of open) {
            // A warm host of the Run's organization and environment, if one is ready, is the Run's host now.
            if (!demand.hostId && (await takeWarm(p, demand, warm, d))) continue;
            // A host already on its way is its workflow's; one never started (a start lost with its replica) starts now.
            let replaces: string | undefined;
            if (demand.hostId) {
                const host = await d.store.host(demand.hostId);
                // A Run that still asks after its host ended (destroyed under it, dev 2026-12-07) gets a new host, in its turn for room.
                // A shard's host is not replaced here: its demand lives as long as its suite, and the suite decides what to run again.
                if (host?.state === 'terminated' && demand.boundKey.startsWith('run:')) {
                    replaces = host.hostId;
                } else if (host) {
                    // A Run's host that has no machine yet (it waits for the environment template, or for room) is not in the account's count:
                    // its slot is kept for it, so a suite's shard behind it in this pass cannot take the last one (dev 2026-12-06).
                    if (isRunHostKey(demand.boundKey) && host.state === 'requested' && !host.providerId) reserved++;
                    continue;
                }
            }
            wants.push({ demand, replaces });
        }
        // A Run's two sides are one VM each and start together (gang): a side whose other side also waits for a host starts only
        // when the room holds both, so two Runs never each hold one VM while their other sides wait for room only they could free.
        const wanted = new Set(wants.map((w) => w.demand.boundKey));
        const pairDecided = new Map<string, boolean>();
        // Slots kept for the second side of a pair whose first side started this pass: the fair order may put another demand
        // between the two sides, and that one must not take the slot the pair was started on.
        let keptForPairs = 0;
        for (const { demand, replaces } of await fairOrder(p, open, wants, room, d)) {
            const other = otherSideOf(demand.boundKey);
            // The account can never hold what this demand needs awake at once (a Run's two VMs, or one): failed now, said, never
            // left to wait out its room window while the other side holds a VM.
            const needs = other ? 2 : 1;
            if (status.maxHosts !== undefined && status.maxHosts !== null && status.maxHosts < needs) {
                await d.store.failDemand(p.poolId, demand.boundKey, 'account_too_small');
                d.log('fleet.demand.account_too_small', { poolId: p.poolId, boundKey: demand.boundKey, maxHosts: status.maxHosts, needs });
                continue;
            }
            let free = left - keptForPairs;
            if (other && wanted.has(other)) {
                let go = pairDecided.get(demand.boundKey);
                if (go === undefined) {
                    go = free >= 2;
                    pairDecided.set(other, go);
                    if (go) keptForPairs++;
                } else if (go) {
                    keptForPairs--;
                    free++;
                }
                if (!go) {
                    waiting++;
                    continue;
                }
            }
            // The account holds no more hosts this pass: the demand waits, open, for a host to end.
            // A suite's shard and a preview also leave the slots kept for Runs' hosts that have no machine yet.
            if (free <= 0 || (classOf(demand.boundKey) >= 2 && free - reserved <= 0)) {
                waiting++;
                if (isPreviewHostKey(demand.boundKey)) waitingPreviews++;
                continue;
            }
            const hostId = replaces ? fleetHostId(p.poolId, demand.boundKey, replaces) : (demand.hostId ?? fleetHostId(p.poolId, demand.boundKey));
            if (replaces) {
                if (!(await d.store.rebindDemand(p.poolId, demand.boundKey, replaces, hostId))) continue;
                d.log('fleet.host.rebound', { poolId: p.poolId, boundKey: demand.boundKey, hostId, replaces });
            } else if (!demand.hostId && !(await d.store.claimDemand(p.poolId, demand.boundKey, hostId))) continue;
            await d.start({ hostId, poolId: p.poolId, boundKey: demand.boundKey, organizationId: demand.organizationId, environmentId: demand.environmentId });
            out.started.push(hostId);
            made++;
            left--;
        }
        if (waiting > 0) d.log('fleet.pool.waiting_for_room', { poolId: p.poolId, waiting, started: made });
        // A Run's host that has no machine yet holds no slot of the account: those past the room left wait for room too (its
        // workflow's create is refused, QA 2026-12-13: a warm host held the slot while two Runs' hosts waited 14 minutes and timed out).
        const starved = waiting - waitingPreviews + Math.max(0, reserved - Math.max(0, left));
        // A warm host is a guess about the next Run; demand that waits for room is a real one. Every ready warm host this demand
        // could use was bound above, so a warm host still idle serves none of it and only holds the room it waits for.
        if (starved > 0 && warm.length) await reclaimWarm(p, warm, starved, d);
        // Runs first: warm hosts are made only on a pass that made none for a Run, left none waiting, and has room left past the
        // slots kept for Runs' hosts with no machine yet. A full account would refuse every warm create, every pass.
        const idlePass = made === 0 && starved === 0 && left - reserved > 0;
        if (warmEnabled(p, d)) await topUpWarm(p, warm, idlePass, out, d);
        // Spares the same way: a create they spend is never one a waiting Run needed. Made in the background; their rows count them.
        const provider = d.providerFor(p.pool.provider);
        if (d.spares && p.pool.perRun.spares && provider && idlePass) {
            await refillSpares(p.poolId, p.pool, provider, d.spares).catch((e) => d.log('fleet.spare.refill_failed', { poolId: p.poolId, error: (e as Error).name }));
        }
    }
    // Read only after every pool was judged: a pass cut short says nothing rather than half the fleet.
    d.metrics?.poolStatuses(statuses);
    if (opts.orphans && d.spares) await sweepSpares(pools, d.providerFor, d.spares).catch((e) => d.log('fleet.spare.sweep_failed', { error: (e as Error).name }));
    if (opts.orphans) out.destroyed = await destroyOrphans(pools, d);
    return out;
}

/** The other side's key of a Run side's demand (`run:<org>/<run>/base` and `/pr`); null for any other key (a cold base is alone). */
export function otherSideOf(boundKey: string): string | null {
    const m = /^(run:.+)\/(base|pr)$/.exec(boundKey);
    return m ? `${m[1]}/${m[2] === 'base' ? 'pr' : 'base'}` : null;
}

/** The class of a demand: a Run's side (0), an environment setup's host or any other key (1), a suite's shard (2), a preview (3). */
const classOf = (boundKey: string) => (isRunHostKey(boundKey) ? 0 : isPreviewHostKey(boundKey) ? 3 : boundKey.startsWith('suite:') ? 2 : 1);

/**
 * Open demand in the order the account's room goes to it: a Run's side first (a Run's verdict waits on its one host, and a
 * person waits on the Run), then an environment's setup (a Run or a template waits on it), then a suite's shard (a suite, a
 * main baseline or a shadow included, runs on with the shards it has), then a preview (it never delays the others), each class oldest first. A baseline is not starved: it
 * takes the room in any pass where nothing ahead of it waits.
 */
function byPriority<T extends { boundKey: string }>(demand: T[]): T[] {
    return demand.map((x, i) => ({ x, i })).sort((a, b) => classOf(a.x.boundKey) - classOf(b.x.boundKey) || a.i - b.i).map(({ x }) => x);
}

/**
 * The order the pass hands out room when more than one organization waits for it (dev 2026-12: one org's two suites took ~32
 * hosts for an hour and other orgs' Runs ended in `capacity`). Classes keep their order (`byPriority`); inside a class, first
 * every org's demand up to its fair share, oldest first, then what is left, oldest first, so no room sits idle while anyone waits.
 *
 * An org's share is the pool's capacity (the hosts it holds now plus the room) split between the organizations with open
 * demand on it, at least `orgMinHosts`; the hosts an org already holds count against it. One org alone, or a pool with no
 * known ceiling, is not held back at all: a single-org installation still gets the whole pool.
 */
async function fairOrder<T extends { demand: Demand }>(p: StoredPool, open: Demand[], wants: T[], room: number, d: ReconcileDeps): Promise<T[]> {
    if (!Number.isFinite(room) || new Set(wants.map((w) => w.demand.organizationId)).size < 2) return wants;
    const held = new Map<string, number>();
    let total = 0;
    for (const h of await d.store.liveHosts(p.poolId)) {
        if (h.state === 'failed' || !h.organizationId) continue;
        held.set(h.organizationId, (held.get(h.organizationId) ?? 0) + 1);
        total++;
    }
    const orgs = new Set(open.map((x) => x.organizationId)).size;
    const share = Math.max(d.orgMinHosts ?? ORG_MIN_HOSTS_DEFAULT, Math.floor((total + room) / orgs));
    const out: T[] = [];
    for (const cls of [0, 1, 2, 3]) {
        const later: T[] = [];
        for (const w of wants) {
            if (classOf(w.demand.boundKey) !== cls) continue;
            const org = w.demand.organizationId;
            const has = held.get(org) ?? 0;
            if (has < share) {
                held.set(org, has + 1);
                out.push(w);
            } else later.push(w);
        }
        out.push(...later);
    }
    return out;
}

async function statusOf(p: StoredPool, d: ReconcileDeps): Promise<{ scalable: boolean; reason?: string; hostClass?: { memoryMb: number; cpus: number }; maxHosts?: number | null; room: number; account?: AccountUse }> {
    if (p.pool.lifecycle !== 'perRun') return { scalable: false, reason: 'lifecycle_not_built', room: 0 };
    const provider = d.providerFor(p.pool.provider);
    if (!provider) return { scalable: false, reason: 'provider_not_configured', room: 0 };
    const failures = p.status.consecutiveFailures ?? 0;
    const lastFailureAt = p.status.lastFailureAt ? Date.parse(p.status.lastFailureAt) : 0;
    if (failures >= p.pool.health.maxConsecutiveFailures && d.now() - lastFailureAt < BREAKER_COOLDOWN_MS) return { scalable: false, reason: 'breaker_open', room: 0 };
    // An agent37 host boots only from a saved image: with no cell base to fall back on, a Run whose environment has no
    // template would fail at once, so the pool takes none and placement moves it on (§8.2).
    if (IMAGE_PROVIDERS.has(p.pool.provider)) {
        const base = cellBaseOf(p.pool.hostClass);
        if (!base) return { scalable: false, reason: 'base_missing', room: 0 };
        // An unanswered read changes nothing, as for quotas below.
        const image = provider.images ? await provider.images.get(base).catch(() => undefined) : undefined;
        if (image === null || (image && image.state !== 'ready')) return { scalable: false, reason: 'base_missing', room: 0 };
    }
    // The provider's own word on starts and sizes, when it has one; an unanswered read changes nothing.
    const quotas = await provider.quotas(p.pool.hostClass).catch(() => null);
    if (quotas && !quotas.classAvailable) return { scalable: false, reason: 'class_unavailable', room: 0 };
    if (quotas && quotas.startsRemaining.minute === 0) return { scalable: false, reason: 'rate_budget', room: 0 };
    const facts = provider.describe(p.pool.hostClass);
    // How many hosts the account holds now (agent37: memory awake under the account's limit). A full account is a queue, not
    // a broken pool: the pool stays scalable, placement keeps sending it Runs, and their demand waits for a host to end.
    const room = !quotas ? Infinity : !quotas.canStart ? 0 : quotas.maxActiveHosts === null ? Infinity : Math.max(1, quotas.maxActiveHosts - quotas.activeHosts);
    // The account's ceiling, so a suite never plans more shards than can be awake at once (it would hold some and wait on the rest).
    // Written only from an answered read: an unanswered one keeps the last.
    return { scalable: true, hostClass: { memoryMb: facts.memoryMb, cpus: facts.vcpu }, ...(quotas ? { maxHosts: quotas.maxActiveHosts } : {}), room, ...(room === 0 && quotas?.account ? { account: quotas.account } : {}) };
}

/**
 * A provider host of this installation whose tag names no live host row was never ours to keep: its row is
 * terminated or was never written (rows are written before every create). Destroyed, never another
 * installation's (list filters by the installation tag, destroy refuses it).
 *
 * The provider is listed before the rows are read. Per-host workflows run on every replica, outside the
 * reconcile lock, and each writes its row before its create: a machine the list returns had its row
 * written before the list began, so the read after it sees that row. Reading the rows first would miss a
 * host made between the two reads and destroy it.
 */
async function destroyOrphans(pools: StoredPool[], d: ReconcileDeps): Promise<string[]> {
    const destroyed: string[] = [];
    for (const kind of new Set(pools.map((p) => p.pool.provider))) {
        const provider = d.providerFor(kind);
        if (!provider) continue;
        let hosts;
        try {
            hosts = await provider.list({ installation: d.installation });
        } catch (e) {
            d.log('fleet.orphan.list_failed', { provider: kind, error: (e as Error).name });
            continue;
        }
        if (hosts.length === 0) continue;
        const rows = await d.store.liveHosts();
        // A spare (§7.0.2) is named by its row; a resumed one keeps its spare tag and is named by the provider id on its host row.
        const spareTags = d.spares ? (await d.spares.store.all()).map((s) => s.hostTag) : [];
        const live = new Set([...rows.map((h) => h.hostId), ...((await d.templateSetupHosts?.()) ?? []), ...spareTags]);
        const liveProviderIds = new Set(rows.flatMap((h) => (h.providerId ? [h.providerId] : [])));
        for (const h of hosts) {
            if ((h.tags.host && live.has(h.tags.host)) || liveProviderIds.has(h.providerId)) continue;
            await provider.destroy(h.providerId);
            destroyed.push(h.providerId);
            d.log('fleet.orphan.destroyed', { provider: kind, providerId: h.providerId, hostId: h.tags.host ?? null });
        }
    }
    return destroyed;
}

/** Warm hosts need the pool's setting, the hub's bind and a template reader. */
const warmEnabled = (p: StoredPool, d: ReconcileDeps) => !!p.pool.perRun.warm && !!d.hub && !!d.templates;

/** What a warm top-up leaves for Runs of the provider's start budget: it never spends the last starts of a minute, an hour or a day. */
export const WARM_START_RESERVE = { minute: 4, hour: 15, day: 50 };

type WarmRow = { hostId: string; boundKey: string; state: string };

/** The pool's live warm hosts (bound to no Run yet), each started again: a start is idempotent by its id, and one lost with its replica runs now. */
async function warmHosts(p: StoredPool, d: ReconcileDeps): Promise<WarmRow[]> {
    const rows = (await d.store.liveHosts(p.poolId)).flatMap((h) => (isWarmKey(h.boundKey) ? [{ hostId: h.hostId, boundKey: h.boundKey, state: h.state }] : []));
    for (const w of rows) {
        const key = parseWarmKey(w.boundKey)!;
        if (w.state === 'requested') await d.start({ hostId: w.hostId, poolId: p.poolId, boundKey: w.boundKey, organizationId: key.organizationId, environmentId: key.environmentId });
    }
    return rows;
}

/**
 * Binds a ready warm host to a Run's demand: the host row first (the compare-and-set that decides between this Run and the
 * host's idle expiry), then the hub's rebind of the cell, then the demand. Only a host made for the Run's own organization and
 * environment, and only a plain Run key. A hub that refuses puts the row back, and the Run gets a host made for it as before.
 */
async function takeWarm(p: StoredPool, demand: Demand, warm: WarmRow[], d: ReconcileDeps): Promise<boolean> {
    // A warm host is kept for the next Run: a preview never takes it (it goes last for room).
    if (!demand.environmentId || !d.hub || isPreviewHostKey(demand.boundKey)) return false;
    const i = warm.findIndex((w) => {
        const k = parseWarmKey(w.boundKey);
        return w.state === 'ready' && !!k && k.organizationId === demand.organizationId && k.environmentId === demand.environmentId && mayBindWarm(w.boundKey, demand.boundKey);
    });
    if (i < 0) return false;
    const host = warm[i];
    if (!(await d.store.rebindHost(host.hostId, host.boundKey, demand.boundKey))) return false;
    let bound = false;
    try {
        bound = await d.hub.bind(host.hostId, host.boundKey, demand.boundKey);
    } catch (e) {
        d.log('fleet.warm.bind_failed', { poolId: p.poolId, hostId: host.hostId, error: (e as Error).name });
    }
    if (!bound || !(await d.store.claimDemand(p.poolId, demand.boundKey, host.hostId))) {
        // Back to warm, unless the host is already taken: then its workflow serves a Run key nobody asks for and ends it.
        await d.store.rebindHost(host.hostId, demand.boundKey, host.boundKey);
        return false;
    }
    warm.splice(i, 1);
    d.log('fleet.warm.bound', { poolId: p.poolId, hostId: host.hostId });
    return true;
}

/**
 * Gives back idle warm hosts while demand waits for room (dev QA 2026-12-11: one warm host held the account's only slot for its
 * whole idle window while two Runs timed out waiting for a machine). Only a ready host still on its warm key: the same
 * compare-and-set as its own idle expiry (store.expireWarmHost), so a host a Run took in between is never touched, and its
 * workflow tears it down on its next read. A warm host still booting is left alone: it holds no claim to give back yet.
 */
async function reclaimWarm(p: StoredPool, warm: WarmRow[], waiting: number, d: ReconcileDeps): Promise<void> {
    const freed = new Set<WarmRow>();
    for (const w of warm) {
        if (freed.size >= waiting) break;
        if (w.state !== 'ready' || !(await d.store.expireWarmHost(w.hostId, w.boundKey))) continue;
        freed.add(w);
        d.log('fleet.warm.reclaimed', { poolId: p.poolId, hostId: w.hostId, waiting });
    }
    if (freed.size) warm.splice(0, warm.length, ...warm.filter((w) => !freed.has(w)));
}

/**
 * Makes warm hosts up to `warm.perEnvironment` for each organization and environment whose Runs asked this pool within
 * the idle window, from a ready template only (nothing here starts a build), up to `warm.maxHosts` in the pool. Skipped when the
 * pool made a host for a Run on this pass, the account has no room for another host, or the provider's start budget is near its limit. The pool's breaker and
 * quota gates already ran (a pool that is not scalable never gets here), and a warm host's failure counts in the breaker.
 */
async function topUpWarm(p: StoredPool, warm: WarmRow[], idlePass: boolean, out: ReconcileResult, d: ReconcileDeps) {
    const cfg = p.pool.perRun.warm!;
    if (!idlePass || warm.length >= cfg.maxHosts) return;
    const provider = d.providerFor(p.pool.provider);
    // A warm host spends a start the Runs may need: with the provider's budget unread, no warm host is made this pass.
    let quotas: Awaited<ReturnType<NonNullable<typeof provider>['quotas']>> | undefined;
    try {
        quotas = await provider?.quotas(p.pool.hostClass);
    } catch (e) {
        d.log('fleet.warm.quotas_unread', { poolId: p.poolId, error: (e as Error).name });
        return;
    }
    const s = quotas?.startsRemaining;
    if (s && ((s.minute !== null && s.minute < WARM_START_RESERVE.minute) || (s.hour !== null && s.hour < WARM_START_RESERVE.hour) || (s.day !== null && s.day < WARM_START_RESERVE.day))) return;
    const base = cellBaseOf(p.pool.hostClass) ?? '';
    for (const env of await d.store.recentEnvironments(p.poolId, cfg.idleMinutes * 60_000)) {
        const have = warm.filter((w) => {
            const k = parseWarmKey(w.boundKey);
            return k?.organizationId === env.organizationId && k.environmentId === env.environmentId;
        }).length;
        // The template of this environment on this pool, ready now; none (not built, building, failed) makes no host.
        if (have >= cfg.perEnvironment || !(await d.templates!.resolve({ ...env, poolId: p.poolId, provider: p.pool.provider, cellBase: base }))) continue;
        for (let n = have; n < cfg.perEnvironment && warm.length < cfg.maxHosts; n++) {
            const boundKey = newWarmKey(env.organizationId, env.environmentId);
            const hostId = warmHostId(boundKey);
            // Written here so the next pass counts the host before its workflow has run its first step.
            await d.store.insertHost({ hostId, poolId: p.poolId, provider: p.pool.provider, boundKey, organizationId: env.organizationId, usdPerHour: p.pool.price?.usdPerHostHour });
            await d.start({ hostId, poolId: p.poolId, boundKey, organizationId: env.organizationId, environmentId: env.environmentId });
            warm.push({ hostId, boundKey, state: 'requested' });
            out.started.push(hostId);
            d.log('fleet.warm.started', { poolId: p.poolId, hostId });
        }
    }
}
