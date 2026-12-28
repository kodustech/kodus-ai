import { parseHostPool } from '@libs/runtime/fleet/pool';
import { FakeHostProvider } from '@libs/runtime/fleet/testing';
import { mayBindWarm, newWarmKey, parseWarmKey, warmHostId } from '@libs/runtime/fleet/warm-host';
import { devSealKey } from '../testing/dev-seal-key';

import { fleetHostId } from './fleet-store';
import { runPerRunHost, type PerRunHostDeps, type PerRunHostInput, type TemplateResolver } from './per-run-host';
import { reconcileOnce, WARM_START_RESERVE, type ReconcileDeps } from './reconcile';
import { FakeClock, FakeHubFleet, InMemoryFleetStore, RecordingSteps } from './testing';

// Warm perRun hosts (docs/runtime/host-providers.md section 7.0.1): made ahead from a ready template, bound to
// no Run, bound to the first Run of the same organization and environment that asks, never kept after a Run.

type Warm = { perEnvironment: number; idleMinutes?: number; maxHosts?: number };

const spec = (warm?: Warm) =>
    parseHostPool({
        kind: 'HostPool',
        name: 'agent37-eu-perrun',
        scope: 'kodus',
        provider: 'fake',
        lifecycle: 'perRun',
        hostClass: { kind: 'HostClass', name: 'fake', provider: 'fake' },
        perRun: { registrationTimeoutSeconds: 600, maxRunMinutes: 120, ...(warm ? { warm } : {}) },
    });

/** The template of each environment, mutable by a test (a rebuild changes it, a deleted environment has none). */
class Templates implements TemplateResolver {
    readonly names: Record<string, string | null> = { 'org-a/env-1': 'tpl-1', 'org-a/env-2': 'tpl-2', 'org-b/env-1': 'tpl-b1' };
    resolveCalls = 0;
    async resolve(req: { organizationId: string; environmentId: string | null }) {
        this.resolveCalls++;
        return this.names[`${req.organizationId}/${req.environmentId}`] ?? null;
    }
}

function world(warm: Warm | null = { perEnvironment: 1, idleMinutes: 30 }) {
    const clock = new FakeClock();
    const store = new InMemoryFleetStore(clock);
    const poolId = store.addPool(spec(warm ?? undefined));
    const provider = new FakeHostProvider({ installation: 'it', startState: 'running' });
    const hub = new FakeHubFleet();
    const templates = new Templates();
    const started: PerRunHostInput[] = [];
    const rd: ReconcileDeps = {
        store,
        start: async (input) => {
            started.push(input);
            await store.insertHost({ hostId: input.hostId, poolId: input.poolId, provider: 'fake', boundKey: input.boundKey, organizationId: input.organizationId });
        },
        providerFor: (k) => (k === 'fake' ? provider : undefined),
        installation: 'it',
        now: clock.now,
        log: () => undefined,
        hub,
        templates,
    };
    return { clock, store, poolId, provider, hub, templates, started, rd };
}

/** A warm host that registered: its row ready, as its workflow leaves it. */
function readyWarm(w: ReturnType<typeof world>, org = 'org-a', env = 'env-1') {
    const boundKey = newWarmKey(org, env);
    const hostId = warmHostId(boundKey);
    w.store.hosts.set(hostId, { hostId, poolId: w.poolId, provider: 'fake', providerId: `p-${hostId}`, state: 'ready', boundKey, organizationId: org });
    return { boundKey, hostId };
}

const run = (w: ReturnType<typeof world>, runId: string, org = 'org-a', env: string | null = 'env-1') =>
    w.store.addDemand({ poolId: w.poolId, boundKey: `run:${org}/${runId}`, organizationId: org, environmentId: env, runId });

/** Each warm host once: a start of a host still booting is repeated every pass (it is idempotent by its id). */
const warmStarts = (w: ReturnType<typeof world>) => [...new Map(w.started.filter((s) => s.boundKey.startsWith('warm:')).map((s) => [s.hostId, s])).values()];
const runStarts = (w: ReturnType<typeof world>) => w.started.filter((s) => s.boundKey.startsWith('run:'));

describe('warm hosts: the reconcile pass', () => {
    // A pair split across hosts (pool ownHostPerSide, or a pair too big for one host) asks one host per side.
    it("binds a ready warm host to each side of a split Run, one host per side, and makes none for them", async () => {
        const w = world({ perEnvironment: 2, idleMinutes: 30 });
        const a = readyWarm(w);
        const b = readyWarm(w);
        for (const side of ['base', 'pr']) w.store.addDemand({ poolId: w.poolId, boundKey: `run:org-a/r-1/${side}`, organizationId: 'org-a', environmentId: 'env-1', runId: 'r-1' });
        await reconcileOnce(w.rd);
        expect(w.hub.bound.map((x) => x.to).sort()).toEqual(['run:org-a/r-1/base', 'run:org-a/r-1/pr']);
        expect(new Set(w.hub.bound.map((x) => x.hostId))).toEqual(new Set([a.hostId, b.hostId]));
        expect(runStarts(w)).toEqual([]);
    });

    it("a preview never takes a Run's warm host, nor has one given up to make room for it", async () => {
        const w = world();
        const { hostId, boundKey } = readyWarm(w);
        w.provider.quotas = async () => ({ canStart: false, activeHosts: 1, maxActiveHosts: 1, startsRemaining: { minute: null, hour: null, day: null }, classAvailable: true });
        for (const env of ['env-1', 'env-2']) w.store.addDemand({ poolId: w.poolId, boundKey: `run:org-a/prv_aaaaaaaaaaaaaaaaaaaaaaaaaa.${env === 'env-1' ? 1 : 2}`, organizationId: 'org-a', environmentId: env, runId: null });
        await reconcileOnce(w.rd);
        expect(w.hub.bound).toEqual([]);
        expect(w.store.hosts.get(hostId)).toMatchObject({ state: 'ready', boundKey });
        expect(runStarts(w)).toEqual([]);
    });

    it('binds only the matching environment’s first-pass suite demand and replenishes its standby', async () => {
        const w = world();
        const warm = readyWarm(w);
        for (const [boundKey, environmentId] of [['suite:org-a/elsewhere/0', 'env-2'], ['suite:org-a/s/62', 'env-1'], ['suite:org-a/s/0', 'env-1']]) {
            w.store.addDemand({ poolId: w.poolId, boundKey, organizationId: 'org-a', environmentId, runId: null });
        }
        await reconcileOnce(w.rd);
        expect(w.hub.bound).toEqual([{ hostId: warm.hostId, from: warm.boundKey, to: 'suite:org-a/s/0' }]);
        await reconcileOnce(w.rd);
        expect(warmStarts(w).some(s => s.environmentId === 'env-1')).toBe(true);
    });

    it('binds a ready warm host to the Run that asks, and makes no host for it', async () => {
        const w = world();
        const warm = readyWarm(w);
        run(w, 'r-1');
        await reconcileOnce(w.rd);
        expect(w.hub.bound).toEqual([{ hostId: warm.hostId, from: warm.boundKey, to: 'run:org-a/r-1' }]);
        expect(w.store.hosts.get(warm.hostId)!.boundKey).toBe('run:org-a/r-1');
        expect(w.store.demand.get(`${w.poolId}\nrun:org-a/r-1`)!.hostId).toBe(warm.hostId);
        // No host was made for the Run; the one started is the warm host that replaces the taken one.
        expect(runStarts(w)).toEqual([]);
        expect(warmStarts(w)).toHaveLength(1);
    });

    it('tops the pool up to perEnvironment for the environments whose Runs asked lately, from a ready template only', async () => {
        const w = world({ perEnvironment: 2, idleMinutes: 30 });
        run(w, 'r-1');
        // The first pass makes the Run's host; warm hosts wait for a pass with no Run to serve.
        await reconcileOnce(w.rd);
        expect(warmStarts(w)).toEqual([]);
        await reconcileOnce(w.rd);
        expect(warmStarts(w)).toHaveLength(2);
        expect(warmStarts(w).every((s) => s.organizationId === 'org-a' && s.environmentId === 'env-1' && parseWarmKey(s.boundKey)?.environmentId === 'env-1')).toBe(true);
        // Counted, not made again.
        await reconcileOnce(w.rd);
        expect(warmStarts(w)).toHaveLength(2);
    });

    it('makes no warm host for an environment with no ready template, and starts no build', async () => {
        const w = world();
        w.templates.names['org-a/env-1'] = null;
        run(w, 'r-1');
        await reconcileOnce(w.rd);
        await reconcileOnce(w.rd);
        expect(warmStarts(w)).toEqual([]);
    });

    it('never gives a warm host to another organization or another environment', async () => {
        const w = world();
        const warm = readyWarm(w, 'org-a', 'env-1');
        run(w, 'r-b', 'org-b', 'env-1');
        run(w, 'r-2', 'org-a', 'env-2');
        run(w, 'r-3', 'org-a', null);
        await reconcileOnce(w.rd);
        expect(w.hub.bound).toEqual([]);
        expect(w.store.hosts.get(warm.hostId)!.boundKey).toBe(warm.boundKey);
        expect(runStarts(w).map((s) => s.boundKey).sort()).toEqual(['run:org-a/r-2', 'run:org-a/r-3', 'run:org-b/r-b']);
    });

    it("takes only a ready host: one still booting is not the Run's", async () => {
        const w = world();
        const warm = readyWarm(w);
        w.store.hosts.get(warm.hostId)!.state = 'bootstrapping';
        run(w, 'r-1');
        await reconcileOnce(w.rd);
        expect(w.hub.bound).toEqual([]);
        expect(runStarts(w).map((s) => s.boundKey)).toEqual(['run:org-a/r-1']);
    });

    it('a host serves one Run: the second Run of the environment gets another host, never the bound one', async () => {
        const w = world();
        readyWarm(w);
        run(w, 'r-1');
        run(w, 'r-2');
        await reconcileOnce(w.rd);
        expect(w.hub.bound).toHaveLength(1);
        expect(runStarts(w).map((s) => s.boundKey)).toEqual(['run:org-a/r-2']);
    });

    it('a hub that refuses the bind puts the host back as warm and the Run gets a host made for it', async () => {
        const w = world();
        const warm = readyWarm(w);
        w.hub.refuseBind = true;
        run(w, 'r-1');
        await reconcileOnce(w.rd);
        expect(w.store.hosts.get(warm.hostId)!.boundKey).toBe(warm.boundKey);
        expect(w.store.demand.get(`${w.poolId}\nrun:org-a/r-1`)!.hostId).toBe(fleetHostId(w.poolId, 'run:org-a/r-1'));
    });

    it('is off by default: a pool with no warm setting keeps no host, takes none, and never reads a template for it', async () => {
        const w = world(null);
        readyWarm(w);
        run(w, 'r-1');
        await reconcileOnce(w.rd);
        await reconcileOnce(w.rd);
        expect(w.started.map((s) => s.boundKey)).toEqual(['run:org-a/r-1']);
        expect(w.templates.resolveCalls).toBe(0);
        expect(w.hub.bound).toEqual([]);
    });

    it('stays under maxHosts for the whole pool', async () => {
        const w = world({ perEnvironment: 1, idleMinutes: 30, maxHosts: 1 });
        run(w, 'r-1', 'org-a', 'env-1');
        run(w, 'r-2', 'org-a', 'env-2');
        await reconcileOnce(w.rd);
        await reconcileOnce(w.rd);
        expect(warmStarts(w)).toHaveLength(1);
    });

    it("leaves the provider's start budget for Runs: no warm host when the minute, hour or day is near its limit", async () => {
        const w = world();
        run(w, 'r-1');
        await reconcileOnce(w.rd);
        const quotas = jest.spyOn(w.provider, 'quotas');
        const answer = (startsRemaining: { minute: number; hour: number; day: number }) => ({ canStart: true, classAvailable: true, activeHosts: 0, maxActiveHosts: null, startsRemaining });
        for (const s of [
            { minute: WARM_START_RESERVE.minute - 1, hour: 60, day: 200 },
            { minute: 12, hour: WARM_START_RESERVE.hour - 1, day: 200 },
            { minute: 12, hour: 60, day: WARM_START_RESERVE.day - 1 },
        ]) {
            quotas.mockResolvedValue(answer(s));
            await reconcileOnce(w.rd);
        }
        expect(warmStarts(w)).toEqual([]);
        quotas.mockResolvedValue(answer({ minute: 12, hour: 60, day: 200 }));
        await reconcileOnce(w.rd);
        expect(warmStarts(w)).toHaveLength(1);
    });

    it('makes none while the account has no room for another host, so a full account is not asked to create one every pass', async () => {
        const w = world();
        run(w, 'r-1');
        await reconcileOnce(w.rd);
        const quotas = jest.spyOn(w.provider, 'quotas');
        const answer = (room: { canStart: boolean; activeHosts: number; maxActiveHosts: number | null }) => ({ ...room, classAvailable: true, startsRemaining: { minute: 12, hour: 60, day: 200 } });
        // The account is full (agent37: an environment template build holds the memory).
        quotas.mockResolvedValue(answer({ canStart: false, activeHosts: 1, maxActiveHosts: 1 }));
        await reconcileOnce(w.rd);
        await reconcileOnce(w.rd);
        expect(warmStarts(w)).toEqual([]);
        // The Run's host got its machine (it counts in the account now), and the account has room again.
        const [mine] = runStarts(w);
        Object.assign(w.store.hosts.get(mine.hostId)!, { state: 'ready', providerId: 'p-run' });
        quotas.mockResolvedValue(answer({ canStart: true, activeHosts: 1, maxActiveHosts: 2 }));
        await reconcileOnce(w.rd);
        expect(warmStarts(w)).toHaveLength(1);
    });

    it('gives an idle warm host back when a Run of another environment waits for room, and keeps it while nothing waits', async () => {
        const w = world();
        const idle = readyWarm(w, 'org-a', 'env-2');
        const quotas = jest.spyOn(w.provider, 'quotas');
        const answer = (room: { canStart: boolean; activeHosts: number; maxActiveHosts: number | null }) => ({ ...room, classAvailable: true, startsRemaining: { minute: 12, hour: 60, day: 200 } });
        // The account holds one host, and the warm host is it.
        quotas.mockResolvedValue(answer({ canStart: false, activeHosts: 1, maxActiveHosts: 1 }));
        await reconcileOnce(w.rd);
        expect(w.store.hosts.get(idle.hostId)!.state).toBe('ready');
        run(w, 'r-1', 'org-a', 'env-1');
        await reconcileOnce(w.rd);
        expect(w.store.hosts.get(idle.hostId)!.state).toBe('terminating');
        expect(runStarts(w)).toEqual([]);
        // Its teardown frees the slot: the Run gets its host on a later pass, and no warm host is made while it waited.
        quotas.mockResolvedValue(answer({ canStart: true, activeHosts: 0, maxActiveHosts: 1 }));
        await reconcileOnce(w.rd);
        expect(runStarts(w).map((s) => s.boundKey)).toEqual(['run:org-a/r-1']);
    });

    it("gives an idle warm host back when a Run's own host has no machine because the account is full (QA 2026-12-13)", async () => {
        const w = world();
        const quotas = jest.spyOn(w.provider, 'quotas');
        const answer = (room: { canStart: boolean; activeHosts: number; maxActiveHosts: number | null }) => ({ ...room, classAvailable: true, startsRemaining: { minute: 12, hour: 60, day: 200 } });
        // The pass had room, so the Run's host was started; its create then met a full account (the warm host, made meanwhile).
        quotas.mockResolvedValue(answer({ canStart: true, activeHosts: 0, maxActiveHosts: 1 }));
        run(w, 'r-1', 'org-a', 'env-1');
        await reconcileOnce(w.rd);
        const [host] = runStarts(w);
        expect(w.store.hosts.get(host.hostId)!.state).toBe('requested');
        const idle = readyWarm(w, 'org-a', 'env-2');
        quotas.mockResolvedValue(answer({ canStart: false, activeHosts: 1, maxActiveHosts: 1 }));
        await reconcileOnce(w.rd);
        expect(w.store.hosts.get(idle.hostId)!.state).toBe('terminating');
        // No warm host is made while it waits: its slot is the Run's.
        expect(warmStarts(w)).toEqual([]);
    });

    it('keeps the slot of a Run host with no machine yet from warm hosts while the account still has room', async () => {
        const w = world();
        const quotas = jest.spyOn(w.provider, 'quotas');
        const answer = (room: { canStart: boolean; activeHosts: number; maxActiveHosts: number | null }) => ({ ...room, classAvailable: true, startsRemaining: { minute: 12, hour: 60, day: 200 } });
        quotas.mockResolvedValue(answer({ canStart: true, activeHosts: 0, maxActiveHosts: 1 }));
        run(w, 'r-1', 'org-a', 'env-1');
        await reconcileOnce(w.rd);
        // The Run's host waits for its template, no machine: the one slot left is kept for it, not spent on a warm host.
        await reconcileOnce(w.rd);
        await reconcileOnce(w.rd);
        expect(warmStarts(w)).toEqual([]);
    });

    it("gives an idle warm host back when the room left is smaller than the Runs' hosts still without a machine", async () => {
        const w = world();
        const quotas = jest.spyOn(w.provider, 'quotas');
        const answer = (room: { canStart: boolean; activeHosts: number; maxActiveHosts: number | null }) => ({ ...room, classAvailable: true, startsRemaining: { minute: 12, hour: 60, day: 200 } });
        quotas.mockResolvedValue(answer({ canStart: true, activeHosts: 0, maxActiveHosts: 2 }));
        run(w, 'r-1', 'org-a', 'env-1');
        run(w, 'r-2', 'org-b', 'env-1');
        await reconcileOnce(w.rd);
        expect(runStarts(w)).toHaveLength(2);
        // Two Runs' hosts have no machine; the warm host takes one of the two slots, so one slot is left for two.
        const idle = readyWarm(w, 'org-a', 'env-2');
        quotas.mockResolvedValue(answer({ canStart: true, activeHosts: 1, maxActiveHosts: 2 }));
        await reconcileOnce(w.rd);
        expect(w.store.hosts.get(idle.hostId)!.state).toBe('terminating');
        expect(warmStarts(w)).toEqual([]);
    });

    it('gives back no more warm hosts than there is demand waiting, and never one a Run took or one still booting', async () => {
        const w = world({ perEnvironment: 3, idleMinutes: 30 });
        const a = readyWarm(w, 'org-a', 'env-2');
        const b = readyWarm(w, 'org-a', 'env-2');
        const booting = readyWarm(w, 'org-a', 'env-2');
        w.store.hosts.get(booting.hostId)!.state = 'provisioning';
        jest.spyOn(w.provider, 'quotas').mockResolvedValue({ canStart: false, activeHosts: 3, maxActiveHosts: 3, classAvailable: true, startsRemaining: { minute: 12, hour: 60, day: 200 } });
        run(w, 'r-1', 'org-a', 'env-1');
        await reconcileOnce(w.rd);
        const states = [a, b, booting].map((h) => w.store.hosts.get(h.hostId)!.state);
        expect(states.filter((x) => x === 'terminating')).toHaveLength(1);
        expect(states[2]).toBe('provisioning');
    });

    it('makes none while the pool breaker is open (a warm host is a host like any other)', async () => {
        const w = world();
        run(w, 'r-1');
        for (let i = 0; i < 3; i++) await w.store.recordPoolOutcome(w.poolId, { ok: false, reason: 'registration_timeout' });
        await reconcileOnce(w.rd);
        expect(w.started).toEqual([]);
    });
});

describe('warm hosts: the host workflow', () => {
    function host(warm: Warm | null = { perEnvironment: 1, idleMinutes: 30 }) {
        const w = world(warm);
        const boundKey = newWarmKey('org-a', 'env-1');
        const hostId = warmHostId(boundKey);
        void w.store.insertHost({ hostId, poolId: w.poolId, provider: 'fake', boundKey, organizationId: 'org-a' });
        let bootedAt = 0;
        const steps = new RecordingSteps(w.clock, () => {
            const created = [...w.provider.hosts.values()].some((h) => h.tags.host === hostId);
            if (created && !bootedAt) bootedAt = w.clock.t;
            if (bootedAt && w.clock.t - bootedAt >= 20_000) w.store.connected.add(hostId);
        });
        const deps: PerRunHostDeps = {
            step: steps.step,
            sleep: steps.sleep,
            now: w.clock.now,
            store: w.store,
            hub: w.hub,
            providerFor: () => w.provider,
            templates: {
                resolve: async () => {
                    throw new Error('a warm host must not use the resolver that starts builds');
                },
            },
            warmTemplates: w.templates,
            installation: 'it',
            bootstrap: { hubUrl: 'https://hub.example:3410', hubCa: 'CA' },
            sealKey: devSealKey(),
        };
        return { ...w, boundKey, hostId, deps, input: { hostId, poolId: w.poolId, boundKey, organizationId: 'org-a', environmentId: 'env-1' } };
    }

    it('is made from the environment template, waits unbound, and serves the Run it is bound to until the Run stops asking', async () => {
        const h = host();
        const runKey = 'run:org-a/r-1';
        const at = h.clock.t;
        h.store.addDemand({ poolId: h.poolId, boundKey: runKey, organizationId: 'org-a', environmentId: 'env-1', runId: 'r-1' });
        const sleep = h.deps.sleep;
        h.deps.sleep = async (ms) => {
            await sleep(ms);
            // A Run binds it ten minutes in; it ends five minutes later.
            if (h.clock.t - at >= 10 * 60_000 && (await h.store.host(h.hostId))!.boundKey === h.boundKey) await h.store.rebindHost(h.hostId, h.boundKey, runKey);
            if (h.clock.t - at >= 15 * 60_000) h.store.demand.get(`${h.poolId}\n${runKey}`)!.expiresAt = h.clock.t;
        };
        expect(await runPerRunHost(h.input, h.deps)).toEqual({ outcome: 'served' });
        expect([...h.provider.hosts.values()][0].from).toBe('tpl-1');
        expect(h.provider.hosts.size).toBe(1);
        expect(h.hub.minted[0]).toMatchObject({ hostId: h.hostId });
        expect(h.hub.retired).toEqual([h.hostId]);
        expect(h.store.hosts.get(h.hostId)!.state).toBe('terminated');
        expect(h.store.events.filter((e) => e.reason === 'bound')).toHaveLength(1);
    });

    it('is taken back, and destroyed, when idleMinutes pass with no Run', async () => {
        const h = host({ perEnvironment: 1, idleMinutes: 30 });
        const at = h.clock.t;
        expect(await runPerRunHost(h.input, h.deps)).toEqual({ outcome: 'expired' });
        expect(h.clock.t - at).toBeGreaterThanOrEqual(30 * 60_000);
        expect(h.clock.t - at).toBeLessThan(32 * 60_000);
        expect([...h.provider.hosts.values()][0].state).toBe('gone');
        expect(h.hub.retired).toEqual([h.hostId]);
        expect(h.store.hosts.get(h.hostId)!.state).toBe('terminated');
        // An idle host that expires is not a failure: the breaker is untouched.
        expect(h.store.pools.get(h.poolId)!.status.consecutiveFailures ?? 0).toBe(0);
    });

    it("is taken back when its environment's template is no longer the one it was made from", async () => {
        const h = host();
        const sleep = h.deps.sleep;
        h.deps.sleep = async (ms) => {
            await sleep(ms);
            if (h.store.connected.has(h.hostId)) h.templates.names['org-a/env-1'] = 'tpl-1-rebuilt';
        };
        const at = h.clock.t;
        expect(await runPerRunHost(h.input, h.deps)).toEqual({ outcome: 'expired' });
        expect(h.clock.t - at).toBeLessThan(10 * 60_000);
    });

    it('ends, and is destroyed, when the reconcile pass gives it back for demand waiting for room', async () => {
        const h = host({ perEnvironment: 1, idleMinutes: 30 });
        const at = h.clock.t;
        const sleep = h.deps.sleep;
        h.deps.sleep = async (ms) => {
            await sleep(ms);
            if (h.store.connected.has(h.hostId) && h.clock.t - at >= 5 * 60_000) await h.store.expireWarmHost(h.hostId, h.boundKey);
        };
        expect(await runPerRunHost(h.input, h.deps)).toEqual({ outcome: 'expired' });
        expect(h.clock.t - at).toBeLessThan(10 * 60_000);
        expect([...h.provider.hosts.values()][0].state).toBe('gone');
        expect(h.store.hosts.get(h.hostId)!.state).toBe('terminated');
    });

    it('is taken back when the pool no longer asks for warm hosts', async () => {
        const h = host(null);
        expect(await runPerRunHost(h.input, h.deps)).toEqual({ outcome: 'expired' });
        expect(h.store.hosts.get(h.hostId)!.state).toBe('terminated');
    });

    it('is never made when the template is gone: nothing is created, nothing fails', async () => {
        const h = host();
        h.templates.names['org-a/env-1'] = null;
        expect(await runPerRunHost(h.input, h.deps)).toEqual({ outcome: 'expired' });
        expect(h.provider.calls.filter((c) => c.op === 'create')).toEqual([]);
        expect(h.hub.minted).toEqual([]);
        expect(h.store.pools.get(h.poolId)!.status.consecutiveFailures ?? 0).toBe(0);
    });

    it('a Run that takes the host at the moment of its idle expiry wins or loses cleanly, never both', async () => {
        const h = host({ perEnvironment: 1, idleMinutes: 5 });
        const runKey = 'run:org-a/r-1';
        h.store.addDemand({ poolId: h.poolId, boundKey: runKey, organizationId: 'org-a', environmentId: 'env-1', runId: 'r-1' });
        const expire = h.store.expireWarmHost.bind(h.store);
        // The Run's bind lands between the workflow's read and its expiry.
        h.store.expireWarmHost = async (id, key) => {
            await h.store.rebindHost(id, key, runKey);
            h.store.demand.get(`${h.poolId}\n${runKey}`)!.expiresAt = h.clock.t;
            return expire(id, key);
        };
        expect(await runPerRunHost(h.input, h.deps)).toEqual({ outcome: 'served' });
        expect(h.store.events.some((e) => e.reason === 'bound')).toBe(true);
        expect(h.store.events.filter((e) => e.reason === 'expired' && e.to === 'terminating')).toEqual([]);
    });
});

describe('warm keys', () => {
    it("name one organization and environment, and bind only to a Run's own key or its base or PR side key, of the same organization", () => {
        const k = newWarmKey('org-a', 'env-1');
        expect(parseWarmKey(k)).toEqual({ organizationId: 'org-a', environmentId: 'env-1' });
        expect(mayBindWarm(k, 'run:org-a/r-1')).toBe(true);
        expect(mayBindWarm(k, 'run:org-b/r-1')).toBe(false);
        expect(mayBindWarm(k, 'run:org-a/r-1/base')).toBe(true);
        expect(mayBindWarm(k, 'run:org-a/r-1/pr')).toBe(true);
        expect(mayBindWarm(k, 'run:org-b/r-1/pr')).toBe(false);
        // A cold confirmation must not start from the template's images and caches.
        expect(mayBindWarm(k, 'run:org-a/r-1/cold')).toBe(false);
        expect(mayBindWarm(k, 'suite:org-a/sr/0')).toBe(true);
        expect(mayBindWarm(k, 'suite:org-a/sr/15')).toBe(true);
        expect(mayBindWarm(k, 'suite:org-b/sr/0')).toBe(false);
        for (const shard of ['24', '61', '62', '63', '00', 'cold']) expect(mayBindWarm(k, `suite:org-a/sr/${shard}`)).toBe(false);
        expect(mayBindWarm(k, 'template:org-a/env-1')).toBe(false);
        expect(mayBindWarm('run:org-a/r-1', 'run:org-a/r-2')).toBe(false);
    });
});
