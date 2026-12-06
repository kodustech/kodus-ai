import { FakeHostProvider } from '@libs/runtime/fleet/fake-provider';
import { parseHostPool } from '@libs/runtime/fleet/pool';
import { ProviderError } from '@libs/runtime/fleet/provider-error';

import { InMemoryKeptBuildHosts, InMemoryTemplateStore } from '../testing';
import { SetupHost, KeptResumeError, type BakeProbe } from './setup-host';
import { buildEnvironmentTemplate } from './build-template';
import { KeptBuildHostSweep } from './kept-build-hosts-sweep';

// Kept build hosts (docs/runtime/host-providers.md §8.2.3): the template setup host stopped after a good build and resumed for the
// environment's next one. The real SetupHost over the fake provider, the kept rows in memory.

const FP = 'b'.repeat(64);
const FP2 = 'c'.repeat(64);
const BASE = 'kodus-cell-r42-kit7';
const poolSpec = (keep?: Record<string, unknown>) =>
    parseHostPool({
        kind: 'HostPool',
        name: 'agent37-eu-perrun',
        scope: 'kodus',
        provider: 'agent37',
        lifecycle: 'perRun',
        hostClass: { kind: 'HostClass', name: 'agent37-large-cell', provider: 'agent37', agent37: { size: '4x16', base: BASE } },
        perRun: { registrationTimeoutSeconds: 600, maxRunMinutes: 120, ...(keep ? { keepBuildHost: keep } : {}) },
    });
const DAY = 86_400_000;

function world(opts: { keep?: Record<string, unknown>; connected?: () => boolean; stopLagGets?: number } = {}) {
    const pool = poolSpec(opts.keep ?? { maxHosts: 2, idleDays: 7 });
    const provider = new FakeHostProvider({ installation: 'it', startState: 'running', stopLagGets: opts.stopLagGets ?? 0 });
    const minted: Array<{ hostId: string; token: string }> = [];
    const retired: string[] = [];
    let n = 0;
    const hub = {
        mint: async (r: { hostId: string; poolId: string; boundKey: string | null; ttlSeconds: number }) => (minted.push({ hostId: r.hostId, token: `kcf_${++n}` }), { ok: true as const, token: `kcf_${n}` }),
        retire: async (id: string) => void retired.push(id),
        connection: async () => ({ cellId: 'cell-tpl', connected: opts.connected ? opts.connected() : true }),
    };
    let probe: BakeProbe['read'] = async () => ({ state: 'done', fingerprint: FP, ref: 'default_branch', cellId: 'cell-tpl' });
    const host = new SetupHost({
        provider,
        hub,
        probe: { read: (r) => probe(r) },
        sealer: { seal: async () => undefined },
        poolOf: async () => pool,
        installation: 'it',
        bootstrap: { hubUrl: 'h', hubCa: 'c' },
        poll: { sleep: async () => undefined, attempts: 3 },
        registerWait: { attempts: 2, intervalMs: 1 },
    });
    const store = new InMemoryTemplateStore();
    const kept = new InMemoryKeptBuildHosts();
    const logs: Array<{ msg: string; fields: Record<string, unknown> }> = [];
    const deps = { store, kept, provider, setupHosts: host, cellBase: BASE, poll: { sleep: async () => undefined, attempts: 5, stop: { attempts: 5, intervalMs: 1 } }, log: (msg: string, fields: Record<string, unknown>) => void logs.push({ msg, fields }) };
    const req = { organizationId: 'org-a', environmentId: 'env-shop', poolId: 'agent37-eu-perrun', pool, fingerprint: FP };
    return { pool, provider, minted, retired, host, store, kept, logs, deps, req, setProbe: (p: BakeProbe['read']) => (probe = p), hosts: () => [...provider.hosts.values()] };
}
const bakes = (fp: string): BakeProbe['read'] => async () => ({ state: 'done', fingerprint: fp, ref: 'default_branch', cellId: 'cell-tpl' });

describe('kept build hosts (docs/runtime/host-providers.md §8.2.3)', () => {
    it('is off unless the pool says so: the setup host is destroyed after its build, nothing is stopped or recorded', async () => {
        const w = world();
        const off = { ...w.req, pool: poolSpec() };
        expect((await buildEnvironmentTemplate(off, w.deps)).ok).toBe(true);
        expect(w.hosts().map((h) => h.state)).toEqual(['gone']);
        expect(w.provider.calls.some((c) => c.op === 'stop')).toBe(false);
        expect(w.kept.rows).toEqual([]);
    });

    it('keeps the host of a good build stopped, and waits for `stopped` before it is offered again', async () => {
        const w = world({ stopLagGets: 3 });
        const r = await buildEnvironmentTemplate(w.req, w.deps);
        expect(r.ok).toBe(true);
        const [h] = w.hosts();
        expect(h.state).toBe('stopped');
        expect(w.kept.rows).toMatchObject([{ organizationId: 'org-a', environmentId: 'env-shop', poolId: 'agent37-eu-perrun', providerId: h.providerId, state: 'stopped', cellBase: BASE }]);
        // The host label is the id it was created with: what the orphan pass spares.
        expect(w.kept.rows[0].hostTag).toBe(h.tags.host);
        expect(w.provider.calls.filter((c) => c.op === 'get').length).toBeGreaterThanOrEqual(4);
    });

    it('a stop that never settles is not kept: the host is destroyed and no row stays', async () => {
        const w = world({ stopLagGets: 100 });
        await buildEnvironmentTemplate(w.req, w.deps);
        expect(w.hosts().map((h) => h.state)).toEqual(['gone']);
        expect(w.kept.rows).toEqual([]);
        expect(w.logs.some((l) => l.msg === 'template.keep_failed' && l.fields.cause === 'stop_timeout')).toBe(true);
    });

    it("resumes the environment's host for its next build: no create, a new hub id and token, same disk, source kept, and kept again after", async () => {
        const w = world();
        await buildEnvironmentTemplate(w.req, w.deps);
        const [first] = w.hosts();
        w.setProbe(bakes(FP2));
        const r = await buildEnvironmentTemplate({ ...w.req, fingerprint: FP2 }, w.deps);
        expect(r).toMatchObject({ ok: true, source: 'kept' });
        expect(w.provider.calls.filter((c) => c.op === 'create')).toHaveLength(1);
        expect(w.hosts()).toHaveLength(1);
        expect(first.resumes).toBe(1);
        // The sealed disk has no identity: the hub enrolls the resumed host under a new id, with a fresh token written by the resume.
        expect(w.minted).toHaveLength(2);
        expect(w.minted[1].hostId).not.toBe(w.minted[0].hostId);
        expect(first.bootstrap?.token).toBe(w.minted[1].token);
        // And again stopped, one row.
        expect(first.state).toBe('stopped');
        expect(w.kept.rows).toHaveLength(1);
        expect(w.kept.rows[0].hostTag).toBe(w.minted[0].hostId);
    });

    it('keeps a host only after it was sealed: the seal removes the identity, so the resumed host enrolls with the new bootstrap', async () => {
        const w = world();
        const order: string[] = [];
        const seal = w.host.seal.bind(w.host);
        w.host.seal = async (id: string) => (order.push('seal'), seal(id));
        const release = w.host.release.bind(w.host);
        w.host.release = async (id: string) => (order.push('release'), release(id));
        await buildEnvironmentTemplate(w.req, w.deps);
        expect(order).toEqual(['seal', 'release']);
        // A build whose seal never ran (it ended before) is destroyed, never kept.
        const w2 = world();
        w2.setProbe(async () => ({ state: 'failed', reason: 'x' }));
        await buildEnvironmentTemplate(w2.req, w2.deps);
        expect(w2.kept.rows).toEqual([]);
    });

    it('a build that finds the host busy (in use or still stopping) creates a host as today', async () => {
        for (const state of ['in_use', 'stopping'] as const) {
            const w = world();
            await buildEnvironmentTemplate(w.req, w.deps);
            w.kept.rows[0].state = state;
            w.setProbe(bakes(FP2));
            const r = await buildEnvironmentTemplate({ ...w.req, fingerprint: FP2 }, w.deps);
            expect(r).toMatchObject({ ok: true, source: 'template' });
            expect(w.provider.calls.filter((c) => c.op === 'create')).toHaveLength(2);
            // The environment already has a row for another host: the new host is destroyed, the row is not stolen.
            expect(w.hosts().filter((h) => h.state === 'gone')).toHaveLength(1);
        }
    });

    it('never offers a host to another organization, another environment, another pool or another cell base', async () => {
        const w = world();
        await buildEnvironmentTemplate(w.req, w.deps);
        const key = { organizationId: 'org-a', environmentId: 'env-shop', poolId: 'agent37-eu-perrun' };
        expect(await w.kept.take({ ...key, organizationId: 'org-b' }, BASE, 'x', 7 * DAY)).toBeNull();
        expect(await w.kept.take({ ...key, environmentId: 'env-other' }, BASE, 'x', 7 * DAY)).toBeNull();
        expect(await w.kept.take({ ...key, poolId: 'agent37-us-perrun' }, BASE, 'x', 7 * DAY)).toBeNull();
        expect(await w.kept.take(key, 'kodus-cell-r43-kit7', 'x', 7 * DAY)).toBeNull();
        expect(await w.kept.take(key, BASE, 'x', 7 * DAY)).not.toBeNull();
    });

    it('a host kept longer than idleDays is not resumed: the build creates one', async () => {
        const w = world({ keep: { maxHosts: 2, idleDays: 2 } });
        await buildEnvironmentTemplate(w.req, w.deps);
        w.kept.now += 3 * DAY;
        w.setProbe(bakes(FP2));
        expect(await buildEnvironmentTemplate({ ...w.req, fingerprint: FP2 }, w.deps)).toMatchObject({ ok: true, source: 'template' });
    });

    it('a resume that fails destroys the host, drops the record and ends the build without a failure backoff; the next build creates and keeps', async () => {
        const w = world();
        await buildEnvironmentTemplate(w.req, w.deps);
        const [first] = w.hosts();
        w.provider.failNext('resume', new ProviderError('transient', 'no_ready_machine'));
        w.setProbe(bakes(FP2));
        const r = await buildEnvironmentTemplate({ ...w.req, fingerprint: FP2 }, w.deps);
        expect(r).toMatchObject({ ok: false, reason: 'build_error', cause: 'kept_resume_failed' });
        expect(first.state).toBe('gone');
        expect(w.kept.rows).toEqual([]);
        const failed = w.store.rows.find((t) => t.fingerprint === FP2)!;
        expect(failed.failure).toMatch(/^watchdog:/);
        const again = await buildEnvironmentTemplate({ ...w.req, fingerprint: FP2 }, w.deps);
        expect(again).toMatchObject({ ok: true, source: 'template' });
        expect(w.kept.rows).toHaveLength(1);
    });

    it('a resumed host whose cell never connects is destroyed, not waited on', async () => {
        let connected = true;
        const w = world({ connected: () => connected });
        await buildEnvironmentTemplate(w.req, w.deps);
        connected = false;
        w.setProbe(bakes(FP2));
        const r = await buildEnvironmentTemplate({ ...w.req, fingerprint: FP2 }, w.deps);
        expect(r).toMatchObject({ ok: false, cause: 'kept_resume_failed' });
        expect(w.hosts().map((h) => h.state)).toEqual(['gone']);
        expect(w.kept.rows).toEqual([]);
    });

    it('a host the provider no longer has (or one not yet stopped) is a failed resume that creates nothing stale', async () => {
        const w = world();
        await buildEnvironmentTemplate(w.req, w.deps);
        w.hosts()[0].state = 'gone';
        w.setProbe(bakes(FP2));
        const r = await buildEnvironmentTemplate({ ...w.req, fingerprint: FP2 }, w.deps);
        expect(r).toMatchObject({ ok: false, cause: 'kept_resume_failed' });
        expect(w.kept.rows).toEqual([]);
    });

    it('a build on a kept host that fails destroys the host and drops the row; the next attempt goes cold from the base', async () => {
        const w = world();
        await buildEnvironmentTemplate(w.req, w.deps);
        w.setProbe(async () => ({ state: 'failed', reason: 'compose_failed' }));
        const r = await buildEnvironmentTemplate({ ...w.req, fingerprint: FP2 }, w.deps);
        expect(r).toMatchObject({ ok: false, reason: 'bake_failed', source: 'kept' });
        expect(w.hosts().map((h) => h.state)).toEqual(['gone']);
        expect(w.kept.rows).toEqual([]);
        expect(await w.store.lastFailure('org-a', 'env-shop', 'agent37-eu-perrun', BASE)).toMatch(/@template$/);
    });

    it('keeps at most maxHosts in the pool, and one per environment: the rest are destroyed', async () => {
        const w = world({ keep: { maxHosts: 1, idleDays: 7 } });
        await buildEnvironmentTemplate(w.req, w.deps);
        w.setProbe(bakes(FP));
        await buildEnvironmentTemplate({ ...w.req, environmentId: 'env-blog' }, w.deps);
        expect(w.kept.rows.map((r) => r.environmentId)).toEqual(['env-shop']);
        expect(w.hosts().map((h) => h.state).sort()).toEqual(['gone', 'stopped']);
    });

    it('a pool whose class cannot stop, or a port that cannot release, keeps nothing', async () => {
        const w = world();
        (w.provider as { stop?: unknown }).stop = undefined;
        await buildEnvironmentTemplate(w.req, w.deps);
        expect(w.hosts().map((h) => h.state)).toEqual(['gone']);
        expect(w.kept.rows).toEqual([]);
    });
});

describe('the kept host sweep', () => {
    const pools = (w: ReturnType<typeof world>, p = w.pool) => async () => [{ poolId: 'agent37-eu-perrun', pool: p }];

    it('ends a host unused for idleDays, and only that one', async () => {
        const w = world({ keep: { maxHosts: 4, idleDays: 3 } });
        await buildEnvironmentTemplate(w.req, w.deps);
        w.setProbe(bakes(FP));
        await buildEnvironmentTemplate({ ...w.req, environmentId: 'env-blog' }, w.deps);
        w.kept.rows[0].at = w.kept.now - 4 * DAY;
        const sweep = new KeptBuildHostSweep({ store: w.kept, provider: w.provider, pools: pools(w), log: () => undefined });
        const ended = await sweep.tick();
        expect(ended).toHaveLength(1);
        expect(w.kept.rows.map((r) => r.environmentId)).toEqual(['env-blog']);
        expect(w.hosts().map((h) => h.state).sort()).toEqual(['gone', 'stopped']);
    });

    it('ends the hosts of a pool that stopped keeping, of another cell base, and rows stuck in use', async () => {
        const w = world();
        await buildEnvironmentTemplate(w.req, w.deps);
        const off = new KeptBuildHostSweep({ store: w.kept, provider: w.provider, pools: pools(w, poolSpec()), log: () => undefined });
        expect(await off.tick()).toHaveLength(1);
        expect(w.kept.rows).toEqual([]);

        const w2 = world();
        await buildEnvironmentTemplate(w2.req, w2.deps);
        const moved = poolSpec({ maxHosts: 2, idleDays: 7 });
        if (moved.hostClass.provider === 'agent37') moved.hostClass.agent37.base = 'kodus-cell-r43-kit7';
        expect(await new KeptBuildHostSweep({ store: w2.kept, provider: w2.provider, pools: pools(w2, moved), log: () => undefined }).tick()).toHaveLength(1);

        const w3 = world();
        await buildEnvironmentTemplate(w3.req, w3.deps);
        w3.kept.rows[0].state = 'in_use';
        w3.kept.now += 7 * 3_600_000;
        expect(await new KeptBuildHostSweep({ store: w3.kept, provider: w3.provider, pools: pools(w3), log: () => undefined }).tick()).toHaveLength(1);
    });

    it('drops the row of a stopped host the provider no longer has, and keeps the row when the provider cannot be read', async () => {
        const w = world();
        await buildEnvironmentTemplate(w.req, w.deps);
        const sweep = new KeptBuildHostSweep({ store: w.kept, provider: w.provider, pools: pools(w), log: () => undefined });
        w.provider.failNext('get', new ProviderError('transient', 'timeout'));
        expect(await sweep.tick()).toEqual([]);
        expect(w.kept.rows).toHaveLength(1);
        w.hosts()[0].state = 'gone';
        expect(await sweep.tick()).toHaveLength(1);
        expect(w.kept.rows).toEqual([]);
    });

    it('keeps the row when the destroy fails, so the host is never forgotten', async () => {
        const w = world();
        await buildEnvironmentTemplate(w.req, w.deps);
        w.kept.now += 8 * DAY;
        w.provider.failNext('destroy', new ProviderError('transient', 'timeout'));
        const sweep = new KeptBuildHostSweep({ store: w.kept, provider: w.provider, pools: pools(w), log: () => undefined });
        expect(await sweep.tick()).toEqual([]);
        expect(w.kept.rows).toHaveLength(1);
        expect(await sweep.tick()).toHaveLength(1);
    });

    // dev 2026-12-02: a refused destroy was logged every pass as `error: {kind: unexpected}` (the logger reduces an `error` field),
    // so the cause of a host that never ends could not be read.
    it('logs the provider\'s kind and code when a destroy is refused, never under the error field', async () => {
        const w = world();
        await buildEnvironmentTemplate(w.req, w.deps);
        w.kept.now += 8 * DAY;
        w.provider.failNext('destroy', new ProviderError('unauthorized', 'http_403', { status: 403 }));
        const logs: { msg: string; fields: Record<string, unknown> }[] = [];
        await new KeptBuildHostSweep({ store: w.kept, provider: w.provider, pools: pools(w), log: (msg, fields) => void logs.push({ msg, fields }) }).tick();
        const line = logs.find((l) => l.msg === 'template.kept_host_expire_failed');
        expect(line?.fields).toEqual({ poolId: 'agent37-eu-perrun', providerId: w.kept.rows[0].providerId, cause: 'unauthorized', code: 'http_403' });
    });
});

describe('SetupHost with a kept host', () => {
    it('release hands the host back without destroying it, and says which tag the provider labels it with', async () => {
        const w = world();
        const b = await w.host.boot({ hostId: 'tpl-1', organizationId: 'org-a', environmentId: 'env-shop', poolId: 'agent37-eu-perrun', fingerprint: FP, base: BASE });
        expect(await w.host.release('tpl-1')).toEqual({ providerId: b.providerId, hostTag: 'tpl-1' });
        expect(w.retired).toContain('tpl-1');
        expect(w.provider.hosts.get(b.providerId)?.state).toBe('running');
        expect(await w.host.release('tpl-unknown')).toBeNull();
    });

    it('a kept host that is still stopping is refused: the error names the state and the host is destroyed', async () => {
        const w = world({ stopLagGets: 100 });
        const b = await w.host.boot({ hostId: 'tpl-1', organizationId: 'org-a', environmentId: 'env-shop', poolId: 'agent37-eu-perrun', fingerprint: FP, base: BASE });
        await w.provider.stop(b.providerId);
        const e = await w.host.boot({ hostId: 'tpl-2', organizationId: 'org-a', environmentId: 'env-shop', poolId: 'agent37-eu-perrun', fingerprint: FP, base: BASE, kept: { providerId: b.providerId, hostTag: 'tpl-1' } }).catch((x) => x);
        expect(e).toBeInstanceOf(KeptResumeError);
        expect((e as KeptResumeError).why).toBe('state_stopping');
        expect(w.provider.hosts.get(b.providerId)?.state).toBe('gone');
    });
});
