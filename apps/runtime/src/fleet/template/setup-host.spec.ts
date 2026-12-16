import { FakeHostProvider } from '@libs/runtime/fleet/fake-provider';
import { parseHostPool } from '@libs/runtime/fleet/pool';
import { ProviderError } from '@libs/runtime/fleet/provider-error';
import { boundKeyOfTemplate } from '@libs/runtime/placement/candidate-pools';

import { InMemoryTemplateStore } from '../testing';
import { SetupHost, type BakeProbe, type HostSealer } from './setup-host';
import { buildEnvironmentTemplate } from './build-template';
import { templateNameOf } from './template-name';

const FP = 'b'.repeat(64);
const pool = parseHostPool({
    kind: 'HostPool',
    name: 'agent37-eu-perrun',
    scope: 'kodus',
    provider: 'agent37',
    lifecycle: 'perRun',
    admission: { allowOrgs: ['org-kodus'] },
    hostClass: { kind: 'HostClass', name: 'agent37-large-cell', provider: 'agent37', agent37: { size: '4x16' } },
});

function world(probe: BakeProbe['read'] = async () => ({ state: 'done', fingerprint: FP, ref: 'default_branch', cellId: 'cell-tpl' })) {
    const provider = new FakeHostProvider({ installation: 'it', startState: 'running' });
    const minted: Array<{ hostId: string; poolId: string; boundKey: string | null }> = [];
    const retired: string[] = [];
    const sealed: string[] = [];
    const hub = {
        mint: async (r: { hostId: string; poolId: string; boundKey: string | null; ttlSeconds: number }) => (minted.push(r), { ok: true as const, token: 'kcf_x' }),
        retire: async (id: string) => void retired.push(id),
        // The template host's cell, as the hub registered it.
        connection: async () => ({ cellId: 'cell-tpl', connected: true }),
    };
    const sealer: HostSealer = { seal: async (r) => void sealed.push(r.providerId) };
    const host = new SetupHost({ provider, hub, probe: { read: probe }, sealer, poolOf: async (id) => (id === 'agent37-eu-perrun' ? pool : undefined), installation: 'it', bootstrap: { hubUrl: 'h', hubCa: 'c' }, poll: { sleep: async () => undefined, attempts: 3 } });
    const store = new InMemoryTemplateStore();
    const req = { organizationId: 'org-kodus', environmentId: 'env-shop', poolId: 'agent37-eu-perrun', pool, fingerprint: FP };
    return { provider, minted, retired, sealed, host, store, req };
}

describe('the live setup host on agent37 (docs/runtime/host-providers.md §8.2)', () => {
    it("boots from the cell base with a token bound to the template's environment, not to a Run", async () => {
        const w = world();
        const { providerId } = await w.host.boot({ hostId: 'tpl-1', organizationId: 'org-kodus', environmentId: 'env-shop', poolId: 'agent37-eu-perrun', fingerprint: 'a'.repeat(64), base: 'kodus-cell-r42-kit7' });
        expect(w.minted).toEqual([{ hostId: 'tpl-1', poolId: 'agent37-eu-perrun', boundKey: boundKeyOfTemplate('org-kodus', 'env-shop'), ttlSeconds: expect.any(Number) }]);
        expect(w.provider.hosts.get(providerId)?.from).toBe('kodus-cell-r42-kit7');
        expect(w.provider.hosts.get(providerId)?.tags).toEqual({ installation: 'it', pool: 'agent37-eu-perrun', host: 'tpl-1' });
    });

    it("boots from the environment's previous template when given one, with the same token bound to the template's environment", async () => {
        const w = world();
        const r = await w.host.boot({ hostId: 'tpl-1', organizationId: 'org-kodus', environmentId: 'env-shop', poolId: 'agent37-eu-perrun', fingerprint: 'a'.repeat(64), base: 'kodus-cell-r42-kit7', from: 'kodus-env-previous' });
        expect(r.source).toBe('template');
        expect(w.provider.hosts.get(r.providerId)?.from).toBe('kodus-env-previous');
        expect(w.minted).toHaveLength(1);
        expect(w.minted[0].boundKey).toBe(boundKeyOfTemplate('org-kodus', 'env-shop'));
    });

    it.each([undefined, 'previous-template'])('adopts the host after a lost create response (from %s)', async (from) => {
        const w = world();
        const accepted = w.provider.create.bind(w.provider);
        const create = jest.spyOn(w.provider, 'create').mockImplementation(async (req) => {
            await accepted(req);
            throw new ProviderError('transient', 'timeout');
        });
        const lookup = jest.spyOn(w.provider, 'findByHost');
        const r = await w.host.boot({ hostId: 'tpl-1', ...w.req, base: 'base', from });
        expect(w.provider.hosts.get(r.providerId)?.from).toBe(from ?? 'base');
        expect(lookup).toHaveBeenCalledWith(expect.objectContaining({ installation: 'it', host: 'tpl-1' }));
        expect(create).toHaveBeenCalledTimes(1);
        expect(r.source).toBe(from ? 'template' : 'base');
    });

    it('falls back to the cell base, with a client token of its own, when the host cannot be created from the template', async () => {
        const w = world();
        const create = w.provider.create.bind(w.provider);
        const tokens: string[] = [];
        w.provider.create = async (req) => {
            tokens.push(req.clientToken);
            if (req.from === 'kodus-env-previous') throw new ProviderError('transient', 'snapshot_gone');
            return create(req);
        };
        const r = await w.host.boot({ hostId: 'tpl-1', organizationId: 'org-kodus', environmentId: 'env-shop', poolId: 'agent37-eu-perrun', fingerprint: 'a'.repeat(64), base: 'kodus-cell-r42-kit7', from: 'kodus-env-previous' });
        expect(r.source).toBe('base');
        expect(w.provider.hosts.get(r.providerId)?.from).toBe('kodus-cell-r42-kit7');
        expect(new Set(tokens).size).toBe(2);
        expect(w.minted).toHaveLength(1);
    });

    it('does not hide a failure of the cell base itself: with no template, the create error is the build error', async () => {
        const w = world();
        w.provider.create = async () => {
            throw new ProviderError('capacity_unavailable', 'no_ready_machine');
        };
        await expect(w.host.boot({ hostId: 'tpl-1', organizationId: 'org-kodus', environmentId: 'env-shop', poolId: 'agent37-eu-perrun', fingerprint: 'a'.repeat(64), base: 'b' })).rejects.toThrow('no_ready_machine');
    });

    it("waits for room in the provider's account before it makes the host, and mints the token only then", async () => {
        const w = world();
        const answers = [false, false, true];
        const slept: number[] = [];
        (w.host as any).deps.poll.sleep = async (ms: number) => void slept.push(ms);
        (w.host as any).deps.roomWait = { attempts: 5, intervalMs: 7 };
        w.provider.quotas = async () => ({ canStart: answers.shift() ?? true, activeHosts: 0, maxActiveHosts: null, startsRemaining: { minute: null, hour: null, day: null }, classAvailable: true });
        await w.host.boot({ hostId: 'tpl-1', organizationId: 'org-kodus', environmentId: 'env-shop', poolId: 'agent37-eu-perrun', fingerprint: 'a'.repeat(64), base: 'b' });
        expect(slept).toEqual([7, 7]);
        expect(w.minted).toHaveLength(1);
        expect(w.provider.hosts.size).toBe(1);
    });

    it('tells the build at each wait for room, so its row stays alive while it is only queued', async () => {
        const w = world();
        const answers = [false, false, true];
        let told = 0;
        (w.host as any).deps.poll.sleep = async () => undefined;
        (w.host as any).deps.roomWait = { attempts: 5, intervalMs: 7 };
        w.provider.quotas = async () => ({ canStart: answers.shift() ?? true, activeHosts: 0, maxActiveHosts: null, startsRemaining: { minute: null, hour: null, day: null }, classAvailable: true });
        await w.host.boot({ hostId: 'tpl-1', organizationId: 'org-kodus', environmentId: 'env-shop', poolId: 'agent37-eu-perrun', fingerprint: 'a'.repeat(64), base: 'b', onWaitingForRoom: async () => void told++ });
        expect(told).toBe(2);
    });

    it('a wait whose touch fails still waits and boots: the touch is a liveness hint, not a step of the build', async () => {
        const w = world();
        const answers = [false, true];
        (w.host as any).deps.poll.sleep = async () => undefined;
        (w.host as any).deps.roomWait = { attempts: 5, intervalMs: 7 };
        w.provider.quotas = async () => ({ canStart: answers.shift() ?? true, activeHosts: 0, maxActiveHosts: null, startsRemaining: { minute: null, hour: null, day: null }, classAvailable: true });
        await w.host.boot({ hostId: 'tpl-1', organizationId: 'org-kodus', environmentId: 'env-shop', poolId: 'agent37-eu-perrun', fingerprint: 'a'.repeat(64), base: 'b', onWaitingForRoom: async () => { throw new Error('db down'); } });
        expect(w.minted).toHaveLength(1);
        expect(w.provider.hosts.size).toBe(1);
    });

    it('ends the build quota_exceeded when the account stays full past the wait, with no host and no token', async () => {
        const w = world();
        (w.host as any).deps.poll.sleep = async () => undefined;
        (w.host as any).deps.roomWait = { attempts: 3, intervalMs: 1 };
        w.provider.quotas = async () => ({ canStart: false, activeHosts: 2, maxActiveHosts: null, startsRemaining: { minute: null, hour: null, day: null }, classAvailable: true });
        await expect(w.host.boot({ hostId: 'tpl-1', organizationId: 'org-kodus', environmentId: 'env-shop', poolId: 'agent37-eu-perrun', fingerprint: 'a'.repeat(64), base: 'b' })).rejects.toMatchObject({ kind: 'quota_exceeded', code: 'no_room' });
        expect(w.minted).toHaveLength(0);
        expect(w.provider.hosts.size).toBe(0);
    });

    it('asks for a host it can save: the template is a snapshot of it', async () => {
        const w = world();
        const saveable: unknown[] = [];
        const create = w.provider.create.bind(w.provider);
        w.provider.create = async (req) => (saveable.push(req.saveable), create(req));
        await w.host.boot({ hostId: 'tpl-1', organizationId: 'org-kodus', environmentId: 'env-shop', poolId: 'agent37-eu-perrun', fingerprint: 'a'.repeat(64), base: 'b' });
        expect(saveable).toEqual([true]);
    });

    it('refuses to boot when the hub refuses the token, and creates nothing', async () => {
        const w = world();
        (w.host as any).deps.hub.mint = async () => ({ ok: false, reason: 'unknown_pool' });
        await expect(w.host.boot({ hostId: 'tpl-1', organizationId: 'org-kodus', environmentId: 'env-shop', poolId: 'agent37-eu-perrun', fingerprint: 'a'.repeat(64), base: 'b' })).rejects.toThrow('token_refused');
        expect(w.provider.hosts.size).toBe(0);
    });

    it('waits while the setup runs, then reports the fingerprint and ref it baked', async () => {
        const answers = [{ state: 'running' }, { state: 'running' }, { state: 'done', fingerprint: FP, ref: 'default_branch', cellId: 'cell-tpl' }] as const;
        let i = 0;
        const w = world(async () => answers[i++]);
        expect(await w.host.waitForBake({ hostId: 'tpl-1', organizationId: 'org-kodus', environmentId: 'env-shop' })).toEqual({ ok: true, fingerprint: FP, ref: 'default_branch' });
    });

    it("refuses a bake that ran on another cell than the template host's: saving would keep an empty host", async () => {
        const elsewhere = world(async () => ({ state: 'done', fingerprint: FP, ref: 'default_branch', cellId: 'cell-dev-1' }));
        expect(await elsewhere.host.waitForBake({ hostId: 'tpl-1', organizationId: 'org-kodus', environmentId: 'env-shop' })).toEqual({ ok: false, reason: 'bake_elsewhere' });
        const unnamed = world(async () => ({ state: 'done', fingerprint: FP, ref: 'default_branch' }));
        expect(await unnamed.host.waitForBake({ hostId: 'tpl-1', organizationId: 'org-kodus', environmentId: 'env-shop' })).toEqual({ ok: false, reason: 'bake_elsewhere' });
    });

    it('reports a failed setup and a setup that never finishes as failed bakes', async () => {
        expect(await world(async () => ({ state: 'failed', reason: 'recipe_failed' })).host.waitForBake({ hostId: 'h', organizationId: 'o', environmentId: 'e' })).toEqual({ ok: false, reason: 'recipe_failed' });
        expect(await world(async () => ({ state: 'running' })).host.waitForBake({ hostId: 'h', organizationId: 'o', environmentId: 'e' })).toEqual({ ok: false, reason: 'bake_timeout' });
    });

    it('seals through the sealer on that provider host, then retires the cell identity at the hub', async () => {
        const w = world();
        const { providerId } = await w.host.boot({ hostId: 'tpl-1', organizationId: 'org-kodus', environmentId: 'env-shop', poolId: 'agent37-eu-perrun', fingerprint: 'a'.repeat(64), base: 'b' });
        await w.host.seal('tpl-1');
        expect(w.sealed).toEqual([providerId]);
        expect(w.retired).toEqual(['tpl-1']);
    });

    it('hands back what the sealer reports about the baked images, after retiring the cell', async () => {
        const w = world();
        await w.host.boot({ hostId: 'tpl-1', organizationId: 'org-kodus', environmentId: 'env-shop', poolId: 'agent37-eu-perrun', fingerprint: 'a'.repeat(64), base: 'b' });
        (w.host as any).deps.sealer = { seal: async () => ({ bakeImagesKept: 0, bakeImagesWanted: 1 }) };
        expect(await w.host.seal('tpl-1')).toEqual({ bakeImagesKept: 0, bakeImagesWanted: 1 });
        expect(w.retired).toEqual(['tpl-1']);
    });

    it('destroys the provider host and retires the cell, also after a restart (host found by its tag)', async () => {
        const w = world();
        const { providerId } = await w.host.boot({ hostId: 'tpl-1', organizationId: 'org-kodus', environmentId: 'env-shop', poolId: 'agent37-eu-perrun', fingerprint: 'a'.repeat(64), base: 'b' });
        (w.host as any).providerIds.clear();
        await w.host.destroy('tpl-1');
        expect((await w.provider.get(providerId))?.state ?? 'gone').toBe('gone');
        expect(w.retired).toContain('tpl-1');
    });

    it('runs the whole template workflow: ready template named for the environment, setup host destroyed', async () => {
        const w = world();
        const r = await buildEnvironmentTemplate(w.req, { store: w.store, provider: w.provider, setupHosts: w.host, cellBase: 'kodus-cell-r42-kit7', poll: { sleep: async () => undefined, attempts: 5 } });
        expect(r).toEqual({ ok: true, name: templateNameOf('org-kodus', 'env-shop', FP, 'kodus-cell-r42-kit7'), reused: false, source: 'base' });
        expect(await w.store.readyName('org-kodus', 'env-shop', 'agent37-eu-perrun', 'kodus-cell-r42-kit7')).toBe(r.ok ? r.name : '');
        expect([...w.provider.hosts.values()].every((h) => h.state === 'gone')).toBe(true);
    });
});
