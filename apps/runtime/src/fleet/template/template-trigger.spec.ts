import { parseHostPool } from '@libs/runtime/fleet/pool';
import type { EnvironmentSetupRecord } from '@libs/runtime/run';

import { InMemoryTemplateStore } from '../testing';
import { readFileSync } from 'fs';
import { join } from 'path';

import { HARD_EXPIRY_MINUTES } from '@libs/runtime/environment';

import { bakeFingerprintOf } from './bake-probe';
import { ENVIRONMENT_KEY_MARGIN_MS, environmentKeyBoundMs, RequestingSetupHost, TemplateBuildTrigger, TriggeringTemplateResolver } from './template-trigger';

const FP = 'c'.repeat(64);
const pool = parseHostPool({ kind: 'HostPool', name: 'agent37-perrun', scope: 'kodus', provider: 'agent37', lifecycle: 'perRun', hostClass: { kind: 'HostClass', name: 'c', provider: 'agent37', agent37: { size: '4x16' } } });
const record = (over: Partial<EnvironmentSetupRecord> = {}) => ({ environmentId: 'env-1', organizationId: 'org-1', repositoryId: 'r', key: 'k', state: 'active', steps: [], blockers: [], refSource: 'default_branch', bakeRefsDigest: FP, ...over }) as EnvironmentSetupRecord;
const demand = { organizationId: 'org-1', environmentId: 'env-1', poolId: 'p', provider: 'agent37' };

function world(rec: EnvironmentSetupRecord | null = record()) {
    const store = new InMemoryTemplateStore();
    const builds: any[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const trigger = new TemplateBuildTrigger({
        store,
        environmentSetups: { get: async () => rec },
        poolOf: async (poolId) => ({ poolId, pool }),
        imagePoolsOf: async () => [{ poolId: 'p', pool }],
        build: async (req) => {
            builds.push(req);
            // The real build writes the `building` row, then tells the trigger (build-template.ts).
            req.begun?.();
            await gate;
            return { ok: true, name: 'n', reused: false };
        },
    });
    return { store, builds, trigger, release };
}

// docs/runtime/e2e-suites.md section 2.1: when a template turns ready, the environment's main commit gets a baseline
// suite run. The fleet only records the request (it holds no repository credentials); the product issues the command.
describe('when a template turns ready', () => {
    const recipeOf = (suite: string): Partial<EnvironmentSetupRecord> => ({ recipe: { path: '.kodus/workspace.yaml', sha: 'd'.repeat(40), state: 'found', content: `version: 1\n${suite}` } });
    const SUITE = 'suite:\n  runner: cypress\n  command: npx cypress run --spec "{specs}"\n  specs: "cypress/e2e/**/*.cy.ts"\n';
    const withSuite = (over: Partial<EnvironmentSetupRecord> = {}) => record({ sha: 'd'.repeat(40), repositoryId: 'repo-9', ...recipeOf(SUITE), ...over });
    function readyWorld(result: { ok: true; name: string; reused: boolean } | { ok: false; reason: 'bake_failed' }, rec: EnvironmentSetupRecord = withSuite()) {
        const asked: any[] = [];
        let fail = false;
        const logs: string[] = [];
        const trigger = new TemplateBuildTrigger({
            store: new InMemoryTemplateStore(),
            environmentSetups: { get: async () => rec },
            poolOf: async (poolId) => ({ poolId, pool }),
            imagePoolsOf: async () => [{ poolId: 'p', pool }],
            build: async () => result as any,
            baselines: { request: async (r) => (fail ? Promise.reject(new Error('db down')) : void asked.push(r)) },
            log: (m) => void logs.push(m),
        });
        return { asked, trigger, logs, breakStore: () => (fail = true) };
    }
    const settle = () => new Promise((r) => setImmediate(r));

    it("asks for a baseline of the environment's main commit, of the fingerprint the template holds", async () => {
        const w = readyWorld({ ok: true, name: 'n', reused: false });
        await w.trigger.onSetupFinished(withSuite());
        await settle();
        expect(w.asked).toEqual([{ organizationId: 'org-1', environmentId: 'env-1', repositoryId: 'repo-9', mainSha: 'd'.repeat(40), fingerprint: FP }]);
    });

    it('asks for nothing when the template was already there, or the build failed', async () => {
        const reused = readyWorld({ ok: true, name: 'n', reused: true });
        await reused.trigger.onSetupFinished(record());
        const failed = readyWorld({ ok: false, reason: 'bake_failed' });
        await failed.trigger.onSetupFinished(record());
        await settle();
        expect([...reused.asked, ...failed.asked]).toEqual([]);
    });

    it('never lets a request that could not be recorded undo the template, and says so', async () => {
        const w = readyWorld({ ok: true, name: 'n', reused: false });
        w.breakStore();
        await w.trigger.onSetupFinished(withSuite());
        await settle();
        expect(w.logs).toContain('template.baseline_request_failed');
    });

    it('asks for nothing when the setup does not name the main commit', async () => {
        const w = readyWorld({ ok: true, name: 'n', reused: false }, withSuite({ sha: undefined }));
        await w.trigger.onSetupFinished(withSuite());
        await settle();
        expect(w.asked).toEqual([]);
    });

    it('asks for nothing for an environment whose recipe declares no suite, or one that turned its baseline off', async () => {
        const none = readyWorld({ ok: true, name: 'n', reused: false }, withSuite({ recipe: { path: 'p', sha: 'd'.repeat(40), state: 'found', content: 'version: 1\n' } }));
        await none.trigger.onSetupFinished(withSuite());
        const off = readyWorld({ ok: true, name: 'n', reused: false }, withSuite(recipeOf(`${SUITE}  baseline: false\n`)));
        await off.trigger.onSetupFinished(withSuite());
        const broken = readyWorld({ ok: true, name: 'n', reused: false }, withSuite(recipeOf('suite: {')));
        await broken.trigger.onSetupFinished(withSuite());
        await settle();
        expect([...none.asked, ...off.asked, ...broken.asked]).toEqual([]);
    });
});

describe('when an environment template is built', () => {
    it('starts one build, without waiting for it, when a Run has demand and the environment has no ready template', async () => {
        const w = world();
        await w.trigger.onDemand(demand);
        expect(w.builds).toEqual([expect.objectContaining({ organizationId: 'org-1', environmentId: 'env-1', poolId: 'p', fingerprint: FP })]);
        w.release();
    });
    it('returns from a Run demand only once the build wrote its row, not when the build ends', async () => {
        const order: string[] = [];
        let release!: () => void;
        const gate = new Promise<void>((r) => (release = r));
        const trigger = new TemplateBuildTrigger({
            store: new InMemoryTemplateStore(),
            environmentSetups: { get: async () => record() },
            poolOf: async (poolId) => ({ poolId, pool }),
            imagePoolsOf: async () => [],
            build: async (req) => {
                await new Promise((r) => setImmediate(r));
                order.push('row');
                req.begun?.();
                await gate;
                order.push('end');
                return { ok: true, name: 'n', reused: false };
            },
        });
        await trigger.onDemand(demand);
        expect(order).toEqual(['row']);
        release();
    });
    it('does not hold a Run demand for a build that ends without a row (refused before it began)', async () => {
        const trigger = new TemplateBuildTrigger({
            store: new InMemoryTemplateStore(),
            environmentSetups: { get: async () => record() },
            poolOf: async (poolId) => ({ poolId, pool }),
            imagePoolsOf: async () => [],
            build: async () => ({ ok: false, reason: 'org_not_admitted' }),
        });
        await trigger.onDemand(demand);
        expect(trigger.heldKeys()).toBe(0);
    });
    it('starts a build when the ready template was built from a cell base the pool no longer names', async () => {
        const w = world();
        await w.store.begin({ organizationId: 'org-1', environmentId: 'env-1', poolId: 'p', fingerprint: FP, name: 'n-old', cellBase: 'kodus-cell-v9' });
        await w.store.promote({ organizationId: 'org-1', environmentId: 'env-1', poolId: 'p', fingerprint: FP });
        await w.trigger.onDemand(demand);
        expect(w.builds).toEqual([expect.objectContaining({ environmentId: 'env-1', fingerprint: FP })]);
        w.release();
    });
    it('starts at most one build per environment at a time', async () => {
        const w = world();
        await w.trigger.onDemand(demand);
        await w.trigger.onDemand(demand);
        await w.trigger.onSetupFinished(record());
        expect(w.builds).toHaveLength(1);
        w.release();
    });
    it('builds nothing when the template is ready, the environment is unknown, or the setup is not an active default-branch one', async () => {
        const ready = world();
        await ready.store.begin({ organizationId: 'org-1', environmentId: 'env-1', poolId: 'p', fingerprint: FP, name: 'n', cellBase: '' });
        await ready.store.promote({ organizationId: 'org-1', environmentId: 'env-1', poolId: 'p', fingerprint: FP });
        await ready.trigger.onDemand(demand);
        await ready.trigger.onSetupFinished(record());
        await world().trigger.onDemand({ ...demand, environmentId: null });
        const blocked = world(record({ state: 'blocked' }));
        await blocked.trigger.onDemand(demand);
        const override = world(record({ refSource: 'dev_override' }));
        await override.trigger.onSetupFinished(record({ refSource: 'dev_override' }));
        expect([ready.builds, blocked.builds, override.builds].flat()).toEqual([]);
    });
    it('starts a build when an environment setup finishes on the default branch with a fingerprint no template holds', async () => {
        const w = world();
        await w.trigger.onSetupFinished(record());
        expect(w.builds).toHaveLength(1);
        w.release();
    });
    it('lets the Run boot from the cell base while the build starts, and never throws into it', async () => {
        const w = world();
        const resolver = new TriggeringTemplateResolver({ resolve: async () => null }, w.trigger);
        expect(await resolver.resolve(demand)).toBeNull();
        // No wait: the resolver returned only after the build's row was written, so the host step's next look at the build sees it.
        expect(w.builds).toHaveLength(1);
        w.release();
    });
    it('says in template.built whether the build started from the previous template or from the cell base', async () => {
        const logs: Array<[string, Record<string, unknown>]> = [];
        const trigger = new TemplateBuildTrigger({
            store: new InMemoryTemplateStore(),
            environmentSetups: { get: async () => record() },
            poolOf: async (poolId) => ({ poolId, pool }),
            imagePoolsOf: async () => [{ poolId: 'p', pool }],
            build: async () => ({ ok: true, name: 'n', reused: false, source: 'template' }),
            log: (m, f) => void logs.push([m, f]),
        });
        await trigger.onSetupFinished(record());
        await new Promise((r) => setImmediate(r));
        expect(logs.find(([m]) => m === 'template.built')?.[1]).toMatchObject({ ok: true, source: 'template' });
    });
    it('asks the setup request path for the environment bound to its template once the setup host is booted', async () => {
        const calls: string[] = [];
        const host = new RequestingSetupHost(
            { boot: async () => (calls.push('boot'), { providerId: 'pid', source: 'base' as const }), waitForBake: async () => ({ ok: false, reason: 'x' }), seal: async () => undefined, destroy: async () => undefined },
            { request: async (r) => void calls.push(`${r.boundKey}|${r.key}`) },
        );
        await host.boot({ hostId: 'tpl-1', organizationId: 'org-1', environmentId: 'env-1', poolId: 'p', fingerprint: FP, base: 'b' });
        expect(calls).toEqual(['boot', 'template:org-1/env-1|template:org-1/env-1:tpl-1']);
    });
});

describe('a freshness rebuild (host-providers.md §8.2.2)', () => {
    it('builds the unchanged key under a fingerprint of its own and tells the build which key its bake must report', async () => {
        const w = world();
        await w.store.begin({ organizationId: 'org-1', environmentId: 'env-1', poolId: 'p', fingerprint: FP, name: 'n', cellBase: '' });
        await w.store.promote({ organizationId: 'org-1', environmentId: 'env-1', poolId: 'p', fingerprint: FP });
        await w.trigger.onSetupFinished(record(), { refresh: 'max_age' });
        expect(w.builds).toHaveLength(1);
        expect(w.builds[0].inputKey).toBe(FP);
        expect(w.builds[0].fingerprint).toMatch(/^[0-9a-f]{64}$/);
        expect(w.builds[0].fingerprint).not.toBe(FP);
        w.release();
    });
    it('builds a new key under the key itself, with no separate input key', async () => {
        const w = world();
        await w.trigger.onSetupFinished(record());
        expect(w.builds).toHaveLength(1);
        expect(w.builds[0].fingerprint).toBe(FP);
        expect(w.builds[0].inputKey).toBeUndefined();
        w.release();
    });
});

// docs/runtime/e2e-suites.md §2.1: "main baseline once per main commit" must survive a template that is kept across main commits.
describe('a main commit whose template is kept', () => {
    const SUITE = 'suite:\n  runner: cypress\n  command: npx cypress run --spec "{specs}"\n  specs: "cypress/e2e/**/*.cy.ts"\n';
    const rec = (over: Partial<EnvironmentSetupRecord> = {}) =>
        record({ sha: 'e'.repeat(40), repositoryId: 'repo-9', recipe: { path: '.kodus/workspace.yaml', sha: 'e'.repeat(40), state: 'found', content: `version: 1\n${SUITE}` }, ...over });
    async function keptWorld(ready: boolean) {
        const asked: any[] = [];
        const store = new InMemoryTemplateStore();
        if (ready) {
            const row = { organizationId: 'org-1', environmentId: 'env-1', poolId: 'p', fingerprint: FP, name: 'n', cellBase: '' };
            await store.begin(row);
            await store.promote(row, 'a'.repeat(40));
        }
        const trigger = new TemplateBuildTrigger({
            store,
            environmentSetups: { get: async () => null },
            poolOf: async (poolId) => ({ poolId, pool }),
            imagePoolsOf: async () => [{ poolId: 'p', pool }],
            build: async () => ({ ok: true, name: 'n', reused: true }),
            baselines: { request: async (r) => void asked.push(r) },
        });
        return { asked, trigger };
    }
    it("asks for the baseline of the new main commit, under the template's key, while a ready template exists", async () => {
        const w = await keptWorld(true);
        await w.trigger.onMainKept(rec());
        expect(w.asked).toEqual([{ organizationId: 'org-1', environmentId: 'env-1', repositoryId: 'repo-9', mainSha: 'e'.repeat(40), fingerprint: FP }]);
    });
    it('asks for nothing while the environment has no ready template: the shards would have nothing to start from', async () => {
        const w = await keptWorld(false);
        await w.trigger.onMainKept(rec());
        expect(w.asked).toEqual([]);
    });
    it('asks for nothing when the recipe declares no suite, or the setup has no commit', async () => {
        const w = await keptWorld(true);
        await w.trigger.onMainKept(rec({ recipe: { path: '.kodus/workspace.yaml', sha: 'e'.repeat(40), state: 'found', content: 'version: 1\n' } }));
        await w.trigger.onMainKept(rec({ sha: undefined }));
        expect(w.asked).toEqual([]);
    });
});


// The environment key: taken in the tick of the decision, released on every outcome, bounded for a build that never settles.
describe('the environment key of a build', () => {
    const ROW = { organizationId: 'org-1', environmentId: 'env-1', poolId: 'p', fingerprint: FP };
    const flush = async () => {
        for (let i = 0; i < 20; i++) await Promise.resolve();
    };
    const slow = <T>(v: T) => new Promise<T>((r) => setTimeout(() => r(v), 1_000));
    type Build = (req: any) => Promise<any>;
    function keyWorld(build: Build, over: { get?: () => Promise<EnvironmentSetupRecord | null>; rec?: EnvironmentSetupRecord } = {}) {
        const store = new InMemoryTemplateStore();
        const logs: string[] = [];
        const builds: any[] = [];
        const trigger = new TemplateBuildTrigger({
            store,
            environmentSetups: { get: over.get ?? (async () => over.rec ?? record()) },
            poolOf: async (poolId) => ({ poolId, pool }),
            imagePoolsOf: async () => [{ poolId: 'p', pool }],
            build: (req) => (builds.push(req), req.begun?.(), build(req)),
            log: (m) => void logs.push(m),
        });
        return { store, trigger, logs, builds };
    }
    beforeEach(() => jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] }));
    afterEach(() => jest.useRealTimers());

    it('starts exactly one build for two concurrent demands even when the reads are slow, and a second environment of the org builds on its own', async () => {
        const builds: any[] = [];
        const store = new InMemoryTemplateStore();
        const find = store.find.bind(store);
        store.find = async (...a: Parameters<typeof find>) => slow(await find(...a));
        const trigger = new TemplateBuildTrigger({
            store,
            environmentSetups: { get: (id) => slow(record({ environmentId: id })) },
            poolOf: async (poolId) => ({ poolId, pool }),
            imagePoolsOf: async () => [{ poolId: 'p', pool }],
            build: (req) => (builds.push(req), req.begun?.(), new Promise(() => undefined)),
        });
        const all = Promise.all([trigger.onDemand(demand), trigger.onDemand(demand), trigger.onDemand({ ...demand, environmentId: 'env-2' })]);
        await jest.advanceTimersByTimeAsync(5_000);
        await all;
        expect(builds.map((b) => b.environmentId).sort()).toEqual(['env-1', 'env-2']);
        expect(trigger.heldKeys()).toBe(2);
    });

    const outcomes: Array<[string, Build, Partial<Parameters<typeof keyWorld>[1]>?]> = [
        ['build ok', async () => ({ ok: true, name: 'n', reused: false })],
        ['build ok:false', async () => ({ ok: false, reason: 'bake_failed' })],
        ['build throws synchronously', (() => { throw new Error('boom'); }) as Build],
        ['build rejects', async () => Promise.reject(new Error('boom'))],
        ['build returns superseded', async () => ({ ok: false, reason: 'superseded' })],
        ['nothing to build after the reads', async () => ({ ok: true, name: 'n', reused: false }), { rec: record({ state: 'blocked' }) }],
        ['the setup lookup rejects', async () => ({ ok: true, name: 'n', reused: false }), { get: async () => Promise.reject(new Error('db down')) }],
    ];
    for (const [name, build, over] of outcomes)
    it(`holds no key after ${name}, and a fresh demand starts a new build`, async () => {
        const w = keyWorld(build, over as any);
        await w.trigger.onDemand(demand);
        await flush();
        expect(w.trigger.heldKeys()).toBe(0);
        const before = w.builds.length;
        await w.trigger.onDemand(demand);
        await flush();
        if (!over) expect(w.builds.length).toBe(before + 1);
        expect(w.trigger.heldKeys()).toBe(0);
    });
    it('holds no key after an onSetupFinished refresh settles', async () => {
        const w = keyWorld(async () => ({ ok: true, name: 'n', reused: false }));
        await w.trigger.onSetupFinished(record(), { refresh: 'max_age' });
        await flush();
        expect(w.builds).toHaveLength(1);
        expect(w.trigger.heldKeys()).toBe(0);
    });
    it('does not block a later setup-finished event after a build that returned ok:false', async () => {
        const w = keyWorld(async () => ({ ok: false, reason: 'bake_failed' }));
        await w.trigger.onDemand(demand);
        await flush();
        await w.trigger.onSetupFinished(record());
        await flush();
        expect(w.builds).toHaveLength(2);
    });

    describe('a build that never settles', () => {
        function hung() {
            const resolvers: Array<(r: any) => void> = [];
            const w = keyWorld(() => new Promise((r) => resolvers.push(r)));
            return { ...w, resolvers };
        }
        it('frees the key after HARD_EXPIRY_MINUTES.setup plus the margin, says so, and lets a new demand build', async () => {
            const w = hung();
            await w.trigger.onDemand(demand);
            await flush();
            expect(w.trigger.heldKeys()).toBe(1);
            await jest.advanceTimersByTimeAsync(HARD_EXPIRY_MINUTES.setup * 60_000 + ENVIRONMENT_KEY_MARGIN_MS - 1_000);
            expect(w.trigger.heldKeys()).toBe(1);
            await w.trigger.onDemand(demand);
            expect(w.builds).toHaveLength(1);
            await jest.advanceTimersByTimeAsync(2_000);
            expect(w.trigger.heldKeys()).toBe(0);
            expect(w.logs).toContain('template.key_expired');
            await w.trigger.onDemand(demand);
            await flush();
            expect(w.builds).toHaveLength(2);
        });
        it('does not let the hung build free its successor key when it finally settles', async () => {
            const w = hung();
            await w.trigger.onDemand(demand);
            await flush();
            await jest.advanceTimersByTimeAsync(environmentKeyBoundMs() + 1);
            await w.trigger.onDemand(demand);
            await flush();
            expect(w.trigger.heldKeys()).toBe(1);
            w.resolvers[0]({ ok: false, reason: 'superseded' });
            await flush();
            expect(w.trigger.heldKeys()).toBe(1);
            w.resolvers[1]({ ok: false, reason: 'superseded' });
            await flush();
            expect(w.trigger.heldKeys()).toBe(0);
        });
        it('arms an unref-ed timer that a settled build clears', async () => {
            const w = keyWorld(async () => ({ ok: true, name: 'n', reused: false }));
            await w.trigger.onDemand(demand);
            await flush();
            expect(jest.getTimerCount()).toBe(0);
        });
    });

    // The row's own guards, with the in-process key already released: what a takeover relies on.
    describe('the template row guards', () => {
        /** A build as buildEnvironmentTemplate does it: begin the row naming its host, wait, then write only when the row is still its own. */
        function rowBuild(store: InMemoryTemplateStore, hostId: string, gate: Promise<void>, wrote: string[]): Build {
            return async (req) => {
                const key = { organizationId: req.organizationId, environmentId: req.environmentId, poolId: req.poolId, fingerprint: req.fingerprint };
                const began = await store.begin({ ...key, name: `n-${hostId}`, cellBase: '', setupHostId: hostId });
                req.begun?.();
                if (!began) return { ok: false, reason: 'already_building' };
                await gate;
                if (!(await store.stillBuilding(key, hostId))) return { ok: false, reason: 'superseded' };
                await store.promote(key);
                wrote.push(hostId);
                return { ok: true, name: `n-${hostId}`, reused: false };
            };
        }
        it('markBuilding still blocks a duplicate build of the same fingerprint when the key was released', async () => {
            const store = new InMemoryTemplateStore();
            const wrote: string[] = [];
            const results: any[] = [];
            let open!: () => void;
            const gate = new Promise<void>((r) => (open = r));
            let n = 0;
            const trigger = new TemplateBuildTrigger({
                store,
                environmentSetups: { get: async () => record() },
                poolOf: async (poolId) => ({ poolId, pool }),
                imagePoolsOf: async () => [{ poolId: 'p', pool }],
                build: async (req) => {
                    const r = await rowBuild(store, `h${n++}`, gate, wrote)(req);
                    results.push(r);
                    return r;
                },
            });
            await trigger.onDemand(demand);
            await flush();
            await jest.advanceTimersByTimeAsync(environmentKeyBoundMs() + 1);
            expect(trigger.heldKeys()).toBe(0);
            await trigger.onDemand(demand);
            await flush();
            // The building row stops the second demand before any build (TemplateStore.holds); `begin` still refuses a
            // replica that read the row before the first build wrote it.
            expect(results).toEqual([]);
            open();
            await flush();
            expect(wrote).toEqual(['h0']);
        });
        it('2026-11-28: a build whose row the watchdog ended stops, writes nothing, and frees the key at once', async () => {
            const store = new InMemoryTemplateStore();
            const wrote: string[] = [];
            let open!: () => void;
            const gate = new Promise<void>((r) => (open = r));
            const trigger = new TemplateBuildTrigger({
                store,
                environmentSetups: { get: async () => record() },
                poolOf: async (poolId) => ({ poolId, pool }),
                imagePoolsOf: async () => [{ poolId: 'p', pool }],
                build: rowBuild(store, 'old', gate, wrote),
            });
            await trigger.onDemand(demand);
            await flush();
            expect(await store.failStale(ROW, 'old', 'idle')).toBe(true);
            open();
            await flush();
            expect(wrote).toEqual([]);
            expect(trigger.heldKeys()).toBe(0);
            // The next demand is not blocked for 25 minutes: a fresh build takes the failed row.
            const second: string[] = [];
            const t2 = new TemplateBuildTrigger({
                store,
                environmentSetups: { get: async () => record() },
                poolOf: async (poolId) => ({ poolId, pool }),
                imagePoolsOf: async () => [{ poolId: 'p', pool }],
                build: rowBuild(store, 'new', Promise.resolve(), second),
            });
            await t2.onDemand(demand);
            await flush();
            expect(second).toEqual(['new']);
        });
        it('a hung build that settles after a takeover does not overwrite the new build row', async () => {
            const store = new InMemoryTemplateStore();
            const wrote: string[] = [];
            let openOld!: () => void;
            const gateOld = new Promise<void>((r) => (openOld = r));
            let n = 0;
            const gates = [gateOld, Promise.resolve()];
            const trigger = new TemplateBuildTrigger({
                store,
                environmentSetups: { get: async () => record() },
                poolOf: async (poolId) => ({ poolId, pool }),
                imagePoolsOf: async () => [{ poolId: 'p', pool }],
                build: (req) => rowBuild(store, n === 0 ? 'old' : 'new', gates[n++], wrote)(req),
            });
            await trigger.onDemand(demand);
            await flush();
            await jest.advanceTimersByTimeAsync(environmentKeyBoundMs() + 1);
            await store.failStale(ROW, 'old', 'idle'); // the watchdog fails the row; the new build takes it
            await trigger.onDemand(demand);
            await flush();
            expect(wrote).toEqual(['new']);
            openOld();
            await flush();
            expect(wrote).toEqual(['new']);
            expect(store.rows[0]).toMatchObject({ state: 'ready', name: 'n-new' });
        });
    });

    it('declares no numeric ceiling of its own: the bound reads HARD_EXPIRY_MINUTES.setup', () => {
        const src = readFileSync(join(__dirname, 'template-trigger.ts'), 'utf8').replace(/\/\/.*$/gm, '');
        expect(src).toMatch(/HARD_EXPIRY_MINUTES\.setup/);
        expect(src).not.toMatch(/\b(75|45|60|105)\b/);
        expect(environmentKeyBoundMs()).toBe(HARD_EXPIRY_MINUTES.setup * 60_000 + ENVIRONMENT_KEY_MARGIN_MS);
    });
});

// A Run on an environment with no ready template asks for its build. When that build keeps failing (a broken bake, or the
// provider's account out of credit), every Run used to pay a new setup host for the same failure: the rebuild pass backed off,
// the demand path did not.
describe("a Run's demand for an environment whose template build failed lately", () => {
    beforeEach(() => jest.useFakeTimers({ now: new Date('2026-11-30T12:00:00Z'), doNotFake: ['setImmediate', 'nextTick'] }));
    afterEach(() => jest.useRealTimers());

    async function failedWorld(failure: string) {
        const store = new InMemoryTemplateStore();
        const fingerprint = bakeFingerprintOf(record())!;
        const key = { organizationId: 'org-1', environmentId: 'env-1', poolId: 'p', fingerprint };
        await store.begin({ ...key, name: 'n', cellBase: '' });
        await store.fail(key, failure);
        const builds: unknown[] = [];
        const logs: string[] = [];
        const trigger = new TemplateBuildTrigger({
            store,
            environmentSetups: { get: async () => record() },
            poolOf: async (poolId) => ({ poolId, pool }),
            imagePoolsOf: async () => [{ poolId: 'p', pool }],
            build: async (req) => (builds.push(req), { ok: false, reason: 'bake_failed' }),
            log: (m) => void logs.push(m),
        });
        const demandNow = async () => {
            await trigger.onDemand(demand);
            await jest.advanceTimersByTimeAsync(0);
        };
        return { builds, logs, demandNow };
    }

    it('starts no build for 30 minutes after a failed one, says so, and builds again after that', async () => {
        const w = await failedWorld('bake_failed');
        await w.demandNow();
        jest.setSystemTime(new Date('2026-11-30T12:29:00Z'));
        await w.demandNow();
        expect(w.builds).toHaveLength(0);
        expect(w.logs).toContain('template.held');
        jest.setSystemTime(new Date('2026-11-30T12:31:00Z'));
        await w.demandNow();
        expect(w.builds).toHaveLength(1);
    });

    it("waits 2 hours, not 30 minutes, after the provider's account refused the build", async () => {
        const w = await failedWorld('provider_blocked:credit_required');
        jest.setSystemTime(new Date('2026-11-30T13:59:00Z'));
        await w.demandNow();
        expect(w.builds).toHaveLength(0);
        jest.setSystemTime(new Date('2026-11-30T14:01:00Z'));
        await w.demandNow();
        expect(w.builds).toHaveLength(1);
    });

    it('builds at once after a build the watchdog ended: that one never ran to a failure of its own', async () => {
        const w = await failedWorld('watchdog:setup_host_gone');
        await w.demandNow();
        expect(w.builds).toHaveLength(1);
    });
});

describe('the template build outcomes the trigger counts', () => {
    it('counts a build that ended, ok or failed with its reason, and not one another build already held', async () => {
        const built: Array<{ ok: boolean; reason?: string }> = [];
        const results: any[] = [{ ok: false, reason: 'provider_blocked', cause: 'credit_required' }, { ok: false, reason: 'already_building' }, { ok: true, name: 'n', reused: false }];
        for (const r of results) {
            const trigger = new TemplateBuildTrigger({
                store: new InMemoryTemplateStore(),
                environmentSetups: { get: async () => record() },
                poolOf: async (poolId) => ({ poolId, pool }),
                imagePoolsOf: async () => [{ poolId: 'p', pool }],
                build: async () => r,
                metrics: { templateBuilt: (x) => void built.push({ ok: x.ok, ...(x.ok ? {} : { reason: (x as { reason: string }).reason }) }) },
            });
            await trigger.onDemand(demand);
            await new Promise((resolve) => setImmediate(resolve));
        }
        expect(built).toEqual([{ ok: false, reason: 'provider_blocked' }, { ok: true }]);
    });
});
