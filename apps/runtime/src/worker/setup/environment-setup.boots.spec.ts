import type { RuntimeEnvironmentSetupRequested } from '@libs/runtime/api/domain/runtime-commands';
import { CACHE_STORE_SKIPPED_DETAIL, type BuildCacheReport, type Claim, type EnvironmentRuntime } from '@libs/runtime/environment';

import { testSetupService } from '../../testing/setup-service';
import { setupBootMsOf } from '@libs/runtime/run';

import { capacityBlocked } from '../env/hub-environment-runtime';
import { setupLogger } from './setup-scope';
import { InMemoryEnvironmentSetupStore } from './testing';

// A setup keeps its boot's claim.ready.timing and adds the boot to the
// environment's recent boots (Environment Health's setup numbers).

const SHA = 'c'.repeat(40);
const cmd = (key: string): RuntimeEnvironmentSetupRequested => ({
    environmentId: 'env-1',
    organizationId: 'org-1',
    teamId: 'team-1',
    repositoryId: 'repo-1',
    repositoryName: 'shop',
    requestedBy: { userId: 'u-1' },
    requestedAt: '2026-11-06T12:00:00.000Z',
    key,
    ref: { sha: SHA, branch: 'main' },
});
const TIMING = { prepareMs: 95_000, bootMs: 90_000, buildMs: 70_000, upMs: 20_000 };

function env(acquire: EnvironmentRuntime['acquire']): EnvironmentRuntime {
    return {
        acquire,
        probe: async () => ({ http: { status: 200 }, vmHealth: 'ok' }) as any,
        exec: async () => ({}) as any,
        reset: async () => undefined,
        release: async () => undefined,
    };
}
const ready = (timing?: Claim['timing'], extra: Partial<Claim> = {}): EnvironmentRuntime['acquire'] => async () =>
    ({
        claimId: 'claim-1',
        cellId: 'cell-1',
        cellOwner: 'kodus',
        leaseExpiresAt: '',
        hardExpiresAt: '',
        observer: { id: 'obs', state: 'ready' },
        manifest: { expose: [{ service: 'app', port: 3000, kind: 'http' }], services: [], imageId: 'setup', seedSha: 's' },
        ...(timing ? { timing } : {}),
        ...extra,
    }) as Claim;

describe('setup boots', () => {
    it('keeps the boot timing and counts the boot; the next setup carries the boots and adds its failure', async () => {
        const store = new InMemoryEnvironmentSetupStore();
        const first = await testSetupService({ envForSetup: () => env(ready(TIMING)) }, store).run(cmd('k1'));
        expect(first.state).toBe('active');
        expect(first.bootTiming).toEqual(TIMING);
        const bootStep = first.steps.find((s) => s.name === 'boot')!;
        expect(first.boots).toEqual([{ at: bootStep.finishedAt, outcome: 'ready', ms: bootStep.durationMs }]);
        expect((await store.get('env-1'))!.boots).toEqual(first.boots);

        const failing = env(async () => ({ status: 'blocked', blockers: [{ kind: 'toolchain', signature: 'compose_up', message: 'boom' }] }));
        const second = await testSetupService({ envForSetup: () => failing }, store).run(cmd('k2'));
        expect(second.state).toBe('blocked');
        expect(second.boots!.map((b) => [b.outcome, b.signature])).toEqual([
            ['ready', undefined],
            ['failed', 'compose_up'],
        ]);
        expect((await store.get('env-1'))!.boots).toEqual(second.boots);
    });

    it('a boot no cell had room for is not a boot', async () => {
        const store = new InMemoryEnvironmentSetupStore();
        const rec = await testSetupService({ envForSetup: () => env(async () => capacityBlocked({ refused: 'no_capacity' })) }, store).run(cmd('k1'));
        expect(rec.state).toBe('blocked');
        expect(rec.boots ?? []).toEqual([]);
    });

    it('a boot no cell has room for yet waits and asks again with the same claim, then boots (ADR-070)', async () => {
        const keys: string[] = [];
        let refusals = 2;
        let clock = Date.now();
        const booting = env(ready());
        const real = booting.acquire.bind(booting);
        booting.acquire = async (req) => {
            keys.push(req.idempotencyKey);
            return refusals-- > 0 ? capacityBlocked({ refused: 'no_capacity' }) : real(req);
        };
        const rec = await testSetupService({ envForSetup: () => booting }, new InMemoryEnvironmentSetupStore(), {
            capacityWaitMs: 30 * 60_000,
            now: () => new Date(clock),
            sleep: async (ms) => void (clock += ms),
        }).run(cmd('k1'));
        expect(rec.state).toBe('active');
        expect(keys.slice(0, 3)).toEqual([keys[0], keys[0], keys[0]]);
        expect(rec.boots).toHaveLength(1);
    });

    // QA: a setup that waited 27 min for a machine showed "Boot 27 min 22 s", and the Runs' boot wait grew from it.
    it('keeps the wait for a machine apart on the boot step: the boot itself is what is left', async () => {
        let refusals = 3;
        let clock = Date.parse('2026-11-06T12:00:00.000Z');
        const booting = env(ready());
        const real = booting.acquire.bind(booting);
        booting.acquire = async (req) => {
            if (refusals-- > 0) return capacityBlocked({ refused: 'no_capacity', pool: 'pool-a', hostStarting: true });
            clock += 90_000; // the boot itself, once a machine took it
            return real(req);
        };
        const rec = await testSetupService({ envForSetup: () => booting }, new InMemoryEnvironmentSetupStore(), {
            capacityWaitMs: 30 * 60_000,
            now: () => new Date(clock),
            sleep: async (ms) => void (clock += ms),
        }).run(cmd('k1'));
        expect(rec.state).toBe('active');
        const boot = rec.steps.find((s) => s.name === 'boot')!;
        expect(boot.capacityWaitMs).toBeGreaterThan(0);
        expect(boot.durationMs).toBe(boot.capacityWaitMs! + 90_000);
        expect(setupBootMsOf(rec.steps)).toBe(90_000);
    });

    // QA: setups that never got a machine read "Boot failed: a host of pool … is starting for this Run".
    it('a boot that waited the whole wait for a machine says so, never a boot failure of a Run', async () => {
        let clock = Date.parse('2026-11-06T12:00:00.000Z');
        const rec = await testSetupService({ envForSetup: () => env(async () => capacityBlocked({ refused: 'no_capacity', pool: 'pool-a', hostStarting: true })) }, new InMemoryEnvironmentSetupStore(), {
            capacityWaitMs: 30 * 60_000,
            now: () => new Date(clock),
            sleep: async (ms) => void (clock += ms),
        }).run(cmd('k1'));
        expect(rec.state).toBe('blocked');
        expect(rec.boots ?? []).toEqual([]);
        const [blocker] = rec.blockers;
        expect(blocker).toMatchObject({ kind: 'resources', signature: 'no_capacity' });
        expect(blocker.message).toMatch(/^no machine was free for (29|30) min, the setup's whole wait for one; nothing booted/);
        expect(blocker.message).not.toMatch(/\bRun\b/);
        expect(rec.steps.find((s) => s.name === 'boot')!.capacityWaitMs).toBeGreaterThanOrEqual(29 * 60_000);
    });

    it('a cell that sends no timing leaves bootTiming absent', async () => {
        const rec = await testSetupService({ envForSetup: () => env(ready()) }, new InMemoryEnvironmentSetupStore()).run(cmd('k1'));
        expect(rec).not.toHaveProperty('bootTiming');
        expect(rec.boots).toHaveLength(1);
    });

    // The build cache is what makes the next PR build fast: a seeding setup whose export did not land says so on its boot
    // step, and the setup still ends active (the environment boots without it).
    describe('the build cache signal', () => {
        const withCache = (buildCache: BuildCacheReport) => ({ ...TIMING, buildSteps: { steps: 1, done: 1, cached: 0, errored: 0, slowest: [], buildCache } });
        const bootDetail = (rec: { steps: Array<{ name: string; detail?: string }> }) => rec.steps.find((s) => s.name === 'boot')!.detail ?? '';

        it.each([
            ['failed', [{ service: 'a', input: 'cold', imported: 'hit', exported: 'failed' }]],
            ['off', [{ service: 'a', input: 'cold', imported: 'hit', exported: 'off' }]],
        ] as Array<[string, BuildCacheReport]>)('a default-branch setup whose export is %s says "the build cache was not saved" on its boot step, and stays active', async (_n, cache) => {
            const rec = await testSetupService({ envForSetup: () => env(ready(withCache(cache))) }, new InMemoryEnvironmentSetupStore()).run(cmd('k1'));
            expect(rec.refSource).toBe('default_branch');
            expect(rec.state).toBe('active');
            expect(bootDetail(rec)).toContain('the build cache was not saved');
            // The record shows the signal itself too (its bootTiming is the claim's timing).
            expect(rec.bootTiming?.buildSteps?.buildCache).toEqual(cache);
        });

        it('says nothing when the export landed, when the cell sent no signal, or when no build ran', async () => {
            for (const timing of [withCache([{ service: 'a', input: 'cold', imported: 'not_found', exported: 'landed' }]), TIMING, withCache([{ service: 'a', input: 'none', imported: 'off', exported: 'off' }])]) {
                const rec = await testSetupService({ envForSetup: () => env(ready(timing)) }, new InMemoryEnvironmentSetupStore()).run(cmd('k1'));
                expect(bootDetail(rec)).not.toContain('not saved');
            }
        });

        // The hub granted no build cache (the pool has no image store, or the grant failed): there was nothing to export to,
        // and the step says so, apart from an export that ran with a grant and did not land.
        it('names a missing grant as the reason when the claim was granted no build cache, and only then', async () => {
            const off = withCache([{ service: 'a', input: 'state_seed', imported: 'off', exported: 'off' }]);
            // The worker cannot tell a pool with no store from a store whose grant failed (review of #2981): the step names
            // both, and the warning a broken store raises stays.
            const warn = jest.spyOn(setupLogger, 'warn').mockImplementation(() => undefined);
            const ungranted = await testSetupService({ envForSetup: () => env(ready(off)) }, new InMemoryEnvironmentSetupStore()).run(cmd('k1'));
            expect(ungranted.state).toBe('active');
            expect(bootDetail(ungranted)).toBe(
                "cell cell-1; the build cache is kept in the environment's build state only: the claim was granted no build cache (no image store on its pool, or the grant failed)",
            );
            expect(warn).toHaveBeenCalledWith(expect.objectContaining({ msg: 'setup.build_cache_not_saved', cacheGranted: false, keptInState: true }));
            warn.mockRestore();

            const failed = withCache([{ service: 'a', input: 'state_seed', imported: 'hit', exported: 'failed' }]);
            const granted = await testSetupService({ envForSetup: () => env(ready(failed, { cacheGranted: true })) }, new InMemoryEnvironmentSetupStore()).run(cmd('k1'));
            expect(bootDetail(granted)).toBe('cell cell-1; the build cache was not saved');
        });

        // dev 2026-12-16: a store the host could not reach cost each build minutes of export retries. The cell now skips it
        // after a 3 s connect; the boot step says why once, as Kodus's side.
        it('says once that the image store could not be reached when a granted claim used no store in any build', async () => {
            const skipped = withCache([
                { service: 'api', input: 'state_seed', imported: 'off', exported: 'off' },
                { service: 'web', input: 'state_seed', imported: 'off', exported: 'off' },
            ]);
            const rec = await testSetupService({ envForSetup: () => env(ready(skipped, { cacheGranted: true })) }, new InMemoryEnvironmentSetupStore()).run(cmd('k1'));
            expect(rec.state).toBe('active');
            expect(bootDetail(rec)).toBe(`cell cell-1; the build cache was not saved: ${CACHE_STORE_SKIPPED_DETAIL}`);
            expect(bootDetail(rec).split('image store').length - 1).toBe(1);
        });

        it('a service that failed to export among services that landed is still not saved', async () => {
            const timing = withCache([
                { service: 'api', input: 'cold', imported: 'hit', exported: 'landed' },
                { service: 'web', input: 'cold', imported: 'hit', exported: 'failed' },
            ]);
            const rec = await testSetupService({ envForSetup: () => env(ready(timing)) }, new InMemoryEnvironmentSetupStore()).run(cmd('k1'));
            expect(bootDetail(rec)).toContain('the build cache was not saved');
        });
    });
});
