import { parseHostPool } from '@libs/runtime/fleet/pool';
import { ProviderError } from '@libs/runtime/fleet/provider-error';
import { FakeHostProvider } from '@libs/runtime/fleet/testing';
import { devSealKey } from '../testing/dev-seal-key';

import { runPerRunHost, type PerRunHostDeps, type TemplateResolver } from './per-run-host';
import { reconcileOnce, type ReconcileDeps } from './reconcile';
import { classHashOf, makeSpare, MemorySpareHostStore, refillSpares, sweepSpares, type SpareDeps } from './spare-hosts';
import { FakeClock, FakeHubFleet, InMemoryFleetStore, RecordingSteps } from './testing';

// Stopped spare hosts (docs/runtime/host-providers.md section 7.0.2): made from a ready template and stopped before they ever
// enrolled, resumed by a Run's or a suite shard's host with its own bootstrap, destroyed with that host, never kept after a Run.

type Spares = { perEnvironment: number; maxHosts?: number; idleHours?: number };

const spec = (spares?: Spares) =>
    parseHostPool({
        kind: 'HostPool',
        name: 'agent37-eu-perrun',
        scope: 'kodus',
        provider: 'fake',
        lifecycle: 'perRun',
        hostClass: { kind: 'HostClass', name: 'fake', provider: 'fake' },
        perRun: { registrationTimeoutSeconds: 600, maxRunMinutes: 120, ...(spares ? { spares } : {}) },
    });

class Templates implements TemplateResolver {
    readonly names: Record<string, string | null> = { 'org-a/env-1': 'tpl-1', 'org-a/env-2': null };
    async resolve(req: { organizationId: string; environmentId: string | null }) {
        return this.names[`${req.organizationId}/${req.environmentId}`] ?? null;
    }
}

function world(spares: Spares | null = { perEnvironment: 2 }) {
    const clock = new FakeClock();
    const store = new InMemoryFleetStore(clock);
    const poolId = store.addPool(spec(spares ?? undefined));
    const provider = new FakeHostProvider({ installation: 'it', startState: 'running' });
    const templates = new Templates();
    const spareStore = new MemorySpareHostStore(clock.now);
    const recent: Array<{ organizationId: string; environmentId: string }> = [{ organizationId: 'org-a', environmentId: 'env-1' }];
    const logs: string[] = [];
    const sd: SpareDeps = {
        store: spareStore,
        installation: 'it',
        recentEnvironments: async () => recent,
        templates,
        sleep: async () => undefined,
        log: (m) => logs.push(m),
        poll: { attempts: 5, intervalMs: 1 },
    };
    return { clock, store, poolId, provider, templates, spareStore, recent, sd, logs, pool: store.pools.get(poolId)!.pool };
}

/** Makes `n` stopped spares of org-a/env-1 from tpl-1, as the refill leaves them. */
async function stoppedSpares(w: ReturnType<typeof world>, n: number) {
    const tags: string[] = [];
    for (let i = 0; i < n; i++) {
        const hostTag = `host-spare-${i}`;
        await w.spareStore.insertCreating({ hostTag, organizationId: 'org-a', environmentId: 'env-1', poolId: w.poolId, template: 'tpl-1', classHash: classHashOf(w.pool) });
        expect(await makeSpare({ hostTag, poolId: w.poolId, pool: w.pool, provider: w.provider, template: 'tpl-1', organizationId: 'org-a', environmentId: 'env-1' }, w.sd)).toBe(true);
        tags.push(hostTag);
    }
    return tags;
}

describe('spare hosts: refill', () => {
    it('makes perEnvironment spares from the ready template, created with no bootstrap and stopped', async () => {
        const w = world({ perEnvironment: 2 });
        const inFlight = new Set<Promise<unknown>>();
        expect(await refillSpares(w.poolId, w.pool, w.provider, w.sd, inFlight)).toHaveLength(2);
        await Promise.all([...inFlight]);
        const rows = await w.spareStore.all();
        expect(rows.map((r) => [r.state, r.template])).toEqual([
            ['stopped', 'tpl-1'],
            ['stopped', 'tpl-1'],
        ]);
        for (const h of w.provider.hosts.values()) {
            expect(h.state).toBe('stopped');
            expect(h.from).toBe('tpl-1');
            // Never enrolled: no token ever reached the machine.
            expect(h.bootstrap).toBeUndefined();
        }
        // A second pass finds the environment full.
        expect(await refillSpares(w.poolId, w.pool, w.provider, w.sd)).toEqual([]);
    });

    it('makes none for an environment with no ready template, and stops at maxHosts', async () => {
        const w = world({ perEnvironment: 3, maxHosts: 2 });
        w.recent.push({ organizationId: 'org-a', environmentId: 'env-2' });
        const inFlight = new Set<Promise<unknown>>();
        expect(await refillSpares(w.poolId, w.pool, w.provider, w.sd, inFlight)).toHaveLength(2);
        await Promise.all([...inFlight]);
        expect((await w.spareStore.all()).every((r) => r.environmentId === 'env-1')).toBe(true);
    });

    it('a create whose answer timed out is found and stopped, not remade', async () => {
        const w = world();
        w.provider.failNextCreateAfterMaking(new ProviderError('transient', 'timeout'));
        await w.spareStore.insertCreating({ hostTag: 'host-spare-t', organizationId: 'org-a', environmentId: 'env-1', poolId: w.poolId, template: 'tpl-1', classHash: classHashOf(w.pool) });
        expect(await makeSpare({ hostTag: 'host-spare-t', poolId: w.poolId, pool: w.pool, provider: w.provider, template: 'tpl-1', organizationId: 'org-a', environmentId: 'env-1' }, w.sd)).toBe(true);
        expect(w.provider.hosts.size).toBe(1);
        expect((await w.spareStore.all())[0].state).toBe('stopped');
    });

    it('a stop whose answer timed out is waited for, not failed', async () => {
        const w = world();
        const stop = w.provider.stop.bind(w.provider);
        w.provider.stop = async (id: string) => {
            await stop(id);
            throw new ProviderError('transient', 'timeout');
        };
        await w.spareStore.insertCreating({ hostTag: 'host-spare-s', organizationId: 'org-a', environmentId: 'env-1', poolId: w.poolId, template: 'tpl-1', classHash: classHashOf(w.pool) });
        expect(await makeSpare({ hostTag: 'host-spare-s', poolId: w.poolId, pool: w.pool, provider: w.provider, template: 'tpl-1', organizationId: 'org-a', environmentId: 'env-1' }, w.sd)).toBe(true);
    });

    it('a spare that does not stop is destroyed and its row dropped', async () => {
        const w = world();
        w.provider.stop = async () => undefined; // never reaches stopped
        await w.spareStore.insertCreating({ hostTag: 'host-spare-x', organizationId: 'org-a', environmentId: 'env-1', poolId: w.poolId, template: 'tpl-1', classHash: classHashOf(w.pool) });
        expect(await makeSpare({ hostTag: 'host-spare-x', poolId: w.poolId, pool: w.pool, provider: w.provider, template: 'tpl-1', organizationId: 'org-a', environmentId: 'env-1' }, w.sd)).toBe(false);
        expect(await w.spareStore.all()).toEqual([]);
        expect([...w.provider.hosts.values()][0].state).toBe('gone');
    });

    it('the reconcile pass refills only on a pass that left no Run waiting for a host', async () => {
        const w = world({ perEnvironment: 1 });
        const rd: ReconcileDeps = {
            store: w.store,
            start: async (input) => {
                await w.store.insertHost({ hostId: input.hostId, poolId: input.poolId, provider: 'fake', boundKey: input.boundKey, organizationId: input.organizationId });
            },
            providerFor: () => w.provider,
            installation: 'it',
            now: w.clock.now,
            log: () => undefined,
            spares: w.sd,
        };
        w.store.addDemand({ poolId: w.poolId, boundKey: 'run:org-a/r-1', organizationId: 'org-a', environmentId: 'env-1', runId: 'r-1' });
        await reconcileOnce(rd);
        expect(await w.spareStore.all()).toEqual([]);
        await reconcileOnce(rd);
        expect(await w.spareStore.all()).toHaveLength(1);
    });
});

describe('spare hosts: a Run host resumes one', () => {
    function runHost(w: ReturnType<typeof world>, boundKey = 'run:org-a/r-1') {
        const hub = new FakeHubFleet();
        const hostId = 'host-run-1';
        void w.store.insertHost({ hostId, poolId: w.poolId, provider: 'fake', boundKey, organizationId: 'org-a' });
        w.store.addDemand({ poolId: w.poolId, boundKey, organizationId: 'org-a', environmentId: 'env-1', runId: 'r-1' });
        let up = 0;
        const steps = new RecordingSteps(w.clock, () => {
            const running = [...w.provider.hosts.values()].some((h) => h.state === 'running' && h.bootstrap?.token?.includes(hostId));
            if (running && !up) up = w.clock.t;
            if (up && w.clock.t - up >= 10_000) w.store.connected.add(hostId);
            // The Run ends a few minutes later.
            if (up && w.clock.t - up >= 5 * 60_000) w.store.demand.get(`${w.poolId}\n${boundKey}`)!.expiresAt = w.clock.t;
        });
        const deps: PerRunHostDeps = {
            step: steps.step,
            sleep: steps.sleep,
            now: w.clock.now,
            store: w.store,
            hub,
            providerFor: () => w.provider,
            templates: w.templates,
            installation: 'it',
            bootstrap: { hubUrl: 'https://hub.example:3410', hubCa: 'CA' },
            sealKey: devSealKey(),
            spares: w.spareStore,
        };
        return { hub, hostId, deps, input: { hostId, poolId: w.poolId, boundKey, organizationId: 'org-a', environmentId: 'env-1' } };
    }

    it('resumes a stopped spare with its own fresh token, creates nothing, and destroys it after the Run', async () => {
        const w = world();
        await stoppedSpares(w, 1);
        const spareId = [...w.provider.hosts.keys()][0];
        const h = runHost(w);
        const creates = () => w.provider.calls.filter((c) => c.op === 'create').length;
        const before = creates();
        expect(await runPerRunHost(h.input, h.deps)).toEqual({ outcome: 'served' });
        expect(creates()).toBe(before);
        const m = w.provider.hosts.get(spareId)!;
        expect(m.resumes).toBe(1);
        expect(m.bootstrap?.token).toBe(h.hub.minted[0].token);
        expect(h.hub.minted[0].hostId).toBe(h.hostId);
        expect(w.store.hosts.get(h.hostId)!.providerId).toBe(spareId);
        // Nothing is kept after a Run: the machine is gone and its spare row too.
        expect(m.state).toBe('gone');
        expect(await w.spareStore.all()).toEqual([]);
    });

    it('a suite shard host resumes one too', async () => {
        const w = world();
        await stoppedSpares(w, 1);
        const h = runHost(w, 'suite:org-a/s-1/0');
        await runPerRunHost(h.input, h.deps);
        expect([...w.provider.hosts.values()][0].resumes).toBe(1);
    });

    it('a resume that fails destroys the spare and the host is created as before', async () => {
        const w = world();
        await stoppedSpares(w, 1);
        const spareId = [...w.provider.hosts.keys()][0];
        w.provider.resume = async () => {
            throw new Error('capacity_unavailable');
        };
        const h = runHost(w);
        await runPerRunHost(h.input, h.deps);
        expect(w.provider.hosts.get(spareId)!.state).toBe('gone');
        expect(w.store.hosts.get(h.hostId)!.providerId).not.toBe(spareId);
        expect(w.provider.calls.filter((c) => c.op === 'create' && c.id === h.hostId)).toHaveLength(1);
        expect(await w.spareStore.all()).toEqual([]);
    });

    it('a spare of another template is not taken', async () => {
        const w = world();
        await stoppedSpares(w, 1);
        w.templates.names['org-a/env-1'] = 'tpl-1-rebuilt';
        const h = runHost(w);
        await runPerRunHost(h.input, h.deps);
        expect(w.provider.calls.filter((c) => c.op === 'resume')).toEqual([]);
        expect(await w.spareStore.all()).toHaveLength(1);
    });

    it('two hosts never take the same spare', async () => {
        const w = world();
        await stoppedSpares(w, 1);
        const a = await w.spareStore.take({ organizationId: 'org-a', environmentId: 'env-1', poolId: w.poolId, template: 'tpl-1', classHash: classHashOf(w.pool) });
        const b = await w.spareStore.take({ organizationId: 'org-a', environmentId: 'env-1', poolId: w.poolId, template: 'tpl-1', classHash: classHashOf(w.pool) });
        expect(a).not.toBeNull();
        expect(b).toBeNull();
    });
});

describe('spare hosts: sweep and orphans', () => {
    const pools = (w: ReturnType<typeof world>) => [{ poolId: w.poolId, pool: w.store.pools.get(w.poolId)!.pool }];

    it('ends a spare whose template was replaced, and one of an environment that asked nothing within idleHours', async () => {
        const w = world();
        await stoppedSpares(w, 2);
        w.templates.names['org-a/env-1'] = 'tpl-1-rebuilt';
        expect(await sweepSpares(pools(w), () => w.provider, w.sd)).toHaveLength(2);
        expect([...w.provider.hosts.values()].every((h) => h.state === 'gone')).toBe(true);

        const v = world();
        await stoppedSpares(v, 1);
        v.recent.length = 0;
        expect(await sweepSpares(pools(v), () => v.provider, v.sd)).toHaveLength(1);
    });

    it('a spare made before the pool class changed is neither taken nor kept', async () => {
        const w = world();
        await stoppedSpares(w, 1);
        const old = classHashOf(w.pool);
        (w.pool.hostClass as { name: string }).name = 'fake-2';
        expect(await w.spareStore.take({ organizationId: 'org-a', environmentId: 'env-1', poolId: w.poolId, template: 'tpl-1', classHash: classHashOf(w.pool) })).toBeNull();
        expect(classHashOf(w.pool)).not.toBe(old);
        expect(await sweepSpares(pools(w), () => w.provider, w.sd)).toHaveLength(1);
    });

    it('ends every spare of a pool that turned spares off', async () => {
        const w = world();
        await stoppedSpares(w, 1);
        w.store.pools.get(w.poolId)!.pool.perRun.spares = undefined;
        expect(await sweepSpares(pools(w), () => w.provider, w.sd)).toHaveLength(1);
    });

    it('the orphan pass leaves a stopped spare and a resumed one named by its host row', async () => {
        const w = world();
        const [, second] = await stoppedSpares(w, 2);
        // The second was taken by a Run host that recorded its provider id.
        const taken = (await w.spareStore.take({ organizationId: 'org-a', environmentId: 'env-1', poolId: w.poolId, template: 'tpl-1', classHash: classHashOf(w.pool) }))!;
        await w.spareStore.drop(taken.hostTag);
        await w.store.insertHost({ hostId: 'host-run-9', poolId: w.poolId, provider: 'fake', boundKey: 'run:org-a/r-9', organizationId: 'org-a' });
        await w.store.moveHost('host-run-9', 'provisioning', 'created', { providerId: taken.providerId! });
        expect(second).toBeDefined();
        const out = await reconcileOnce({ store: w.store, start: async () => undefined, providerFor: () => w.provider, installation: 'it', now: w.clock.now, log: () => undefined, spares: w.sd }, { orphans: true });
        expect(out.destroyed).toEqual([]);
    });
});
