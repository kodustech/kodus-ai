import { parseHostPool } from '@libs/runtime/fleet/pool';
import type { EnvironmentSetupRecord } from '@libs/runtime/run';

import { InMemoryTemplateStore } from '../testing';
import type { TemplateFreshnessPolicy } from '../../shared/config';
import { TemplateRebuildPass } from './template-rebuild';
import { PLATFORM_BAKE_RETRY_HOURS } from './template-store';
import { templateKeyOf } from '@libs/runtime/run/build-inputs';

const FP = 'c'.repeat(64);
const pool = parseHostPool({ kind: 'HostPool', name: 'agent37-perrun', scope: 'kodus', provider: 'agent37', lifecycle: 'perRun', hostClass: { kind: 'HostClass', name: 'c', provider: 'agent37', agent37: { size: '4x16' } } });
const record = (over: Partial<EnvironmentSetupRecord> = {}) => ({ environmentId: 'env-1', organizationId: 'org-1', repositoryId: 'r', key: 'k', state: 'active', steps: [], blockers: [], refSource: 'default_branch', bakeRefsDigest: FP, ...over }) as EnvironmentSetupRecord;
const tpl = { organizationId: 'org-1', environmentId: 'env-1', poolId: 'p', fingerprint: FP, name: 'n', cellBase: '' };

function world(recs: EnvironmentSetupRecord[], onPool = pool, liveSetupHosts?: () => Promise<Set<string> | null>, freshness?: TemplateFreshnessPolicy, images?: { get(name: string): Promise<{ name: string; state: 'ready'; revision?: string } | null>; remove(name: string): Promise<void> }) {
    const templates = new InMemoryTemplateStore();
    const finished: EnvironmentSetupRecord[] = [];
    const opts: Array<{ refresh?: string } | undefined> = [];
    const kept: EnvironmentSetupRecord[] = [];
    const locks = { withLock: async (_k: string, fn: () => Promise<any>) => fn(), tryWithLock: async (_k: string, fn: () => Promise<any>) => fn() };
    const pass = new TemplateRebuildPass(locks, {
        setups: { activeSince: async () => recs },
        templates,
        imagePools: async () => [{ poolId: 'p', pool: onPool }],
        liveSetupHosts,
        freshness,
        images,
        trigger: { onSetupFinished: async (r, o) => void (finished.push(r), opts.push(o)), onMainKept: async (r) => void kept.push(r) },
        now: () => Date.now(),
    });
    return { templates, finished, opts, kept, pass };
}

describe('the template rebuild pass', () => {
    it('builds a template when an environment finished its default-branch setup with a fingerprint no template holds', async () => {
        const w = world([record()]);
        await w.pass.tick();
        expect(w.finished).toHaveLength(1);
        expect(w.finished[0].environmentId).toBe('env-1');
    });
    it("leaves a template build's own setup alone", async () => {
        const w = world([record({ key: 'template:org-1/env-1:tpl-1' })]);
        await w.pass.tick();
        expect(w.finished).toEqual([]);
    });
    it('leaves a setup that is not on the default branch alone', async () => {
        const w = world([record({ refSource: 'dev_override' }), record({ environmentId: 'env-2', refSource: undefined })]);
        await w.pass.tick();
        expect(w.finished).toEqual([]);
    });
    it('builds nothing when a ready or building template already holds the fingerprint', async () => {
        const ready = world([record()]);
        await ready.templates.begin(tpl);
        await ready.templates.promote(tpl);
        await ready.pass.tick();
        const building = world([record()]);
        await building.templates.begin(tpl);
        await building.pass.tick();
        expect(ready.finished).toEqual([]);
        expect(building.finished).toEqual([]);
    });
    it('builds the template again when the pool moved to a new cell base: the ready one holds the old cell', async () => {
        const v10 = parseHostPool({ ...pool, hostClass: { ...pool.hostClass, agent37: { size: '4x16', base: 'kodus-cell-v10' } } } as any);
        const w = world([record()], v10);
        await w.templates.begin({ ...tpl, cellBase: 'kodus-cell-v9' });
        await w.templates.promote(tpl);
        await w.pass.tick();
        expect(w.finished).toHaveLength(1);
        const same = world([record()], v10);
        await same.templates.begin({ ...tpl, cellBase: 'kodus-cell-v10' });
        await same.templates.promote(tpl);
        await same.pass.tick();
        expect(same.finished).toEqual([]);
    });
    it('waits out the backoff after a failed build, then tries again', async () => {
        const w = world([record()]);
        await w.templates.begin(tpl);
        await w.templates.fail(tpl, 'x');
        await w.pass.tick();
        expect(w.finished).toEqual([]);
        w.templates.rows[0].failedAt = Date.now() - 31 * 60_000;
        await w.pass.tick();
        expect(w.finished).toHaveLength(1);
    });
    describe('a template that keeps failing', () => {
        const failOnce = async (w: ReturnType<typeof world>, cellBase = '') => {
            await w.templates.begin({ ...tpl, cellBase });
            await w.templates.fail(tpl, 'bake_failed');
            w.templates.rows[0].failedAt = Date.now() - 31 * 60_000;
        };
        it('stops rebuilding after 3 consecutive failures of the same fingerprint and cell base, past the backoff', async () => {
            const w = world([record()]);
            await failOnce(w);
            await failOnce(w);
            await w.pass.tick();
            expect(w.finished).toHaveLength(1);
            await failOnce(w);
            await w.pass.tick();
            expect(w.finished).toHaveLength(1);
            expect(w.templates.rows[0].failure).toMatch(/^retries_stopped:3:bake_failed/);
        });
        // A failed image bake (cell.seal nack) is Kodus's, not the environment's: it still stops after 3, but tries again by itself
        // PLATFORM_BAKE_RETRY_HOURS later. Rows written before `image_bake_failed` existed carry the cell's reason after `bake_failed:`.
        it.each(['image_bake_failed:error: bake volume logs_data', 'bake_failed:error: bake volume logs_data', 'bake_failed:cleanup_pending'])(
            'a stopped platform bake failure (%s) is tried again by itself after PLATFORM_BAKE_RETRY_HOURS, a stopped setup failure never',
            async (failure) => {
                const w = world([record()]);
                for (let i = 0; i < 3; i++) {
                    await w.templates.begin({ ...tpl, cellBase: '' });
                    await w.templates.fail(tpl, failure);
                }
                expect(w.templates.rows[0].failure).toBe(`retries_stopped:3:${failure}`);
                w.templates.rows[0].failedAt = Date.now() - (PLATFORM_BAKE_RETRY_HOURS * 60 - 5) * 60_000;
                await w.pass.tick();
                expect(w.finished).toHaveLength(0);
                w.templates.rows[0].failedAt = Date.now() - (PLATFORM_BAKE_RETRY_HOURS * 60 + 1) * 60_000;
                await w.pass.tick();
                expect(w.finished).toHaveLength(1);

                const own = world([record()]);
                for (let i = 0; i < 3; i++) {
                    await own.templates.begin({ ...tpl, cellBase: '' });
                    await own.templates.fail(tpl, 'bake_failed:boot:command_failed: npm start exited 1');
                }
                own.templates.rows[0].failedAt = Date.now() - 48 * 3_600_000;
                await own.pass.tick();
                expect(own.finished).toHaveLength(0);
            },
        );
        it('the 6 h retry of a stopped image bake starts a fresh count: a failure the stop does not count never holds the environment for good', async () => {
            const w = world([record()]);
            for (let i = 0; i < 3; i++) {
                await w.templates.begin({ ...tpl, cellBase: '' });
                await w.templates.fail(tpl, 'image_bake_failed:error');
            }
            w.templates.rows[0].failedAt = Date.now() - (PLATFORM_BAKE_RETRY_HOURS * 60 + 1) * 60_000;
            expect(await w.templates.begin({ ...tpl, cellBase: '' })).toBe(true);
            expect(w.templates.rows[0].failures).toBe(0);
            // The retry ends with a save the provider failed (not counted): an ordinary short backoff, never the stop.
            await w.templates.fail(tpl, 'save_failed:provider_500');
            w.templates.rows[0].failedAt = Date.now() - 24 * 3_600_000;
            await w.pass.tick();
            expect(w.finished).toHaveLength(1);
        });
        it('says so when the third failure stops it', async () => {
            const w = world([record()]);
            await failOnce(w);
            await failOnce(w);
            expect(await w.templates.fail(tpl, 'x')).toBeUndefined();
            await w.templates.begin(tpl);
            expect(await w.templates.fail(tpl, 'bake_failed')).toEqual({ stopped: 3 });
        });
        it('builds again on a new cell base, and the count starts over there', async () => {
            const v10 = parseHostPool({ ...pool, hostClass: { ...pool.hostClass, agent37: { size: '4x16', base: 'kodus-cell-v10' } } } as any);
            const w = world([record()], v10);
            await failOnce(w, 'kodus-cell-v9');
            await failOnce(w, 'kodus-cell-v9');
            await failOnce(w, 'kodus-cell-v9');
            await w.pass.tick();
            expect(w.finished).toHaveLength(1);
            await w.templates.begin({ ...tpl, cellBase: 'kodus-cell-v10' });
            expect(await w.templates.fail(tpl, 'bake_failed')).toBeUndefined();
        });
        it('builds again after an explicit retry', async () => {
            const w = world([record()]);
            await failOnce(w);
            await failOnce(w);
            await failOnce(w);
            await w.pass.tick();
            expect(w.finished).toHaveLength(0);
            await w.templates.releaseStopped(tpl, '');
            await w.pass.tick();
            expect(w.finished).toHaveLength(1);
        });
        it('does not count a watchdog-ended build or a save the provider failed', async () => {
            const w = world([record()]);
            for (const why of ['save_failed:cancelled', 'provider_blocked:x', 'save_failed:cancelled', 'provider_blocked:x']) {
                await w.templates.begin(tpl);
                await w.templates.fail(tpl, why);
            }
            w.templates.rows[0].failedAt = Date.now() - 3 * 3_600_000;
            await w.pass.tick();
            expect(w.finished).toHaveLength(1);
        });
    });
    describe('a cell base rebuilt under the same name', () => {
        const base = 'kodus-cell-dev3';
        const v = parseHostPool({ ...pool, hostClass: { ...pool.hostClass, agent37: { size: '4x16', base } } } as any);
        const imagesAt = (revision: string | undefined) => ({ get: async (name: string) => ({ name, state: 'ready' as const, revision }), remove: async () => undefined });
        const readyOn = async (w: ReturnType<typeof world>, baseRevision?: string) => {
            await w.templates.begin({ ...tpl, cellBase: base, baseRevision });
            await w.templates.promote(tpl);
        };
        it('rebuilds a ready template built from an older revision of the base, with its own reason, no freshness policy needed', async () => {
            const w = world([record()], v, undefined, undefined, imagesAt('r2'));
            await readyOn(w, 'r1');
            await w.pass.tick();
            expect(w.finished).toHaveLength(1);
            expect(w.opts[0]).toEqual({ refresh: 'base_revision' });
        });
        it('keeps a template built from the current revision', async () => {
            const w = world([record()], v, undefined, undefined, imagesAt('r1'));
            await readyOn(w, 'r1');
            await w.pass.tick();
            expect(w.finished).toEqual([]);
        });
        it('does not guess when either revision is unknown (a row from before, or a provider that does not say)', async () => {
            const old = world([record()], v, undefined, undefined, imagesAt('r2'));
            await readyOn(old, undefined);
            const mute = world([record()], v, undefined, undefined, imagesAt(undefined));
            await readyOn(mute, 'r1');
            await old.pass.tick();
            await mute.pass.tick();
            expect(old.finished).toEqual([]);
            expect(mute.finished).toEqual([]);
        });
        // dev 2026-12-17: a bake the cell got wrong failed; the base rebuilt with the fix kept the environment cold until a new setup.
        it('builds again an environment whose build failed on an older revision, and still backs off one that failed on this revision', async () => {
            const failedOn = async (w: ReturnType<typeof world>, baseRevision: string) => {
                await w.templates.begin({ ...tpl, cellBase: base, baseRevision });
                await w.templates.fail(tpl, 'bake_failed:error: bake volume logs_data');
            };
            const older = world([record()], v, undefined, undefined, imagesAt('r2'));
            await failedOn(older, 'r1');
            const same = world([record()], v, undefined, undefined, imagesAt('r2'));
            await failedOn(same, 'r2');
            await older.pass.tick();
            await same.pass.tick();
            expect(older.finished).toHaveLength(1);
            expect(older.opts[0]).toBeUndefined();
            expect(same.finished).toEqual([]);
        });
    });
    it('tries again two minutes after a save the provider failed, not after the half hour a broken bake waits', async () => {
        const w = world([record()]);
        await w.templates.begin(tpl);
        await w.templates.fail(tpl, 'save_failed:cancelled');
        await w.pass.tick();
        expect(w.finished).toEqual([]);
        w.templates.rows[0].failedAt = Date.now() - 3 * 60_000;
        await w.pass.tick();
        expect(w.finished).toHaveLength(1);
        const bake = world([record()]);
        await bake.templates.begin(tpl);
        await bake.templates.fail(tpl, 'bake_failed');
        bake.templates.rows[0].failedAt = Date.now() - 3 * 60_000;
        await bake.pass.tick();
        expect(bake.finished).toEqual([]);
    });
    it('builds nothing for an org no agent37 pool admits', async () => {
        const admitted = parseHostPool({ ...pool, admission: { allowOrgs: ['org-other'] } } as any);
        const finished: EnvironmentSetupRecord[] = [];
        const pass = new TemplateRebuildPass({ withLock: async (_k, fn) => fn(), tryWithLock: async (_k, fn) => fn() }, {
            setups: { activeSince: async () => [record()] },
            templates: new InMemoryTemplateStore(),
            imagePools: async () => [{ poolId: 'p', pool: admitted }],
            trigger: { onSetupFinished: async (r) => void finished.push(r), onMainKept: async () => undefined },
            now: () => Date.now(),
        });
        await pass.tick();
        expect(finished).toEqual([]);
    });

    describe('the watchdog', () => {
        const aged = (w: ReturnType<typeof world>, ms: number) => void (w.templates.rows[0].touchedAt = Date.now() - ms);

        it('ends a building row whose setup host the provider does not list and builds it again in the same pass, with no failure backoff', async () => {
            const w = world([record()], pool, async () => new Set());
            await w.templates.begin({ ...tpl, setupHostId: 'tpl-dead' });
            aged(w, 90 * 60_000);
            await w.pass.tick();
            expect(w.templates.rows[0]).toMatchObject({ state: 'failed', failure: 'watchdog:setup_host_gone' });
            expect(w.finished).toHaveLength(1);
        });
        it('leaves a building row alone while its setup host is listed', async () => {
            const w = world([record()], pool, async () => new Set(['tpl-live']));
            await w.templates.begin({ ...tpl, setupHostId: 'tpl-live' });
            aged(w, 90 * 60_000);
            await w.pass.tick();
            expect(w.templates.rows[0].state).toBe('building');
            expect(w.finished).toEqual([]);
        });
        it('leaves a fresh building row alone even before its host exists', async () => {
            const w = world([record()], pool, async () => new Set());
            await w.templates.begin({ ...tpl, setupHostId: 'tpl-new' });
            await w.pass.tick();
            expect(w.templates.rows[0].state).toBe('building');
        });
        it('ends a building row past the ceiling even when the provider could not be asked', async () => {
            const w = world([record()], pool, async () => null);
            await w.templates.begin({ ...tpl, setupHostId: 'tpl-x' });
            aged(w, 3 * 3_600_000);
            await w.pass.tick();
            expect(w.templates.rows[0]).toMatchObject({ state: 'failed', failure: 'watchdog:build_timeout' });
        });
        it('retires a building row on the pool\'s former cell base and builds it again on the new one', async () => {
            const v30 = parseHostPool({ ...pool, hostClass: { ...pool.hostClass, agent37: { size: '4x16', base: 'kodus-cell-v30' } } } as any);
            const w = world([record()], v30, async () => new Set(['tpl-old']));
            await w.templates.begin({ ...tpl, cellBase: 'kodus-cell-v29', setupHostId: 'tpl-old' });
            await w.pass.tick();
            expect(w.templates.rows[0]).toMatchObject({ state: 'failed', failure: 'watchdog:cell_base_changed' });
            expect(w.finished).toHaveLength(1);
        });
        it('does not touch a building row of a pool this fleet does not control', async () => {
            const w = world([record()], pool, async () => new Set());
            await w.templates.begin({ ...tpl, poolId: 'other', setupHostId: 'tpl-z' });
            aged(w, 3 * 3_600_000);
            await w.pass.tick();
            expect(w.templates.rows[0].state).toBe('building');
        });
    });
});

// docs/runtime/host-providers.md §8.2.2: the template's key is the recipe and the build inputs, so main moving is not a rebuild.
describe('the template rebuild pass, keyed by build inputs', () => {
    const INPUTS_A = 'a'.repeat(64);
    const INPUTS_B = 'b'.repeat(64);
    const RECIPE = `sha256:${'d'.repeat(64)}`;
    const main = (sha: string, inputs = INPUTS_A, recipe = RECIPE) =>
        record({ bakeRefsDigest: undefined, imageId: 'latest', sha, buildInputsDigest: inputs, recipe: { path: '.kodus/workspace.yaml', sha, state: 'found', digest: recipe } });
    const keyA = templateKeyOf(RECIPE, INPUTS_A)!;
    const row = { ...tpl, fingerprint: keyA };
    const policy = { maxAgeDays: 14, maxMainCommits: 3 };
    const withReadyTemplate = async (recs: EnvironmentSetupRecord[], freshness = policy) => {
        const w = world(recs, pool, undefined, freshness);
        await w.templates.begin(row);
        await w.templates.promote(row, 'a'.repeat(40));
        return w;
    };

    it('keeps the template when a main push changed only app source: same recipe, same build inputs, another commit', async () => {
        const w = await withReadyTemplate([main('b'.repeat(40))]);
        await w.pass.tick();
        expect(w.finished).toEqual([]);
    });
    it('tells the trigger the template was kept for a main commit, so that commit still gets its baseline; not when it builds, nor for a template build or another branch', async () => {
        const kept = await withReadyTemplate([main('b'.repeat(40))]);
        await kept.pass.tick();
        expect(kept.kept.map((r) => r.sha)).toEqual(['b'.repeat(40)]);
        const built = await withReadyTemplate([main('b'.repeat(40), INPUTS_B)]);
        await built.pass.tick();
        expect(built.kept).toEqual([]);
        const other = await withReadyTemplate([{ ...main('c'.repeat(40)), key: 'template:org-1/env-1:tpl-1' }, { ...main('d'.repeat(40)), refSource: 'dev_override' }]);
        await other.pass.tick();
        expect(other.kept).toEqual([]);
    });
    it('builds a template when a main push changed a build input (the inputs digest differs)', async () => {
        const w = await withReadyTemplate([main('b'.repeat(40), INPUTS_B)]);
        await w.pass.tick();
        expect(w.finished).toHaveLength(1);
        expect(w.opts).toEqual([undefined]);
    });
    it('builds a template when the recipe changed with the same build inputs', async () => {
        const w = await withReadyTemplate([main('b'.repeat(40), INPUTS_A, `sha256:${'e'.repeat(64)}`)]);
        await w.pass.tick();
        expect(w.finished).toHaveLength(1);
    });
    it('rebuilds a ready template older than the age bound although its key is unchanged, saying why', async () => {
        const w = await withReadyTemplate([main('b'.repeat(40))]);
        w.templates.ageMs = 14 * 86_400_000;
        await w.pass.tick();
        expect(w.opts).toEqual([{ refresh: 'max_age' }]);
    });
    it('does not rebuild a template one millisecond short of the age bound', async () => {
        const w = await withReadyTemplate([main('b'.repeat(40))]);
        w.templates.ageMs = 14 * 86_400_000 - 1;
        await w.pass.tick();
        expect(w.finished).toEqual([]);
    });
    it('counts each distinct main commit once and rebuilds when the template is the bound behind main', async () => {
        const w = await withReadyTemplate([main('1'.repeat(40))]);
        await w.pass.tick();
        await w.pass.tick();
        expect(w.templates.rows[0].behind).toBe(1);
        for (const sha of ['2', '3']) {
            w.finished.length = 0;
            (w.pass as any).d.setups = { activeSince: async () => [main(sha.repeat(40))] };
            await w.pass.tick();
        }
        expect(w.templates.rows[0].behind).toBe(3);
        (w.pass as any).d.setups = { activeSince: async () => [main('3'.repeat(40))] };
        await w.pass.tick();
        expect(w.opts.at(-1)).toEqual({ refresh: 'max_main_commits' });
    });
    it('does not count the commit the template was built at as behind', async () => {
        const w = await withReadyTemplate([main('a'.repeat(40))]);
        await w.pass.tick();
        expect(w.templates.rows[0].behind).toBe(0);
    });
    it('does not start a second freshness rebuild while one is building, nor right after one failed', async () => {
        const w = await withReadyTemplate([main('b'.repeat(40))]);
        w.templates.ageMs = 15 * 86_400_000;
        await w.templates.begin({ ...row, fingerprint: 'f'.repeat(64), inputKey: keyA, name: 'refresh-1' });
        await w.pass.tick();
        expect(w.finished).toEqual([]);
        await w.templates.fail({ ...row, fingerprint: 'f'.repeat(64) }, 'save_failed');
        await w.pass.tick();
        expect(w.finished).toEqual([]);
        w.templates.rows.find((r) => r.fingerprint === 'f'.repeat(64))!.failedAt = Date.now() - 31 * 60_000;
        await w.pass.tick();
        expect(w.opts).toEqual([{ refresh: 'max_age' }]);
    });
    it('never rebuilds for freshness when both bounds are 0', async () => {
        const w = await withReadyTemplate([main('b'.repeat(40))], { maxAgeDays: 0, maxMainCommits: 0 });
        w.templates.ageMs = 3650 * 86_400_000;
        w.templates.rows[0].behind = 100_000;
        await w.pass.tick();
        expect(w.finished).toEqual([]);
    });
    it('holds the key while a freshness rebuild of it has replaced the original ready row', async () => {
        const w = await withReadyTemplate([main('b'.repeat(40))]);
        const refreshed = { ...row, fingerprint: 'f'.repeat(64), inputKey: keyA, name: 'refresh-1' };
        await w.templates.begin(refreshed);
        await w.templates.promote(refreshed, 'b'.repeat(40));
        await w.pass.tick();
        expect(w.finished).toEqual([]);
        expect(await w.templates.readyName('org-1', 'env-1', 'p', '')).toBe('refresh-1');
    });
});

// A replaced template whose delete failed, and the snapshot a failed build may have saved, stayed at agent37 with nothing left to
// delete them: each held one of the account's saved snapshots and a daily charge (agent37 bills a saved snapshot per day).
describe('the template rebuild pass, deleting the snapshots no template serves', () => {
    beforeEach(() => jest.useFakeTimers({ now: new Date('2026-11-30T12:00:00Z'), doNotFake: ['setImmediate', 'nextTick'] }));
    afterEach(() => jest.useRealTimers());

    function gcWorld(remove: (name: string) => Promise<void> = async () => undefined, pools = [{ poolId: 'p', pool }]) {
        const templates = new InMemoryTemplateStore();
        const removed: string[] = [];
        const saved: number[] = [];
        const logs: Array<[string, Record<string, unknown>]> = [];
        const locks = { withLock: async (_k: string, fn: () => Promise<any>) => fn(), tryWithLock: async (_k: string, fn: () => Promise<any>) => fn() };
        const pass = new TemplateRebuildPass(locks, {
            setups: { activeSince: async () => [] },
            templates,
            imagePools: async () => pools,
            trigger: { onSetupFinished: async () => undefined, onMainKept: async () => undefined },
            images: { get: async () => null, remove: async (name) => (removed.push(name), remove(name)) },
            metrics: { savedSnapshots: (n) => void saved.push(n) },
            now: () => Date.now(),
            log: (m, f) => void logs.push([m, f]),
        });
        return { templates, removed, logs, saved, pass };
    }
    const older = { ...tpl, fingerprint: 'a'.repeat(64), name: 'older' };
    const newer = { ...tpl, fingerprint: 'b'.repeat(64), name: 'newer' };

    it("deletes a replaced template's snapshot an hour after it was replaced, marks it gone, and never asks for it again", async () => {
        const w = gcWorld();
        await w.templates.begin(older);
        await w.templates.promote(older);
        await w.templates.begin(newer);
        await w.templates.promote(newer);
        await w.pass.tick();
        expect(w.removed).toEqual([]);
        jest.setSystemTime(new Date('2026-11-30T13:01:00Z'));
        await w.pass.tick();
        await w.pass.tick();
        expect(w.removed).toEqual(['older']);
        expect(w.logs.map(([m]) => m)).toContain('template.stranded_deleted');
    });

    it("removes the snapshots a purged organization left, with no template row to name them, and once more for one whose build was in flight", async () => {
        const w = gcWorld();
        const now = Date.now();
        w.templates.removals.set('purged-ready', { removeAfter: now });
        w.templates.removals.set('purged-building', { removeAfter: now, againAt: now + 3 * 3_600_000 });
        await w.pass.tick();
        expect(w.removed.sort()).toEqual(['purged-building', 'purged-ready']);
        expect([...w.templates.removals.keys()]).toEqual(['purged-building']);
        // Not due again yet: the pass asks for nothing.
        await w.pass.tick();
        expect(w.removed).toHaveLength(2);
        jest.setSystemTime(new Date(now + 3 * 3_600_000 + 1_000));
        await w.pass.tick();
        expect(w.removed.filter((n) => n === 'purged-building')).toHaveLength(2);
        expect(w.templates.removals.size).toBe(0);
        expect(w.saved.at(-1)).toBe(0);
    });

    it("removes the snapshots a purged organization left when no image pool remains, and a replaced template's too", async () => {
        const w = gcWorld(undefined, []);
        w.templates.removals.set('purged-last-pool', { removeAfter: Date.now() });
        await w.templates.begin(older);
        await w.templates.promote(older);
        await w.templates.begin(newer);
        await w.templates.promote(newer);
        await w.pass.tick();
        expect(w.removed).toEqual(['purged-last-pool']);
        expect(w.templates.removals.size).toBe(0);
        jest.setSystemTime(new Date('2026-11-30T13:01:00Z'));
        await w.pass.tick();
        expect(w.removed).toEqual(['purged-last-pool', 'older']);
        expect(w.saved.at(-1)).toBe(1);
    });

    it("keeps a purged organization's name queued while the provider refuses the delete, and never removes one a live template serves", async () => {
        let fail = true;
        const w = gcWorld(async () => {
            if (fail) throw new Error('throttled: rate_limited');
        });
        w.templates.removals.set('purged', { removeAfter: Date.now() });
        w.templates.removals.set(older.name, { removeAfter: Date.now() });
        await w.templates.begin(older);
        await w.templates.promote(older);
        await w.pass.tick();
        expect(w.removed).toEqual(['purged']);
        expect(w.templates.removals.has('purged')).toBe(true);
        fail = false;
        await w.pass.tick();
        expect(w.removed).toEqual(['purged', 'purged']);
        expect([...w.templates.removals.keys()]).toEqual([older.name]);
    });

    it('never deletes a name a ready template of another pool serves: a template name has no pool in it', async () => {
        const w = gcWorld();
        await w.templates.begin(older);
        await w.templates.promote(older);
        await w.templates.begin(newer);
        await w.templates.promote(newer);
        await w.templates.begin({ ...older, poolId: 'p2' });
        await w.templates.promote({ ...older, poolId: 'p2' });
        jest.setSystemTime(new Date('2026-11-30T13:01:00Z'));
        await w.pass.tick();
        expect(w.removed).toEqual([]);
    });

    it('deletes what a promotion took over from another cell base although its caller deferred the delete', async () => {
        const w = gcWorld();
        await w.templates.begin(older);
        await w.templates.promote(older);
        const moved = { ...older, cellBase: 'another-base', name: 'moved' };
        await w.templates.begin(moved);
        expect(await w.templates.promote(moved)).toEqual(['older']);
        await w.pass.tick();
        expect(w.removed).toEqual([]);
        jest.setSystemTime(new Date('2026-11-30T13:01:00Z'));
        await w.pass.tick();
        await w.pass.tick();
        expect(w.removed).toEqual(['older']);
    });

    it('deletes what a build on another cell base took over when that build failed', async () => {
        const w = gcWorld();
        await w.templates.begin(older);
        await w.templates.promote(older);
        const moved = { ...older, cellBase: 'another-base', name: 'moved' };
        await w.templates.begin(moved);
        await w.templates.fail(moved, 'save_failed');
        jest.setSystemTime(new Date('2026-11-30T13:01:00Z'));
        await w.pass.tick();
        await w.pass.tick();
        expect(w.removed.sort()).toEqual(['moved', 'older']);
    });

    it('tries a delete the provider refused again on a later pass', async () => {
        let fail = true;
        const w = gcWorld(async () => {
            if (fail) throw new Error('throttled: rate_limited');
        });
        await w.templates.begin(older);
        await w.templates.fail(older, 'save_failed');
        jest.setSystemTime(new Date('2026-11-30T13:01:00Z'));
        await w.pass.tick();
        fail = false;
        await w.pass.tick();
        await w.pass.tick();
        expect(w.removed).toEqual(['older', 'older']);
        expect(w.logs.map(([m]) => m)).toEqual(expect.arrayContaining(['template.stranded_delete_failed', 'template.stranded_deleted']));
    });

    it('says how many snapshots the templates hold each time that changes, not every pass', async () => {
        const w = gcWorld();
        await w.templates.begin(older);
        await w.templates.promote(older);
        await w.pass.tick();
        await w.pass.tick();
        await w.templates.begin(newer);
        await w.templates.promote(newer);
        await w.pass.tick();
        expect(w.logs.filter(([m]) => m === 'template.snapshots_saved').map(([, f]) => f.saved)).toEqual([1, 2]);
        // The gauge gets every pass's count: it is reported only while fresh (fleet-metrics.ts).
        expect(w.saved).toEqual([1, 1, 2]);
    });
});

describe('an environment that moved to another machine size', () => {
    const sized = (name: string, size: string) => ({ poolId: name, pool: parseHostPool({ kind: 'HostPool', name, scope: 'kodus', provider: 'agent37', lifecycle: 'perRun', hostClass: { kind: 'HostClass', name: 'c', provider: 'agent37', agent37: { size } } }) });
    it.each([
        ['retires the template of its old size once the new size has a newer one', true, ['replaced', 'ready']],
        ['keeps it while the new size has none', false, ['ready']],
    ])('%s', async (_what, built, states) => {
        const templates = new InMemoryTemplateStore();
        const locks = { withLock: async (_k: string, fn: () => Promise<any>) => fn(), tryWithLock: async (_k: string, fn: () => Promise<any>) => fn() };
        const pass = new TemplateRebuildPass(locks, {
            setups: { activeSince: async () => [record({ machineSize: { cpus: 4, memoryMb: 16_384 } })] },
            templates,
            imagePools: async () => [sized('large', '8x32'), sized('medium', '4x16')],
            trigger: { onSetupFinished: async () => undefined, onMainKept: async () => undefined },
            now: () => Date.now(),
        });
        const large = { ...tpl, poolId: 'large', name: 'large' };
        await templates.begin(large);
        await templates.promote(large);
        if (built) {
            const medium = { ...tpl, poolId: 'medium', name: 'medium' };
            await templates.begin(medium);
            await templates.promote(medium);
        }
        await pass.tick();
        expect(templates.rows.map((r) => r.state)).toEqual(states);
    });
});
