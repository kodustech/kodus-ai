import { parseHostPool } from '@libs/runtime/fleet/pool';
import { FakeHostProvider } from '@libs/runtime/fleet/testing';

import { fleetHostId } from './fleet-store';
import type { PerRunHostInput } from './per-run-host';
import { reconcileOnce, type ReconcileDeps } from './reconcile';
import { FakeClock, InMemoryFleetStore } from './testing';

const perRun = parseHostPool({
    kind: 'HostPool',
    name: 'agent37-eu-perrun',
    scope: 'kodus',
    provider: 'fake',
    lifecycle: 'perRun',
    hostClass: { kind: 'HostClass', name: 'fake', provider: 'fake' },
    health: { maxConsecutiveFailures: 3 },
});

function world() {
    const clock = new FakeClock();
    const store = new InMemoryFleetStore(clock);
    const poolId = store.addPool(perRun);
    const provider = new FakeHostProvider({ installation: 'it', startState: 'running' });
    const started: PerRunHostInput[] = [];
    const deps: ReconcileDeps = {
        store,
        // As the workflow does first: the host row, so a later pass sees the host on its way.
        start: async (input) => {
            started.push(input);
            await store.insertHost({ hostId: input.hostId, poolId: input.poolId, provider: 'fake', boundKey: input.boundKey, organizationId: input.organizationId });
        },
        providerFor: (k) => (k === 'fake' ? provider : undefined),
        installation: 'it',
        now: clock.now,
        log: () => undefined,
    };
    return { clock, store, poolId, provider, started, deps };
}

describe('the fleet reconcile pass', () => {
    it('starts one host workflow per waiting Run, once, whichever replica sees the demand first', async () => {
        const w = world();
        w.store.addDemand({ poolId: w.poolId, boundKey: 'run:org-a/r-1', organizationId: 'org-a', environmentId: 'env-1', runId: 'r-1' });
        await reconcileOnce(w.deps);
        await reconcileOnce(w.deps);
        expect(w.started).toEqual([{ hostId: fleetHostId(w.poolId, 'run:org-a/r-1'), poolId: w.poolId, boundKey: 'run:org-a/r-1', organizationId: 'org-a', environmentId: 'env-1' }]);
        expect(w.store.pools.get(w.poolId)!.status.scalable).toBe(true);
    });

    it("a suite run's shards each start a host of their own at once, and a shard whose demand failed does not hold the others back", async () => {
        const w = world();
        for (const shard of [0, 1, 2]) w.store.addDemand({ poolId: w.poolId, boundKey: `suite:org-a/sr-1/${shard}`, organizationId: 'org-a', environmentId: 'env-1', runId: 'sr-1' });
        await w.store.failDemand(w.poolId, 'suite:org-a/sr-1/1', 'registration_timeout');
        await reconcileOnce(w.deps);
        await reconcileOnce(w.deps);
        expect(w.started.map((s) => s.boundKey)).toEqual(['suite:org-a/sr-1/0', 'suite:org-a/sr-1/2']);
        expect(new Set(w.started.map((s) => s.hostId)).size).toBe(2);
        expect(w.started.every((s) => s.environmentId === 'env-1')).toBe(true);
    });

    it('a pool whose last hosts failed in a row stops taking Runs until its cooldown ends, then tries one again', async () => {
        const w = world();
        for (let i = 0; i < 3; i++) await w.store.recordPoolOutcome(w.poolId, { ok: false, reason: 'registration_timeout' });
        w.store.addDemand({ poolId: w.poolId, boundKey: 'run:org-a/r-2', organizationId: 'org-a', environmentId: null, runId: 'r-2' });
        const seen: Array<Array<{ scalable: boolean; reason?: string }>> = [];
        await reconcileOnce({ ...w.deps, metrics: { poolStatuses: (s) => void seen.push([...s]) } });
        expect(w.store.pools.get(w.poolId)!.status).toMatchObject({ scalable: false, reason: 'breaker_open' });
        // What the pool-status gauge reports: an alert says which pools take no host and why.
        expect(seen).toEqual([[expect.objectContaining({ scalable: false, reason: 'breaker_open' })]]);
        expect(w.started).toEqual([]);
        w.clock.t += 5 * 60_000 + 1;
        w.store.addDemand({ poolId: w.poolId, boundKey: 'run:org-a/r-2', organizationId: 'org-a', environmentId: null, runId: 'r-2' });
        await reconcileOnce(w.deps);
        expect(w.store.pools.get(w.poolId)!.status.scalable).toBe(true);
        // The closed breaker leaves no stale reason behind: a pool that takes hosts again says no reason why it would not.
        expect(w.store.pools.get(w.poolId)!.status.reason).toBeUndefined();
        expect(w.started).toHaveLength(1);
    });

    it("destroys a provider host of this installation that no live host row names, keeps the ones that do, and never touches another installation's", async () => {
        const w = world();
        const tags = (host: string) => ({ installation: 'it', pool: w.poolId, host });
        const orphan = await w.provider.create({ hostId: 'host-lost', clientToken: 'host-lost', cls: perRun.hostClass, bootstrap: { hubUrl: 'h', hubCa: 'c', token: 't' }, tags: tags('host-lost') });
        const live = await w.provider.create({ hostId: 'host-live', clientToken: 'host-live', cls: perRun.hostClass, bootstrap: { hubUrl: 'h', hubCa: 'c', token: 't' }, tags: tags('host-live') });
        await w.store.insertHost({ hostId: 'host-live', poolId: w.poolId, provider: 'fake', boundKey: 'run:org-a/r-3', organizationId: 'org-a' });
        const foreign = w.provider.addForeign();
        const r = await reconcileOnce(w.deps, { orphans: true });
        expect(r.destroyed).toEqual([orphan.providerId]);
        expect(await w.provider.get(orphan.providerId)).toBeNull();
        expect(await w.provider.get(live.providerId)).not.toBeNull();
        expect(await w.provider.get(foreign)).not.toBeNull();
    });

    it("never destroys a template's setup host while its template builds, and destroys it as an orphan once nothing builds on it", async () => {
        const w = world();
        const building = new Set(['tpl-building']);
        w.deps.templateSetupHosts = async () => [...building];
        const tags = { installation: 'it', pool: w.poolId, host: 'tpl-building' };
        const setupHost = await w.provider.create({ hostId: 'tpl-building', clientToken: 'tpl-building', cls: perRun.hostClass, bootstrap: { hubUrl: 'h', hubCa: 'c', token: 't' }, tags });
        expect((await reconcileOnce(w.deps, { orphans: true })).destroyed).toEqual([]);
        expect(await w.provider.get(setupHost.providerId)).not.toBeNull();
        building.clear();
        expect((await reconcileOnce(w.deps, { orphans: true })).destroyed).toEqual([setupHost.providerId]);
    });

    it('never destroys a host whose row and machine a workflow on another replica makes while the orphan pass runs', async () => {
        const w = world();
        const tags = { installation: 'it', pool: w.poolId, host: 'host-new' };
        // A per-host workflow writes its row, then creates the machine, right after the pass's first read.
        let made = false;
        const make = async () => {
            if (made) return;
            made = true;
            await w.store.insertHost({ hostId: 'host-new', poolId: w.poolId, provider: 'fake', boundKey: 'run:org-a/r-5', organizationId: 'org-a' });
            await w.provider.create({ hostId: 'host-new', clientToken: 'host-new', cls: perRun.hostClass, bootstrap: { hubUrl: 'h', hubCa: 'c', token: 't' }, tags });
        };
        const liveHosts = w.store.liveHosts.bind(w.store);
        w.store.liveHosts = async (poolId?: string) => {
            const rows = await liveHosts(poolId);
            await make();
            return rows;
        };
        const list = w.provider.list.bind(w.provider);
        w.provider.list = async (t) => {
            await make();
            return list(t);
        };
        const r = await reconcileOnce(w.deps, { orphans: true });
        expect(made).toBe(true);
        expect(r.destroyed).toEqual([]);
        expect([...w.provider.hosts.values()].filter((h) => h.tags.host === 'host-new' && h.state !== 'gone')).toHaveLength(1);
    });

    it('a pool whose spec this fleet cannot read (its provider removed) is written unscalable, so placement stops sending it Runs', async () => {
        const w = world();
        w.store.invalidPools.set('retired-provider-dev', { scalable: true, hostClass: { memoryMb: 16384, cpus: 8 } });
        await reconcileOnce(w.deps);
        expect(w.store.invalidPools.get('retired-provider-dev')).toMatchObject({ scalable: false, reason: 'invalid_spec' });
        expect(w.started).toEqual([]);
    });

    it('logs an unreadable pool spec once, not on every pass, and again if it breaks after reading fine', async () => {
        const w = world();
        const logs: string[] = [];
        const deps = { ...w.deps, log: (m: string, f: Record<string, unknown>) => void logs.push(`${m}:${f.poolId}`) };
        w.store.invalidPools.set('retired-provider-dev', { scalable: false, reason: 'invalid_spec' });
        await reconcileOnce(deps);
        await reconcileOnce(deps);
        expect(logs.filter((l) => l === 'fleet.pool.invalid_spec:retired-provider-dev')).toHaveLength(1);
        w.store.invalidPools.delete('retired-provider-dev');
        await reconcileOnce(deps);
        w.store.invalidPools.set('retired-provider-dev', { scalable: false, reason: 'invalid_spec' });
        await reconcileOnce(deps);
        expect(logs.filter((l) => l === 'fleet.pool.invalid_spec:retired-provider-dev')).toHaveLength(2);
    });

    it("an agent37 pool takes no Run until its cell base is a ready saved image, so placement moves Runs on instead of failing them", async () => {
        const w = world();
        const perRunPool = (base?: string) => parseHostPool({ ...perRun, name: base ? 'agent37-based' : 'agent37-baseless', provider: 'agent37', hostClass: { kind: 'HostClass', name: 'agent37-large-cell', provider: 'agent37', agent37: { size: '4x16', ...(base ? { base } : {}) } } });
        const based = w.store.addPool(perRunPool('kodus-cell-r42-gvisor'));
        const baseless = w.store.addPool(perRunPool());
        const deps = { ...w.deps, providerFor: (k: string) => (k === 'fake' || k === 'agent37' ? w.provider : undefined) };
        for (const poolId of [based, baseless]) w.store.addDemand({ poolId, boundKey: `run:org-a/${poolId}`, organizationId: 'org-a', environmentId: 'env-1', runId: poolId });
        await reconcileOnce(deps);
        expect(w.store.pools.get(based)!.status).toMatchObject({ scalable: false, reason: 'base_missing' });
        expect(w.store.pools.get(baseless)!.status).toMatchObject({ scalable: false, reason: 'base_missing' });
        expect(w.started).toEqual([]);
        w.provider.savedImages.set('kodus-cell-r42-gvisor', { name: 'kodus-cell-r42-gvisor', state: 'ready' });
        await reconcileOnce(deps);
        expect(w.store.pools.get(based)!.status.scalable).toBe(true);
        expect(w.started.map((s) => s.poolId)).toEqual([based]);
    });

    // A full account is named once per change, with what fills it, so an operator sees it without a query on the provider.
    it('logs fleet.pool.account_full once per change with the account figures and the awake instances, and again after it cleared', async () => {
        const w = world();
        const logs: Array<[string, Record<string, unknown>]> = [];
        const deps = { ...w.deps, log: (m: string, f: Record<string, unknown>) => void logs.push([m, f]) };
        const account = { usedGb: 40, limitGb: 40, needGb: 32, pastDue: false, awakeCount: 1, awake: [{ providerId: 'p1', name: 'other-app', status: 'running', memoryGb: 40 }] };
        let full = true;
        w.provider.quotas = async () => ({ canStart: !full, activeHosts: full ? 1 : 0, maxActiveHosts: 1, startsRemaining: { minute: null, hour: null, day: null }, classAvailable: true, ...(full ? { account } : {}) });
        w.store.addDemand({ poolId: w.poolId, boundKey: 'run:org-a/r-1', organizationId: 'org-a', environmentId: 'env-1', runId: 'r-1' });
        const lines = () => logs.filter(([m]) => m === 'fleet.pool.account_full');
        await reconcileOnce(deps);
        await reconcileOnce(deps);
        await reconcileOnce(deps);
        expect(lines()).toEqual([['fleet.pool.account_full', { poolId: w.poolId, ...account }]]);
        // The account changed (another awake instance): logged again.
        const changed = { ...account, awakeCount: 2, awake: [...account.awake, { providerId: 'p2', name: 'x', status: 'starting', memoryGb: 1 }] };
        w.provider.quotas = async () => ({ canStart: false, activeHosts: 2, maxActiveHosts: 1, startsRemaining: { minute: null, hour: null, day: null }, classAvailable: true, account: changed });
        await reconcileOnce(deps);
        expect(lines()).toHaveLength(2);
        // Room again, then full again: the second fill is a new line.
        full = false;
        w.provider.quotas = async () => ({ canStart: true, activeHosts: 0, maxActiveHosts: 1, startsRemaining: { minute: null, hour: null, day: null }, classAvailable: true });
        await reconcileOnce(deps);
        full = true;
        w.provider.quotas = async () => ({ canStart: false, activeHosts: 1, maxActiveHosts: 1, startsRemaining: { minute: null, hour: null, day: null }, classAvailable: true, account });
        await reconcileOnce(deps);
        expect(lines()).toHaveLength(3);
    });

    // The account holds so many hosts awake at once (agent37: memory under its limit). The pass starts only what fits, a Run's
    // host before a suite shard's, and a full account is a queue: the pool stays scalable and the rest waits, open.
    it("starts only the hosts the account has room for, a Run's before a suite's shards, and a full account leaves the rest waiting", async () => {
        const w = world();
        const logs: Array<[string, Record<string, unknown>]> = [];
        const deps = { ...w.deps, log: (m: string, f: Record<string, unknown>) => void logs.push([m, f]) };
        let account = { canStart: true, activeHosts: 0, maxActiveHosts: 1 as number | null };
        w.provider.quotas = async () => ({ ...account, startsRemaining: { minute: null, hour: null, day: null }, classAvailable: true });
        for (const shard of [0, 1, 2]) w.store.addDemand({ poolId: w.poolId, boundKey: `suite:org-a/sr-1/${shard}`, organizationId: 'org-a', environmentId: 'env-1', runId: 'sr-1' });
        w.store.addDemand({ poolId: w.poolId, boundKey: 'run:org-a/r-1', organizationId: 'org-a', environmentId: 'env-1', runId: 'r-1' });

        await reconcileOnce(deps);
        expect(w.started.map((s) => s.boundKey)).toEqual(['run:org-a/r-1']);
        // The ceiling a suite plans its shards under.
        expect(w.store.pools.get(w.poolId)!.status).toMatchObject({ scalable: true, maxHosts: 1 });
        expect(logs).toContainEqual(['fleet.pool.waiting_for_room', { poolId: w.poolId, waiting: 3, started: 1 }]);

        // The Run's host is awake: the account is full, nothing more starts, and placement still sends the pool Runs.
        account = { canStart: false, activeHosts: 1, maxActiveHosts: 1 };
        await reconcileOnce(deps);
        expect(w.started).toHaveLength(1);
        expect(w.store.pools.get(w.poolId)!.status).toMatchObject({ scalable: true });

        // The Run ended (it asks no more) and its host with it: the oldest shard takes the room.
        w.store.demand.get(`${w.poolId}\nrun:org-a/r-1`)!.expiresAt = w.clock.now();
        await w.store.moveHost(fleetHostId(w.poolId, 'run:org-a/r-1'), 'terminated', 'destroyed');
        account = { canStart: true, activeHosts: 0, maxActiveHosts: 1 };
        await reconcileOnce(deps);
        expect(w.started.map((s) => s.boundKey)).toEqual(['run:org-a/r-1', 'suite:org-a/sr-1/0']);
    });

    it('a preview takes the room only when no Run, setup or suite of any org waits for it', async () => {
        const w = world();
        let room = 3;
        w.provider.quotas = async () => ({ canStart: true, activeHosts: 0, maxActiveHosts: room, startsRemaining: { minute: null, hour: null, day: null }, classAvailable: true });
        const preview = 'run:org-b/prv_aaaaaaaaaaaaaaaaaaaaaaaaaa.1';
        w.store.addDemand({ poolId: w.poolId, boundKey: preview, organizationId: 'org-b', environmentId: 'env-2', runId: null });
        w.store.addDemand({ poolId: w.poolId, boundKey: 'suite:org-a/sr-1/0', organizationId: 'org-a', environmentId: 'env-1', runId: 'sr-1' });
        w.store.addDemand({ poolId: w.poolId, boundKey: 'setup:org-a/h1', organizationId: 'org-a', environmentId: 'env-1', runId: null });
        w.store.addDemand({ poolId: w.poolId, boundKey: 'run:org-a/r-1', organizationId: 'org-a', environmentId: 'env-1', runId: 'r-1' });
        await reconcileOnce(w.deps);
        expect(w.started.map((s) => s.boundKey)).toEqual(['run:org-a/r-1', 'setup:org-a/h1', 'suite:org-a/sr-1/0']);
        room = 4;
        await reconcileOnce(w.deps);
        expect(w.started.map((s) => s.boundKey).slice(3)).toEqual([preview]);
    });

    // The size is one VM per side: two Runs that each took one VM while their other sides waited for room only they could free
    // held the account until the room window failed both. A Run's two sides start together, or wait together.
    it("starts a Run's two sides together only when the room holds both, and never one side of each of two Runs", async () => {
        const w = world();
        let account = { canStart: true, activeHosts: 0, maxActiveHosts: 3 as number | null };
        w.provider.quotas = async () => ({ ...account, startsRemaining: { minute: null, hour: null, day: null }, classAvailable: true });
        for (const run of ['r-1', 'r-2']) for (const side of ['base', 'pr']) w.store.addDemand({ poolId: w.poolId, boundKey: `run:org-a/${run}/${side}`, organizationId: 'org-a', environmentId: 'env-1', runId: run });
        await reconcileOnce(w.deps);
        // Room for 3: r-1's pair, and none of r-2 (one VM of its two would hold a slot r-2 cannot use).
        expect(w.started.map((s) => s.boundKey)).toEqual(['run:org-a/r-1/base', 'run:org-a/r-1/pr']);
        account = { canStart: true, activeHosts: 2, maxActiveHosts: 4 };
        await reconcileOnce(w.deps);
        expect(w.started.map((s) => s.boundKey).slice(2)).toEqual(['run:org-a/r-2/base', 'run:org-a/r-2/pr']);
    });

    it("another org's demand ordered between a Run's two sides never takes the slot the first side was started on", async () => {
        const w = world();
        w.provider.quotas = async () => ({ canStart: true, activeHosts: 0, maxActiveHosts: 2, startsRemaining: { minute: null, hour: null, day: null }, classAvailable: true });
        for (const side of ['base', 'pr']) w.store.addDemand({ poolId: w.poolId, boundKey: `run:org-a/r-1/${side}`, organizationId: 'org-a', environmentId: 'env-1', runId: 'r-1' });
        w.store.addDemand({ poolId: w.poolId, boundKey: 'run:org-b/r-9', organizationId: 'org-b', environmentId: 'env-1', runId: 'r-9' });
        // A share of one host per org puts org-b's Run between r-1's base and pr.
        await reconcileOnce({ ...w.deps, orgMinHosts: 1 });
        expect(w.started.map((s) => s.boundKey)).toEqual(['run:org-a/r-1/base', 'run:org-a/r-1/pr']);
    });

    it('a side whose other side already has its host starts with one slot', async () => {
        const w = world();
        w.provider.quotas = async () => ({ canStart: true, activeHosts: 1, maxActiveHosts: 2, startsRemaining: { minute: null, hour: null, day: null }, classAvailable: true });
        w.store.addDemand({ poolId: w.poolId, boundKey: 'run:org-a/r-1/base', organizationId: 'org-a', environmentId: 'env-1', runId: 'r-1' });
        w.store.addDemand({ poolId: w.poolId, boundKey: 'run:org-a/r-1/pr', organizationId: 'org-a', environmentId: 'env-1', runId: 'r-1' });
        await w.store.claimDemand(w.poolId, 'run:org-a/r-1/base', 'h-base');
        await w.store.insertHost({ hostId: 'h-base', poolId: w.poolId, provider: 'fake', boundKey: 'run:org-a/r-1/base', organizationId: 'org-a' });
        await reconcileOnce(w.deps);
        expect(w.started.map((s) => s.boundKey)).toEqual(['run:org-a/r-1/pr']);
    });

    // An account that can never hold a Run's two VMs of the pool's shape (dev: 40 GB awake, a 32 GB shape) fails the Run's demand
    // at once with the reason, rather than one side holding a VM for the room window.
    it('fails, with account_too_small, the demand the account can never hold awake at once', async () => {
        const w = world();
        const logs: string[] = [];
        const deps = { ...w.deps, log: (m: string) => void logs.push(m) };
        w.provider.quotas = async () => ({ canStart: true, activeHosts: 0, maxActiveHosts: 1, startsRemaining: { minute: null, hour: null, day: null }, classAvailable: true });
        for (const side of ['base', 'pr']) w.store.addDemand({ poolId: w.poolId, boundKey: `run:org-a/r-1/${side}`, organizationId: 'org-a', environmentId: 'env-1', runId: 'r-1' });
        w.store.addDemand({ poolId: w.poolId, boundKey: 'setup:org-a/abc', organizationId: 'org-a', environmentId: 'env-1', runId: null });
        await reconcileOnce(deps);
        // A setup needs one VM: it starts. The Run's two sides fail.
        expect(w.started.map((s) => s.boundKey)).toEqual(['setup:org-a/abc']);
        for (const side of ['base', 'pr']) expect(w.store.demand.get(`${w.poolId}\nrun:org-a/r-1/${side}`)).toMatchObject({ failure: 'account_too_small' });
        expect(logs).toContain('fleet.demand.account_too_small');
        // A shape the account cannot hold even once fails a single host too.
        w.provider.quotas = async () => ({ canStart: false, activeHosts: 0, maxActiveHosts: 0, startsRemaining: { minute: null, hour: null, day: null }, classAvailable: true });
        w.store.addDemand({ poolId: w.poolId, boundKey: 'suite:org-a/sr/0', organizationId: 'org-a', environmentId: 'env-1', runId: 'sr' });
        await reconcileOnce(deps);
        expect(w.store.demand.get(`${w.poolId}\nsuite:org-a/sr/0`)).toMatchObject({ failure: 'account_too_small' });
    });

    // Dev 2026-12-06: a Run's host workflow waited for the environment template (a host row, no machine, so the account looked empty);
    // a baseline's shard took the one slot, and the Run waited in `capacity` for the baseline's hour.
    it("a Run whose host waits for its template keeps the room: a suite's shard does not take the last slot, and takes it once no Run waits", async () => {
        const w = world();
        w.provider.quotas = async () => ({ canStart: true, activeHosts: 0, maxActiveHosts: 1, startsRemaining: { minute: null, hour: null, day: null }, classAvailable: true });
        const run = { poolId: w.poolId, boundKey: 'run:org-a/r-1', organizationId: 'org-a', environmentId: 'env-1', runId: 'r-1' };
        w.store.addDemand(run);
        const hostId = fleetHostId(w.poolId, run.boundKey);
        await w.store.claimDemand(w.poolId, run.boundKey, hostId);
        await w.store.insertHost({ hostId, poolId: w.poolId, provider: 'fake', boundKey: run.boundKey, organizationId: 'org-a' });
        w.store.addDemand({ poolId: w.poolId, boundKey: 'suite:org-a/base-1/0', organizationId: 'org-a', environmentId: 'env-1', runId: 'base-1' });

        await reconcileOnce(w.deps);
        expect(w.started).toEqual([]);

        // The Run gave up: the room is the suite's.
        await w.store.failDemand(w.poolId, run.boundKey, 'template_failed');
        await reconcileOnce(w.deps);
        expect(w.started.map((s) => s.boundKey)).toEqual(['suite:org-a/base-1/0']);
    });

    // Dev 2026-12-07: a Run's host was destroyed while the Run still ran on it; the Run asked again, but its demand still named the
    // dead host, so every pass skipped it and a suite's shard took the one slot. The Run waited until it timed out.
    it("a Run that still asks after its host ended gets a new host, ahead of a suite's shard; a pass later starts no second one", async () => {
        const w = world();
        w.provider.quotas = async () => ({ canStart: true, activeHosts: 0, maxActiveHosts: 1, startsRemaining: { minute: null, hour: null, day: null }, classAvailable: true });
        const run = { poolId: w.poolId, boundKey: 'run:org-a/r-1', organizationId: 'org-a', environmentId: 'env-1', runId: 'r-1' };
        w.store.addDemand(run);
        const first = fleetHostId(w.poolId, run.boundKey);
        await w.store.claimDemand(w.poolId, run.boundKey, first);
        await w.store.insertHost({ hostId: first, poolId: w.poolId, provider: 'fake', boundKey: run.boundKey, organizationId: 'org-a' });
        await w.store.moveHost(first, 'terminated', 'destroyed');
        w.store.addDemand({ poolId: w.poolId, boundKey: 'suite:org-a/s-1/0', organizationId: 'org-a', environmentId: 'env-1', runId: 's-1' });

        await reconcileOnce(w.deps);
        expect(w.started.map((s) => s.boundKey)).toEqual([run.boundKey]);
        const second = w.started[0]!.hostId;
        expect(second).not.toBe(first);
        expect(w.store.demand.get(`${w.poolId}\n${run.boundKey}`)!.hostId).toBe(second);

        await reconcileOnce(w.deps);
        expect(w.started).toHaveLength(1);
    });

    it("a suite shard's demand that names an ended host is left to its suite: no new host is made for it", async () => {
        const w = world();
        const shard = { poolId: w.poolId, boundKey: 'suite:org-a/s-1/0', organizationId: 'org-a', environmentId: 'env-1', runId: 's-1' };
        w.store.addDemand(shard);
        const host = fleetHostId(w.poolId, shard.boundKey);
        await w.store.claimDemand(w.poolId, shard.boundKey, host);
        await w.store.insertHost({ hostId: host, poolId: w.poolId, provider: 'fake', boundKey: shard.boundKey, organizationId: 'org-a' });
        await w.store.moveHost(host, 'terminated', 'expired');
        await reconcileOnce(w.deps);
        expect(w.started).toEqual([]);
    });

    it('with room for several, starts that many in one pass and no more', async () => {
        const w = world();
        w.provider.quotas = async () => ({ canStart: true, activeHosts: 1, maxActiveHosts: 3, startsRemaining: { minute: null, hour: null, day: null }, classAvailable: true });
        for (const r of [1, 2, 3, 4]) w.store.addDemand({ poolId: w.poolId, boundKey: `run:org-a/r-${r}`, organizationId: 'org-a', environmentId: 'env-1', runId: `r-${r}` });
        await reconcileOnce(w.deps);
        expect(w.started.map((s) => s.boundKey)).toEqual(['run:org-a/r-1', 'run:org-a/r-2']);
    });

    // Fair share (docs/runtime/knobs.md, RUNTIME_FLEET_ORG_MIN_HOSTS): one org's suites took ~32 hosts for an hour and other orgs' Runs
    // timed out on capacity. A pass splits the room among the orgs that ask, oldest first within each org, and gives what is left to anyone.
    describe('fair share of hosts across organizations', () => {
        const roomFor = (w: ReturnType<typeof world>, room: number, active = 0) =>
            (w.provider.quotas = async () => ({ canStart: room > 0, activeHosts: active, maxActiveHosts: active + room, startsRemaining: { minute: null, hour: null, day: null }, classAvailable: true }));
        const shard = (w: ReturnType<typeof world>, org: string, run: string, n: number) =>
            w.store.addDemand({ poolId: w.poolId, boundKey: `suite:${org}/${run}/${n}`, organizationId: org, environmentId: 'env-1', runId: run });

        it("splits the room between two orgs' suites, though one org asked first for more than all of it", async () => {
            const w = world();
            roomFor(w, 4);
            for (const n of [0, 1, 2, 3]) shard(w, 'org-a', 'sa', n);
            for (const n of [0, 1]) shard(w, 'org-b', 'sb', n);
            await reconcileOnce(w.deps);
            expect(w.started.map((s) => s.boundKey)).toEqual(['suite:org-a/sa/0', 'suite:org-a/sa/1', 'suite:org-b/sb/0', 'suite:org-b/sb/1']);
        });

        it('one org alone takes the whole pool', async () => {
            const w = world();
            roomFor(w, 3);
            for (const n of [0, 1, 2, 3]) shard(w, 'org-a', 'sa', n);
            await reconcileOnce(w.deps);
            expect(w.started.map((s) => s.boundKey)).toEqual(['suite:org-a/sa/0', 'suite:org-a/sa/1', 'suite:org-a/sa/2']);
        });

        it('room an org under its share does not need goes to the others: nothing is left idle while someone waits', async () => {
            const w = world();
            roomFor(w, 4);
            for (const n of [0, 1, 2, 3]) shard(w, 'org-a', 'sa', n);
            shard(w, 'org-b', 'sb', 0);
            await reconcileOnce(w.deps);
            expect(w.started.map((s) => s.boundKey)).toEqual(['suite:org-a/sa/0', 'suite:org-a/sa/1', 'suite:org-b/sb/0', 'suite:org-a/sa/2']);
        });

        it('counts the hosts an org already holds: the one free slot goes to the org that holds none, not to the older demand', async () => {
            const w = world();
            for (const n of [0, 1, 2]) {
                shard(w, 'org-a', 'sa', n);
                const hostId = fleetHostId(w.poolId, `suite:org-a/sa/${n}`);
                await w.store.claimDemand(w.poolId, `suite:org-a/sa/${n}`, hostId);
                await w.store.insertHost({ hostId, poolId: w.poolId, provider: 'fake', boundKey: `suite:org-a/sa/${n}`, organizationId: 'org-a' });
                await w.store.moveHost(hostId, 'ready', 'registered', { providerId: `p-${n}` });
            }
            shard(w, 'org-a', 'sa', 3);
            shard(w, 'org-b', 'sb', 0);
            roomFor(w, 1, 3);
            await reconcileOnce(w.deps);
            expect(w.started.map((s) => s.boundKey)).toEqual(['suite:org-b/sb/0']);
        });

        it("a Run side goes before a setup, and a setup before a suite's shard, whatever their age", async () => {
            const w = world();
            roomFor(w, 2);
            shard(w, 'org-a', 'sa', 0);
            w.store.addDemand({ poolId: w.poolId, boundKey: 'setup:org-a/abc', organizationId: 'org-a', environmentId: 'env-1', runId: null });
            w.store.addDemand({ poolId: w.poolId, boundKey: 'run:org-a/r-1/base', organizationId: 'org-a', environmentId: 'env-1', runId: 'r-1' });
            await reconcileOnce(w.deps);
            expect(w.started.map((s) => s.boundKey)).toEqual(['run:org-a/r-1/base', 'setup:org-a/abc']);
        });

        it("another org's Run is never held behind a suite's shard, and Runs of two orgs share the room too", async () => {
            const w = world();
            roomFor(w, 2);
            shard(w, 'org-a', 'sa', 0);
            for (const r of [1, 2, 3]) w.store.addDemand({ poolId: w.poolId, boundKey: `run:org-a/r-${r}`, organizationId: 'org-a', environmentId: 'env-1', runId: `r-${r}` });
            w.store.addDemand({ poolId: w.poolId, boundKey: 'run:org-b/r-9', organizationId: 'org-b', environmentId: 'env-1', runId: 'r-9' });
            await reconcileOnce(w.deps);
            expect(w.started.map((s) => s.boundKey)).toEqual(['run:org-a/r-1', 'run:org-b/r-9']);
        });

        it('the minimum an org may take before its share holds it back is a knob', async () => {
            const w = world();
            roomFor(w, 4);
            for (const n of [0, 1, 2, 3]) shard(w, 'org-a', 'sa', n);
            for (const n of [0, 1]) shard(w, 'org-b', 'sb', n);
            await reconcileOnce({ ...w.deps, orgMinHosts: 3 });
            expect(w.started.map((s) => s.boundKey)).toEqual(['suite:org-a/sa/0', 'suite:org-a/sa/1', 'suite:org-a/sa/2', 'suite:org-b/sb/0']);
        });
    });

    it('leaves a pooled pool alone: its loop is not built', async () => {
        const w = world();
        const pooledId = w.store.addPool(parseHostPool({ ...perRun, name: 'aws-later', lifecycle: 'pooled', capacity: { min: 0, max: 2, warm: 1 } }));
        w.store.addDemand({ poolId: pooledId, boundKey: 'run:org-a/r-4', organizationId: 'org-a', environmentId: null, runId: 'r-4' });
        await reconcileOnce(w.deps);
        expect(w.started).toEqual([]);
        expect(w.store.pools.get(pooledId)!.status).toMatchObject({ scalable: false, reason: 'lifecycle_not_built' });
    });
});
