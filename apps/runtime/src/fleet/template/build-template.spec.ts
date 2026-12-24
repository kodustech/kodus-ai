import { BUILD_BOOT_GRACE_MS } from './template-watchdog';
import { FakeHostProvider } from '@libs/runtime/fleet/fake-provider';
import { parseHostPool } from '@libs/runtime/fleet/pool';
import { ProviderError } from '@libs/runtime/fleet/provider-error';

import { InMemoryTemplateStore } from '../testing';
import type { SealCounts } from './setup-host';
import { buildEnvironmentTemplate, type SetupHostPort } from './build-template';
import { templateNameOf } from './template-name';
import { BakeFailedError } from '../hub-fleet-client';

const FP = 'a'.repeat(64);
const pool = parseHostPool({
    kind: 'HostPool',
    name: 'agent37-eu-perrun',
    scope: 'kodus',
    provider: 'agent37',
    lifecycle: 'perRun',
    admission: { allowOrgs: ['org-kodus'] },
    hostClass: { kind: 'HostClass', name: 'agent37-large-cell', provider: 'agent37', agent37: { size: '4x16' } },
});

/** A setup host that boots, bakes the default branch and seals as told. */
class FakeSetupHosts implements SetupHostPort {
    readonly booted: string[] = [];
    readonly sealed: string[] = [];
    readonly destroyed: string[] = [];
    readonly events: string[] = [];
    /** What each setup host was created from, in order. */
    readonly from: string[] = [];
    bake: { ok: true; baked?: true; fingerprint: string; ref: 'default_branch'; sha?: string; cacheSaved?: false } | { ok: false; reason: string; cause?: string } = { ok: true, fingerprint: FP, ref: 'default_branch' };
    constructor(private readonly provider: FakeHostProvider) {}
    /** Room waits the provider's account makes the boot go through before it creates the host. */
    roomWaits = 0;
    /** The build's idle time the watchdog would read at each room wait. */
    readonly idleAtWait: number[] = [];
    store?: InMemoryTemplateStore;
    async boot(req: { hostId: string; base: string; from?: string; onWaitingForRoom?: () => Promise<void> }) {
        for (let i = 0; i < this.roomWaits; i++) {
            const row = this.store!.rows.find((r) => r.setupHostId === req.hostId)!;
            row.touchedAt = Date.now() - 20 * 60_000;
            await req.onWaitingForRoom?.();
            this.idleAtWait.push((await this.store!.building())[0].idleMs);
        }
        this.booted.push(req.hostId);
        this.from.push(req.from ?? req.base);
        const h = await this.provider.create({ hostId: req.hostId, clientToken: req.hostId, cls: pool.hostClass, from: req.from ?? req.base, bootstrap: { hubUrl: 'h', hubCa: 'c', token: 't' }, tags: { installation: 'it', pool: 'agent37-eu-perrun', host: req.hostId } });
        return { providerId: h.providerId, source: req.from ? ('template' as const) : ('base' as const) };
    }
    async waitForBake() {
        return this.bake;
    }
    /** What the cell's seal ack says about the baked images (feature bakeOutcome); none from a cell that does not say. */
    sealCounts: SealCounts | undefined;
    async seal(hostId: string) {
        this.sealed.push(hostId);
        return this.sealCounts;
    }
    async destroy(hostId: string) {
        this.destroyed.push(hostId);
        this.events.push('destroy');
    }
}

const BASE = 'kodus-cell-r42-kit7';

function world() {
    const provider = new FakeHostProvider({ installation: 'it' });
    const store = new InMemoryTemplateStore();
    const hosts = new FakeSetupHosts(provider);
    hosts.store = store;
    const deps = { store, provider, setupHosts: hosts, cellBase: BASE, poll: { sleep: async () => undefined, attempts: 5 } };
    const req = { organizationId: 'org-kodus', environmentId: 'env-shop', poolId: 'agent37-eu-perrun', pool, fingerprint: FP };
    return { provider, store, hosts, deps, req };
}

describe('the environment template step (agent37 profile, docs/runtime/host-providers.md §8.2)', () => {
    it("keeps its row alive while it waits for room in the provider's account: the watchdog never reaps a build that is only queued", async () => {
        const w = world();
        w.hosts.roomWaits = 2;
        const r = await buildEnvironmentTemplate(w.req, w.deps);
        expect(r.ok).toBe(true);
        // Each wait touches the row: past the watchdog's boot grace on the clock, the row reads as just touched.
        expect(w.hosts.idleAtWait).toHaveLength(2);
        for (const idle of w.hosts.idleAtWait) expect(idle).toBeLessThan(BUILD_BOOT_GRACE_MS);
    });

    it("bakes the default branch on a setup host, seals it, saves it under the environment's name, records it, and destroys the setup host", async () => {
        const w = world();
        const r = await buildEnvironmentTemplate(w.req, w.deps);
        const name = templateNameOf('org-kodus', 'env-shop', FP, BASE);
        expect(r).toEqual({ ok: true, name, reused: false, source: 'base' });
        expect(w.provider.savedImages.get(name)?.state).toBe('ready');
        expect(await w.store.readyName('org-kodus', 'env-shop', 'agent37-eu-perrun', BASE)).toBe(name);
        expect(w.hosts.sealed).toEqual(w.hosts.booted);
        expect(w.hosts.destroyed).toEqual(w.hosts.booted);
    });

    it('a template whose build cache was not saved is still ready, says so in its result and in a warning, and a saved one says nothing', async () => {
        const w = world();
        const logs: Array<[string, Record<string, unknown>]> = [];
        w.hosts.bake = { ok: true, fingerprint: FP, ref: 'default_branch', cacheSaved: false };
        const r = await buildEnvironmentTemplate(w.req, { ...w.deps, log: (m, f) => void logs.push([m, f]) });
        expect(r).toMatchObject({ ok: true, reused: false, cacheNotSaved: true });
        expect(await w.store.readyName('org-kodus', 'env-shop', 'agent37-eu-perrun', BASE)).toBe(templateNameOf('org-kodus', 'env-shop', FP, BASE));
        expect(logs).toEqual([['template.cache_not_saved', expect.objectContaining({ environmentId: 'env-shop', warning: 'the build cache was not saved' })]]);

        const saved = world();
        const savedLogs: string[] = [];
        const ok = await buildEnvironmentTemplate(saved.req, { ...saved.deps, log: (m) => void savedLogs.push(m) });
        expect(ok).not.toHaveProperty('cacheNotSaved');
        expect(savedLogs).toEqual([]);
    });

    it("replaces the environment's older template: the new one is the one Runs start from, the old snapshot is deleted", async () => {
        const w = world();
        const old = 'b'.repeat(64);
        w.hosts.bake = { ok: true, fingerprint: old, ref: 'default_branch' };
        await buildEnvironmentTemplate({ ...w.req, fingerprint: old }, w.deps);
        w.hosts.bake = { ok: true, fingerprint: FP, ref: 'default_branch' };
        await buildEnvironmentTemplate(w.req, w.deps);
        expect(await w.store.readyName('org-kodus', 'env-shop', 'agent37-eu-perrun', BASE)).toBe(templateNameOf('org-kodus', 'env-shop', FP, BASE));
        expect(w.provider.savedImages.has(templateNameOf('org-kodus', 'env-shop', old, BASE))).toBe(false);
        expect(w.store.rows.find((t) => t.fingerprint === old)?.state).toBe('replaced');
        // Deleted and said so: the rebuild pass's sweep of stranded snapshots never asks for it again.
        expect(w.store.rows.find((t) => t.fingerprint === old)?.gone).toBe(true);
    });

    it("keeps a replaced snapshot another pool still serves: a template name carries no pool", async () => {
        const w = world();
        const old = 'b'.repeat(64);
        w.hosts.bake = { ok: true, fingerprint: old, ref: 'default_branch' };
        await buildEnvironmentTemplate({ ...w.req, fingerprint: old }, w.deps);
        const oldName = templateNameOf('org-kodus', 'env-shop', old, BASE);
        // Another pool of the same cell base serves the same name.
        const other = { organizationId: 'org-kodus', environmentId: 'env-shop', poolId: 'agent37-us-perrun', fingerprint: old, name: oldName, cellBase: BASE };
        await w.store.begin(other);
        await w.store.promote(other);
        w.hosts.bake = { ok: true, fingerprint: FP, ref: 'default_branch' };
        await buildEnvironmentTemplate(w.req, w.deps);
        expect(w.provider.savedImages.has(oldName)).toBe(true);
        expect(w.store.rows.find((t) => t.fingerprint === old && t.poolId === 'agent37-eu-perrun')?.gone).toBeFalsy();
    });

    it('a pool moved to a new cell base builds the template again on it and deletes the old disk, which held the old cell', async () => {
        const w = world();
        await buildEnvironmentTemplate(w.req, w.deps);
        const next = { ...w.deps, cellBase: 'kodus-cell-r43-kit7' };
        const r = await buildEnvironmentTemplate(w.req, next);
        expect(r).toEqual({ ok: true, name: templateNameOf('org-kodus', 'env-shop', FP, 'kodus-cell-r43-kit7'), reused: false, source: 'base' });
        expect(w.hosts.booted).toHaveLength(2);
        expect(await w.store.readyName('org-kodus', 'env-shop', 'agent37-eu-perrun', 'kodus-cell-r43-kit7')).toBe(templateNameOf('org-kodus', 'env-shop', FP, 'kodus-cell-r43-kit7'));
        expect(await w.store.readyName('org-kodus', 'env-shop', 'agent37-eu-perrun', BASE)).toBeNull();
        expect(w.provider.savedImages.has(templateNameOf('org-kodus', 'env-shop', FP, BASE))).toBe(false);
    });

    it('a template of the same build already ready is reused: no setup host', async () => {
        const w = world();
        await buildEnvironmentTemplate(w.req, w.deps);
        expect(await buildEnvironmentTemplate(w.req, w.deps)).toEqual({ ok: true, name: templateNameOf('org-kodus', 'env-shop', FP, BASE), reused: true });
        expect(w.hosts.booted).toHaveLength(1);
    });

    it("refuses an org a pool restricted to named orgs (admission.allowOrgs) does not admit, before any host", async () => {
        const w = world();
        expect(await buildEnvironmentTemplate({ ...w.req, organizationId: 'org-acme' }, w.deps)).toEqual({ ok: false, reason: 'org_not_admitted' });
        expect(w.hosts.booted).toEqual([]);
    });

    it('a bake of anything but the default branch, or of another build, saves nothing and still destroys the setup host', async () => {
        for (const bake of [{ ok: true as const, fingerprint: FP, ref: 'pull_request' as unknown as 'default_branch' }, { ok: true as const, fingerprint: 'c'.repeat(64), ref: 'default_branch' as const }]) {
            const w = world();
            w.hosts.bake = bake;
            const r = await buildEnvironmentTemplate(w.req, w.deps);
            expect(r.ok).toBe(false);
            expect(w.provider.savedImages.size).toBe(0);
            expect(w.hosts.sealed).toEqual([]);
            expect(w.hosts.destroyed).toEqual(w.hosts.booted);
            expect(await w.store.readyName('org-kodus', 'env-shop', 'agent37-eu-perrun', BASE)).toBeNull();
        }
    });

    it('a save that fails keeps the older template', async () => {
        const w = world();
        const old = 'b'.repeat(64);
        w.hosts.bake = { ok: true, fingerprint: old, ref: 'default_branch' };
        await buildEnvironmentTemplate({ ...w.req, fingerprint: old }, w.deps);
        w.hosts.bake = { ok: true, fingerprint: FP, ref: 'default_branch' };
        w.provider.images.save = async ({ name }) => ({ name, state: 'failed' });
        expect(await buildEnvironmentTemplate(w.req, w.deps)).toEqual({ ok: false, reason: 'save_failed', source: 'template' });
        expect(await w.store.readyName('org-kodus', 'env-shop', 'agent37-eu-perrun', BASE)).toBe(templateNameOf('org-kodus', 'env-shop', old, BASE));
    });

    it('a save the provider cancelled is asked once more and the template is ready', async () => {
        const w = world();
        const save = w.provider.images.save.bind(w.provider.images);
        let calls = 0;
        w.provider.images.save = async (r) => (++calls === 1 ? { name: r.name, state: 'failed', reason: 'cancelled' } : save(r));
        expect((await buildEnvironmentTemplate(w.req, w.deps)).ok).toBe(true);
        expect(calls).toBe(2);
    });

    it('a save cancelled twice fails once, naming the cancel, and a plain failure is never asked again', async () => {
        const w = world();
        let calls = 0;
        w.provider.images.save = async ({ name }) => (calls++, { name, state: 'failed', reason: 'cancelled' });
        expect(await buildEnvironmentTemplate(w.req, w.deps)).toMatchObject({ ok: false, reason: 'save_failed', cause: 'cancelled' });
        expect(calls).toBe(2);
        const v = world();
        let plain = 0;
        v.provider.images.save = async ({ name }) => (plain++, { name, state: 'failed' });
        await buildEnvironmentTemplate(v.req, v.deps);
        expect(plain).toBe(1);
    });

    it("the template's name fits agent37's saved-snapshot names and keeps the org's id out of it", () => {
        const name = templateNameOf('org-with-a-very-long-identifier-0000000000000000', 'env-with-a-long-id-11111111', FP);
        expect(name).toMatch(/^[a-z0-9][a-z0-9-]{0,62}$/);
        expect(name.startsWith('kodus-env-')).toBe(true);
        expect(name).not.toContain('org-with');
        expect(templateNameOf('a', 'e', FP)).not.toBe(templateNameOf('b', 'e', FP));
        // A new cell base is a new disk, under its own name, still a agent37 name.
        const based = templateNameOf('org-with-a-very-long-identifier-0000000000000000', 'env-with-a-long-id-11111111', FP, 'kodus-cell-dev-473818b5e-gvisor-v10');
        expect(based).toMatch(/^[a-z0-9][a-z0-9-]{0,62}$/);
        expect(based).not.toBe(templateNameOf('org-with-a-very-long-identifier-0000000000000000', 'env-with-a-long-id-11111111', FP, 'kodus-cell-dev-99e21eb85-gvisor-v9'));
    });

    it('a template another build is making now is left to it: no second setup host', async () => {
        const w = world();
        await w.store.begin({ organizationId: w.req.organizationId, environmentId: w.req.environmentId, poolId: w.req.poolId, fingerprint: FP, name: templateNameOf(w.req.organizationId, w.req.environmentId, FP, BASE), cellBase: BASE, setupHostId: 'tpl-other' });
        const r = await buildEnvironmentTemplate(w.req, w.deps);
        expect(r).toEqual({ ok: false, reason: 'already_building' });
        expect(w.hosts.booted).toEqual([]);
        expect(w.store.rows.map((x) => [x.state, x.setupHostId])).toEqual([['building', 'tpl-other']]);
    });

    it('records the setup host on the template before the host exists, so no orphan pass destroys it while it builds', async () => {
        const w = world();
        let recordedBeforeBoot: string | undefined;
        const boot = w.hosts.boot.bind(w.hosts);
        w.hosts.boot = async (req: { hostId: string; base: string; from?: string }) => {
            recordedBeforeBoot = w.store.rows[0]?.setupHostId;
            return boot(req);
        };
        await buildEnvironmentTemplate(w.req, w.deps);
        expect(recordedBeforeBoot).toBe(w.hosts.booted[0]);
    });

    it('tells the caller once the building row is written, before any setup host exists', async () => {
        const w = world();
        let rowsAtBegun = -1;
        let hostsAtBegun = -1;
        await buildEnvironmentTemplate({ ...w.req, begun: () => ((rowsAtBegun = w.store.rows.filter((x) => x.state === 'building').length), (hostsAtBegun = w.hosts.booted.length)) }, w.deps);
        expect([rowsAtBegun, hostsAtBegun]).toEqual([1, 0]);
    });

    it('a retry of a failed template boots a setup host of its own: the hub never enrolls a host id twice', async () => {
        const w = world();
        w.hosts.bake = { ok: false, reason: 'bake_failed' };
        await buildEnvironmentTemplate(w.req, w.deps);
        w.hosts.bake = { ok: true, fingerprint: FP, ref: 'default_branch' };
        await buildEnvironmentTemplate(w.req, w.deps);
        expect(w.hosts.booted).toHaveLength(2);
        expect(new Set(w.hosts.booted).size).toBe(2);
        for (const id of w.hosts.booted) expect(id).toMatch(/^tpl-[a-z0-9-]{1,60}$/);
    });

    it("stores the blocked setup's cause on the failed row, not only bake_failed, and destroys the setup host", async () => {
        const w = world();
        w.hosts.bake = { ok: false, reason: 'bake_failed', cause: 'boot:compose_up: Error: Cannot find module x' };
        const r = await buildEnvironmentTemplate(w.req, w.deps);
        expect(r).toEqual({ ok: false, reason: 'bake_failed', cause: 'boot:compose_up: Error: Cannot find module x', source: 'base' });
        expect(w.store.rows[0]).toMatchObject({ state: 'failed', failure: 'bake_failed:boot:compose_up: Error: Cannot find module x' });
        expect(w.hosts.destroyed).toHaveLength(1);
    });
    it("names the setup host's own reason when the setup said none (a bake that timed out, ran elsewhere)", async () => {
        const w = world();
        w.hosts.bake = { ok: false, reason: 'bake_timeout' };
        expect(await buildEnvironmentTemplate(w.req, w.deps)).toMatchObject({ reason: 'bake_failed', cause: 'bake_timeout' });
    });
    it('stops at once a setup the product refused (no download token): no other try, and the row is what the screen reads', async () => {
        const w = world();
        const logs: Array<[string, Record<string, unknown>]> = [];
        w.hosts.bake = { ok: false, reason: 'setup_refused', cause: 'setup:token_unavailable: The repository download token could not be issued.' };
        const r = await buildEnvironmentTemplate(w.req, { ...w.deps, log: (m, f) => void logs.push([m, f]) });
        expect(r).toMatchObject({ ok: false, reason: 'setup_refused', cause: 'setup:token_unavailable: The repository download token could not be issued.' });
        expect(w.store.rows[0]).toMatchObject({ state: 'failed', failures: 1, failure: 'retries_stopped:1:setup_refused:setup:token_unavailable: The repository download token could not be issued.' });
        expect(logs.find(([m]) => m === 'template.retries_stopped')?.[1]).toMatchObject({ consecutiveFailures: 1, reason: 'setup_refused', resume: 'new_cell_base_new_fingerprint_or_explicit_retry' });
        // The environment's own stop is on its page, not a page to the team.
        expect(logs.find(([m]) => m === 'template.retries_stopped')?.[1]).not.toHaveProperty('alarm');
        expect(await w.store.holds({ organizationId: 'org-kodus', environmentId: 'env-shop', poolId: 'agent37-other-pool', fingerprint: 'e'.repeat(64), cellBase: 'another-base' }, new Date())).toBe(true);
    });

    it('records why the provider failed (its code, never its message) on the failed template, and still destroys the setup host', async () => {
        const w = world();
        w.hosts.boot = async (req: { hostId: string; base: string; from?: string }) => {
            w.hosts.booted.push(req.hostId);
            throw new ProviderError('capacity_unavailable', 'no_ready_machine');
        };
        const r = await buildEnvironmentTemplate(w.req, w.deps);
        expect(r).toEqual({ ok: false, reason: 'build_error', cause: 'no_ready_machine' });
        expect(w.store.rows.map((x) => [x.state, x.failure])).toEqual([['failed', 'build_error:no_ready_machine']]);
        expect(w.hosts.destroyed).toEqual(w.hosts.booted);
    });

    it("records a refusal of the provider's account (credit, credentials) as provider_blocked, which the store backs off for hours; a quota as any failure", async () => {
        for (const [kind, code, reason] of [['unauthorized', 'credit_required', 'provider_blocked'], ['quota_exceeded', 'limit_reached', 'build_error']] as const) {
            const w = world();
            w.hosts.boot = async (req: { hostId: string; base: string; from?: string }) => {
                w.hosts.booted.push(req.hostId);
                throw new ProviderError(kind, code);
            };
            const r = await buildEnvironmentTemplate(w.req, w.deps);
            expect(r).toEqual({ ok: false, reason, cause: code });
            expect(w.store.rows.map((x) => [x.state, x.failure])).toEqual([['failed', `${reason}:${code}`]]);
            expect(w.hosts.destroyed).toEqual(w.hosts.booted);
        }
    });

    // dev 2026-12-11: a rebuild for a new cell base asked before the base's snapshot was ready and agent37 answered try_again.
    it('records try_again as provider_transient and cleans up the host', async () => {
        const w = world();
        w.hosts.boot = async (req: { hostId: string; base: string; from?: string }) => {
            w.hosts.booted.push(req.hostId);
            throw new ProviderError('transient', 'try_again');
        };
        const r = await buildEnvironmentTemplate(w.req, w.deps);
        expect(r).toEqual({ ok: false, reason: 'provider_transient', cause: 'try_again' });
        expect(w.store.rows.map((x) => [x.state, x.failure])).toEqual([['failed', 'provider_transient:try_again']]);
        expect(w.hosts.destroyed).toEqual(w.hosts.booted);
    });

    it('records the template failed, not building, when the seal throws, and still destroys the setup host', async () => {
        const w = world();
        w.hosts.seal = async () => {
            throw new Error('seal exploded');
        };
        const r = await buildEnvironmentTemplate(w.req, w.deps);
        // A free message is never stored: it may carry provider or host detail.
        expect(r).toEqual({ ok: false, reason: 'build_error', cause: 'unexpected', source: 'base' });
        expect(w.store.rows.map((x) => x.state)).toEqual(['failed']);
        expect(w.hosts.destroyed).toEqual(w.hosts.booted);
    });
});

// dev, 2026-11-26 (empty catalog) and 2026-11-29 (Docker images dropped): a template saved with no baked image, promoted over
// the previous good one, and every Run host of the environment built cold for 20 minutes. The cell's seal ack now says
// how many baked images the disk keeps; a setup that baked must leave at least one, and a bake the cell reports as
// failed ends the build before the save.
describe('a template whose bake left no image is never promoted', () => {
    const baked = { ok: true as const, baked: true as const, fingerprint: FP, ref: 'default_branch' as const };

    it('refuses template_empty when the setup baked and the cell kept none of the images its catalog names, and promotes nothing', async () => {
        const w = world();
        const logs: Array<[string, Record<string, unknown>]> = [];
        w.hosts.bake = baked;
        w.hosts.sealCounts = { bakeImagesKept: 0, bakeImagesWanted: 2 };
        const r = await buildEnvironmentTemplate(w.req, { ...w.deps, log: (m, f) => void logs.push([m, f]) });
        expect(r).toEqual({ ok: false, reason: 'template_empty', cause: 'wanted_2', source: 'base' });
        expect(w.store.rows.map((x) => [x.state, x.failure])).toEqual([['failed', 'template_empty:wanted_2']]);
        expect(await w.store.readyName('org-kodus', 'env-shop', 'agent37-eu-perrun', BASE)).toBeNull();
        expect(w.provider.savedImages.size).toBe(0);
        expect(w.hosts.destroyed).toEqual(w.hosts.booted);
        expect(logs).toEqual([['template.empty', expect.objectContaining({ environmentId: 'env-shop', wanted: 2 })]]);
    });

    it('keeps the environment\'s previous good template when the new one is empty', async () => {
        const w = world();
        const first = await buildEnvironmentTemplate(w.req, w.deps);
        expect(first).toMatchObject({ ok: true });
        const NEXT = 'c'.repeat(64);
        w.hosts.bake = { ...baked, fingerprint: NEXT };
        w.hosts.sealCounts = { bakeImagesKept: 0, bakeImagesWanted: 1 };
        const r = await buildEnvironmentTemplate({ ...w.req, fingerprint: NEXT }, w.deps);
        expect(r).toMatchObject({ ok: false, reason: 'template_empty' });
        expect(await w.store.readyName('org-kodus', 'env-shop', 'agent37-eu-perrun', BASE)).toBe(templateNameOf('org-kodus', 'env-shop', FP, BASE));
    });

    it.each([
        ['at least one image is kept', { bakeImagesKept: 1, bakeImagesWanted: 2 }, true],
        ['the catalog names none (a recipe that builds no image)', { bakeImagesKept: 0, bakeImagesWanted: 0 }, true],
        ['the cell does not say (an older cell or hub)', undefined, true],
        ['the cell says kept 0 and not how many it wanted', { bakeImagesKept: 0 }, false],
    ])('a setup that baked is promoted when %s', async (_why, counts, promoted) => {
        const w = world();
        w.hosts.bake = baked;
        w.hosts.sealCounts = counts;
        const r = await buildEnvironmentTemplate(w.req, w.deps);
        expect(r.ok).toBe(promoted);
    });

    it('does not apply the count to a setup that did not bake', async () => {
        const w = world();
        w.hosts.sealCounts = { bakeImagesKept: 0, bakeImagesWanted: 3 };
        expect(await buildEnvironmentTemplate(w.req, w.deps)).toMatchObject({ ok: true });
    });

    it('ends the build image_bake_failed (the platform\'s, not the setup\'s) with the cell\'s reason when it refuses the seal for a bake that ended with no image, saves nothing and raises an alarm', async () => {
        const w = world();
        const logs: Array<[string, Record<string, unknown>]> = [];
        w.hosts.bake = baked;
        w.hosts.seal = async () => {
            throw new Error('bake_failed_timeout');
        };
        const r = await buildEnvironmentTemplate(w.req, { ...w.deps, log: (m, f) => void logs.push([m, f]) });
        expect(r).toEqual({ ok: false, reason: 'image_bake_failed', cause: 'timeout', source: 'base' });
        expect(w.store.rows.map((x) => [x.state, x.failure])).toEqual([['failed', 'image_bake_failed:timeout']]);
        expect(w.provider.savedImages.size).toBe(0);
        expect(w.hosts.destroyed).toEqual(w.hosts.booted);
        expect(logs).toEqual([['template.bake_failed', expect.objectContaining({ environmentId: 'env-shop', reason: 'timeout', alarm: true })]]);
    });

    // prod, 2026-12-16: the row and template.built said only "bake_failed:error" and the host was deleted with the cell's log.
    it("keeps the cell's error text of the failed bake in the cause and the row", async () => {
        const w = world();
        const logs: Array<[string, Record<string, unknown>]> = [];
        w.hosts.bake = baked;
        w.hosts.seal = async () => {
            throw new BakeFailedError('bake_failed_error', 'build service api: RUN npm ci: exit status 1');
        };
        const r = await buildEnvironmentTemplate(w.req, { ...w.deps, log: (m, f) => void logs.push([m, f]) });
        expect(r).toEqual({ ok: false, reason: 'image_bake_failed', cause: 'error: build service api: RUN npm ci: exit status 1', source: 'base' });
        expect(w.store.rows.map((x) => [x.state, x.failure])).toEqual([['failed', 'image_bake_failed:error: build service api: RUN npm ci: exit status 1']]);
        expect(logs).toEqual([['template.bake_failed', expect.objectContaining({ reason: 'error', detail: 'build service api: RUN npm ci: exit status 1', alarm: true })]]);
    });
});

describe('a template build starts from the environment\'s previous ready template', () => {
    const OLD = 'b'.repeat(64);
    const oldName = templateNameOf('org-kodus', 'env-shop', OLD, BASE);
    /** The environment's first template is ready (built cold); the next build is for FP. */
    async function withOldTemplate() {
        const w = world();
        w.hosts.bake = { ok: true, fingerprint: OLD, ref: 'default_branch' };
        await buildEnvironmentTemplate({ ...w.req, fingerprint: OLD }, w.deps);
        w.hosts.bake = { ok: true, fingerprint: FP, ref: 'default_branch' };
        w.hosts.from.length = 0;
        w.hosts.events.length = 0;
        return w;
    }

    it('creates the setup host from that template, so the build cache and the image layers are already on its disk, and says so', async () => {
        const w = await withOldTemplate();
        const r = await buildEnvironmentTemplate(w.req, w.deps);
        expect(w.hosts.from).toEqual([oldName]);
        expect(r).toEqual({ ok: true, name: templateNameOf('org-kodus', 'env-shop', FP, BASE), reused: false, source: 'template' });
    });

    it('records the cell base revision the build started from, and starts from the base, not the previous template, once the base was rebuilt under the same name', async () => {
        const w = world();
        const get = w.provider.images.get.bind(w.provider.images);
        let rev = 'r1';
        w.provider.images.get = async (name) => {
            const i = await get(name);
            return name === BASE ? { name, state: 'ready', revision: rev } : i;
        };
        w.hosts.bake = { ok: true, fingerprint: OLD, ref: 'default_branch' };
        await buildEnvironmentTemplate({ ...w.req, fingerprint: OLD }, w.deps);
        expect(w.store.rows[0].baseRevision).toBe('r1');
        w.hosts.bake = { ok: true, fingerprint: FP, ref: 'default_branch' };
        w.hosts.from.length = 0;
        rev = 'r2';
        const r = await buildEnvironmentTemplate(w.req, w.deps);
        expect(w.hosts.from).toEqual([BASE]);
        expect(r).toMatchObject({ ok: true, source: 'base' });
        expect(w.store.rows.find((x) => x.fingerprint === FP)?.baseRevision).toBe('r2');
    });

    it('starts from the cell base when the environment has no ready template yet', async () => {
        const w = world();
        const r = await buildEnvironmentTemplate(w.req, w.deps);
        expect(w.hosts.from).toEqual([BASE]);
        expect(r).toMatchObject({ ok: true, source: 'base' });
    });

    it('starts from the cell base when the previous template holds the cell of another base: its disk would boot the old cell', async () => {
        const w = await withOldTemplate();
        const next = 'kodus-cell-r43-kit7';
        const r = await buildEnvironmentTemplate(w.req, { ...w.deps, cellBase: next });
        expect(w.hosts.from).toEqual([next]);
        expect(r).toMatchObject({ ok: true, source: 'base' });
    });

    it('starts from the cell base when the previous template is gone at the provider', async () => {
        const w = await withOldTemplate();
        w.provider.savedImages.delete(oldName);
        const r = await buildEnvironmentTemplate(w.req, w.deps);
        expect(w.hosts.from).toEqual([BASE]);
        expect(r).toMatchObject({ ok: true, source: 'base' });
    });

    it("deletes the previous template's snapshot only after the new one is ready and the setup host created from it is destroyed", async () => {
        const w = await withOldTemplate();
        const remove = w.provider.images.remove.bind(w.provider.images);
        w.provider.images.remove = async (name) => (w.hosts.events.push(`remove:${name}`), remove(name));
        const save = w.provider.images.save.bind(w.provider.images);
        w.provider.images.save = async (r) => (w.hosts.events.push(`save:${r.name}`), save(r));
        await buildEnvironmentTemplate(w.req, w.deps);
        expect(w.hosts.events).toEqual([`save:${templateNameOf('org-kodus', 'env-shop', FP, BASE)}`, 'destroy', `remove:${oldName}`]);
    });

    it('keeps the previous template, source snapshot included, when the build from it fails', async () => {
        const w = await withOldTemplate();
        w.hosts.bake = { ok: false, reason: 'bake_failed' };
        const r = await buildEnvironmentTemplate(w.req, w.deps);
        expect(r).toMatchObject({ ok: false, reason: 'bake_failed', source: 'template' });
        expect(w.provider.savedImages.has(oldName)).toBe(true);
        expect(await w.store.readyName('org-kodus', 'env-shop', 'agent37-eu-perrun', BASE)).toBe(oldName);
    });
    it('after a failed build that started from the template, the next attempt starts from the cell base: a bad template never blocks rebuilds', async () => {
        const w = await withOldTemplate();
        w.hosts.bake = { ok: false, reason: 'bake_failed' };
        expect(await buildEnvironmentTemplate(w.req, w.deps)).toMatchObject({ ok: false, source: 'template' });
        w.hosts.bake = { ok: true, fingerprint: FP, ref: 'default_branch' };
        const r = await buildEnvironmentTemplate(w.req, w.deps);
        expect(w.hosts.from).toEqual([oldName, BASE]);
        expect(r).toMatchObject({ ok: true, source: 'base' });
    });

    it('also for a build that failed on another fingerprint, and for every failure after the host was made', async () => {
        const w = await withOldTemplate();
        w.hosts.seal = async () => {
            throw new Error('seal exploded');
        };
        expect(await buildEnvironmentTemplate(w.req, w.deps)).toMatchObject({ ok: false, reason: 'build_error', source: 'template' });
        const other = 'c'.repeat(64);
        w.hosts.bake = { ok: true, fingerprint: other, ref: 'default_branch' };
        await buildEnvironmentTemplate({ ...w.req, fingerprint: other }, w.deps);
        expect(w.hosts.from).toEqual([oldName, BASE]);
    });

    it('after a failed build that started from the cell base, the next attempt may use the template again', async () => {
        const w = await withOldTemplate();
        // The template is unusable as a source once for this build only if a template-sourced build failed; a base failure says nothing about it.
        w.provider.savedImages.delete(oldName);
        w.hosts.bake = { ok: false, reason: 'bake_failed' };
        expect(await buildEnvironmentTemplate(w.req, w.deps)).toMatchObject({ ok: false, source: 'base' });
        w.provider.savedImages.set(oldName, { name: oldName, state: 'ready' });
        w.hosts.bake = { ok: true, fingerprint: FP, ref: 'default_branch' };
        await buildEnvironmentTemplate(w.req, w.deps);
        expect(w.hosts.from).toEqual([BASE, oldName]);
    });

    it('a template-sourced failure is forgotten once a later build succeeds', async () => {
        const w = await withOldTemplate();
        w.hosts.bake = { ok: false, reason: 'bake_failed' };
        await buildEnvironmentTemplate(w.req, w.deps);
        w.hosts.bake = { ok: true, fingerprint: FP, ref: 'default_branch' };
        await buildEnvironmentTemplate(w.req, w.deps);
        const third = 'd'.repeat(64);
        w.hosts.bake = { ok: true, fingerprint: third, ref: 'default_branch' };
        await buildEnvironmentTemplate({ ...w.req, fingerprint: third }, w.deps);
        expect(w.hosts.from).toEqual([oldName, BASE, templateNameOf('org-kodus', 'env-shop', FP, BASE)]);
    });
});

// docs/runtime/host-providers.md §8.2.2: a freshness rebuild of an unchanged key.
describe('the environment template step, rebuilding an unchanged key for freshness', () => {
    it('builds beside the ready template: it keeps serving while the rebuild runs, then the rebuild replaces it and the older snapshot is deleted', async () => {
        const w = world();
        w.hosts.bake = { ok: true, fingerprint: FP, ref: 'default_branch', sha: '1'.repeat(40) };
        await buildEnvironmentTemplate(w.req, w.deps);
        const first = templateNameOf('org-kodus', 'env-shop', FP, BASE);
        const refreshFp = 'f'.repeat(64);
        const second = templateNameOf('org-kodus', 'env-shop', refreshFp, BASE);
        let servedDuring: string | null = null;
        const waitForBake = w.hosts.waitForBake.bind(w.hosts);
        w.hosts.waitForBake = async () => {
            servedDuring = await w.store.readyName('org-kodus', 'env-shop', 'agent37-eu-perrun', BASE);
            return { ok: true, fingerprint: FP, ref: 'default_branch', sha: '2'.repeat(40) } as Awaited<ReturnType<typeof waitForBake>>;
        };
        const r = await buildEnvironmentTemplate({ ...w.req, fingerprint: refreshFp, inputKey: FP }, w.deps);
        expect(r).toMatchObject({ ok: true, name: second, reused: false });
        expect(servedDuring).toBe(first);
        expect(await w.store.readyName('org-kodus', 'env-shop', 'agent37-eu-perrun', BASE)).toBe(second);
        expect(w.provider.savedImages.get(first)).toBeUndefined();
        // The rebuild starts from the ready template, so its cache and images are on the disk.
        expect(w.hosts.from.at(-1)).toBe(first);
    });
    it("checks the bake against the key, not the rebuild's own fingerprint", async () => {
        const w = world();
        w.hosts.bake = { ok: true, fingerprint: 'b'.repeat(64), ref: 'default_branch' };
        const r = await buildEnvironmentTemplate({ ...w.req, fingerprint: 'f'.repeat(64), inputKey: FP }, w.deps);
        expect(r).toMatchObject({ ok: false, reason: 'fingerprint_mismatch' });
    });
    it('records the main commit the template setup booted when the template turns ready', async () => {
        const w = world();
        w.hosts.bake = { ok: true, fingerprint: FP, ref: 'default_branch', sha: '3'.repeat(40) };
        await buildEnvironmentTemplate(w.req, w.deps);
        expect(w.store.rows[0].mainSha).toBe('3'.repeat(40));
        expect(w.store.rows[0].inputKey).toBe(FP);
    });

    // dev 2026-11-28: the watchdog ended a build when the pool moved to a new cell base, but the build kept waiting for its bake
    // for 25 more minutes, holding the environment's one build slot, so the build on the new base waited for nothing.
    describe('a build the watchdog ended while it waited for its bake', () => {
        it('stops waiting at once, saves nothing, writes nothing on the row, and destroys its setup host', async () => {
            const w = world();
            w.hosts.waitForBake = () => new Promise<never>(() => undefined);
            let checks = 0;
            const deps = {
                ...w.deps,
                poll: {
                    ...w.deps.poll,
                    sleep: async () => {
                        // The watchdog ends the row on the second check.
                        if (++checks === 2) {
                            const [row] = await w.store.building();
                            await w.store.failStale(row, row.setupHostId, 'cell_base_changed');
                        }
                    },
                },
            };
            const r = await buildEnvironmentTemplate(w.req, deps);
            expect(r).toEqual({ ok: false, reason: 'superseded' });
            expect(w.hosts.sealed).toEqual([]);
            expect(w.provider.savedImages.size).toBe(0);
            expect(w.hosts.destroyed).toEqual(w.hosts.booted);
            expect(await w.store.lastFailure('org-kodus', 'env-shop', 'agent37-eu-perrun', BASE)).toBe('watchdog:cell_base_changed');
        });

        it("never fails a row another build took over: that row is the other build's", async () => {
            const w = world();
            await w.store.begin({ organizationId: 'org-kodus', environmentId: 'env-shop', poolId: 'agent37-eu-perrun', fingerprint: FP, name: 'n', cellBase: BASE, setupHostId: 'tpl-new' });
            await w.store.fail({ organizationId: 'org-kodus', environmentId: 'env-shop', poolId: 'agent37-eu-perrun', fingerprint: FP }, 'bake_failed', 'tpl-old');
            expect(await w.store.stillBuilding({ organizationId: 'org-kodus', environmentId: 'env-shop', poolId: 'agent37-eu-perrun', fingerprint: FP }, 'tpl-new')).toBe(true);
        });
    });
});


// docs/runtime/host-providers.md §8.2.4: an environment's own default-branch setup ran on a per-run host; once it ended active the
// build adopts that host instead of booting a second one: no boot, no second setup, then the same bake check, seal and save.
describe('a build that adopts the host the environment setup ran on', () => {
    async function adoptWorld() {
        const w = world();
        // The per-run host the setup ran on: the provider made it before the build knew about it.
        const host = await w.provider.create({ hostId: 'ph-1', clientToken: 'ph-1', cls: pool.hostClass, from: BASE, bootstrap: { hubUrl: 'h', hubCa: 'c', token: 't' }, tags: { installation: 'it', pool: 'agent37-eu-perrun', host: 'ph-1' }, saveable: true });
        const adopted = new FakeSetupHosts(w.provider);
        adopted.store = w.store;
        const deps = { ...w.deps, adoptedHosts: adopted };
        const req = { ...w.req, adopt: { hostId: 'ph-1', providerId: host.providerId, source: 'base' as const, setupKey: 'env-shop:k' } };
        return { ...w, adopted, deps, req, providerId: host.providerId };
    }
    const name = templateNameOf('org-kodus', 'env-shop', FP, BASE);

    it('boots nothing: the bake is read from, the seal asked of and the snapshot saved from the adopted host, and the row names it as its setup host', async () => {
        const w = await adoptWorld();
        const r = await buildEnvironmentTemplate(w.req, w.deps);
        expect(r).toEqual({ ok: true, name, reused: false, source: 'base' });
        expect(w.hosts.booted).toEqual([]);
        expect(w.adopted.booted).toEqual([]);
        expect(w.adopted.sealed).toEqual(['ph-1']);
        expect(w.provider.savedImages.get(name)?.state).toBe('ready');
        expect(await w.store.readyName('org-kodus', 'env-shop', 'agent37-eu-perrun', BASE)).toBe(name);
        expect(w.store.rows[0].setupHostId).toBe('ph-1');
    });

    it("never destroys the host: it belongs to the per-run workflow, which tears it down once the row is no longer building", async () => {
        const w = await adoptWorld();
        await buildEnvironmentTemplate(w.req, w.deps);
        const failing = await adoptWorld();
        failing.adopted.bake = { ok: false, reason: 'bake_failed' };
        await buildEnvironmentTemplate(failing.req, failing.deps);
        for (const x of [w, failing]) {
            expect(x.hosts.destroyed).toEqual([]);
            expect(x.adopted.destroyed).toEqual([]);
            expect(x.provider.hosts.get(x.providerId)?.state).not.toBe('gone');
        }
    });

    it('tells the caller whether its row was written, so a host is held only for a build that exists', async () => {
        const w = await adoptWorld();
        const began: Array<boolean | undefined> = [];
        await buildEnvironmentTemplate({ ...w.req, begun: (b?: boolean) => void began.push(b) }, w.deps);
        // The same fingerprint again while a row is building: refused, and said so.
        const other = await adoptWorld();
        await other.store.begin({ organizationId: 'org-kodus', environmentId: 'env-shop', poolId: 'agent37-eu-perrun', fingerprint: FP, name, cellBase: BASE, setupHostId: 'tpl-other' });
        const refused: Array<boolean | undefined> = [];
        const r = await buildEnvironmentTemplate({ ...other.req, begun: (b?: boolean) => void refused.push(b) }, other.deps);
        expect(began).toEqual([true]);
        expect(refused).toEqual([false]);
        expect(r).toEqual({ ok: false, reason: 'already_building' });
    });

    it('keeps the bake rules: another branch or another key saves nothing, and a failed setup leaves no template and a failure the next pass reads', async () => {
        for (const bake of [{ ok: true as const, fingerprint: FP, ref: 'pull_request' as unknown as 'default_branch' }, { ok: true as const, fingerprint: 'c'.repeat(64), ref: 'default_branch' as const }, { ok: false as const, reason: 'bake_failed' }]) {
            const w = await adoptWorld();
            w.adopted.bake = bake;
            const r = await buildEnvironmentTemplate(w.req, w.deps);
            expect(r.ok).toBe(false);
            expect(w.adopted.sealed).toEqual([]);
            expect(w.provider.savedImages.size).toBe(0);
            expect(await w.store.readyName('org-kodus', 'env-shop', 'agent37-eu-perrun', BASE)).toBeNull();
            expect(w.store.rows[0].state).toBe('failed');
        }
    });

    it('keeps admission: an org the pool does not admit is refused before anything is read from the host', async () => {
        const w = await adoptWorld();
        expect(await buildEnvironmentTemplate({ ...w.req, organizationId: 'org-acme' }, w.deps)).toEqual({ ok: false, reason: 'org_not_admitted' });
        expect(w.adopted.sealed).toEqual([]);
        expect(w.store.rows).toEqual([]);
    });

    it('waits for the seal like any build (a bake still exporting is the seal port\'s to wait for) and keeps the empty-template refusal', async () => {
        const w = await adoptWorld();
        w.adopted.bake = { ok: true, baked: true, fingerprint: FP, ref: 'default_branch' };
        w.adopted.sealCounts = { bakeImagesKept: 0, bakeImagesWanted: 3 };
        const r = await buildEnvironmentTemplate(w.req, w.deps);
        expect(r).toEqual({ ok: false, reason: 'template_empty', cause: 'wanted_3', source: 'base' });
        expect(w.adopted.sealed).toEqual(['ph-1']);
        expect(w.provider.savedImages.size).toBe(0);
    });

    it('leaves the replaced snapshot for the stranded pass: the adopted host was made from it and is still running', async () => {
        const w = await adoptWorld();
        const old = 'b'.repeat(64);
        w.adopted.bake = { ok: true, fingerprint: old, ref: 'default_branch' };
        await buildEnvironmentTemplate({ ...w.req, fingerprint: old }, w.deps);
        w.adopted.bake = { ok: true, fingerprint: FP, ref: 'default_branch' };
        await buildEnvironmentTemplate({ ...w.req, adopt: { ...w.req.adopt, hostId: 'ph-2' } }, w.deps);
        const oldName = templateNameOf('org-kodus', 'env-shop', old, BASE);
        expect(w.store.rows.find((t) => t.fingerprint === old)?.state).toBe('replaced');
        expect(w.provider.savedImages.has(oldName)).toBe(true);
        expect(w.store.rows.find((t) => t.fingerprint === old)?.gone).toBeFalsy();
        // Never a kept host, whatever the pool asks.
        expect(await w.store.strandedSnapshots(5)).toEqual([]);
    });

    it('a template of this key already ready is reused with nothing read from the host', async () => {
        const w = await adoptWorld();
        await buildEnvironmentTemplate(w.req, w.deps);
        expect(await buildEnvironmentTemplate({ ...w.req, adopt: { ...w.req.adopt, hostId: 'ph-9' } }, w.deps)).toEqual({ ok: true, name, reused: true });
        expect(w.adopted.sealed).toEqual(['ph-1']);
    });
});
