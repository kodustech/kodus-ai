import { pairFitsHost, boundKeyOfRunSide, templateSetupKey, templateSetupHostOf, boundKeyOfRun, boundKeyOfSetup, boundKeyOfSuite, boundKeyOfTemplate, candidatePools, suiteKeyOf, type PoolView } from './candidate-pools';

const pool = (over: Partial<PoolView> & Pick<PoolView, 'poolId'>): PoolView => ({
    scope: 'kodus',
    provider: 'static',
    lifecycle: 'pooled',
    weight: 0,
    labels: {},
    cordoned: false,
    scalable: true,
    ...over,
});

const kodusStatic = pool({ poolId: 'kodus-static' });
const acmeDefault = pool({ poolId: 'org:acme/default', scope: 'org:acme' });
const agent37 = pool({ poolId: 'agent37-eu-perrun', provider: 'agent37', lifecycle: 'perRun', weight: 100, allowOrgs: ['kodus'], labels: { isolation: 'microvm' } });
const run = { organizationId: 'kodus', consumer: 'runtime', runId: 'r-1' };

describe('candidatePools', () => {
    it('with only static pools, placement is what it was before pools: no restriction', () => {
        expect(candidatePools([kodusStatic, acmeDefault], { ...run, organizationId: 'acme' })).toBeNull();
    });

    it('a perRun pool an org is admitted to comes first by weight, the static ones follow as the fallback, and the Run gets its bound key', () => {
        expect(candidatePools([kodusStatic, agent37], run)).toEqual({ pools: ['agent37-eu-perrun', 'kodus-static'], perRun: ['agent37-eu-perrun'], boundKey: 'run:kodus/r-1' });
    });

    it('an org the pool does not admit never sees it, so its placement stays unrestricted', () => {
        expect(candidatePools([kodusStatic, acmeDefault, agent37], { ...run, organizationId: 'acme' })).toBeNull();
    });

    it("an org's own pools go before Kodus's, and another org's pools are never candidates", () => {
        const acmePerRun = pool({ poolId: 'org:acme/agent37', scope: 'org:acme', provider: 'agent37', lifecycle: 'perRun', weight: 1 });
        const globex = pool({ poolId: 'org:globex/default', scope: 'org:globex' });
        const kodusPerRun = { ...agent37, allowOrgs: undefined };
        expect(candidatePools([kodusStatic, globex, kodusPerRun, acmeDefault, acmePerRun], { ...run, organizationId: 'acme' })?.pools).toEqual([
            'org:acme/agent37',
            'org:acme/default',
            'agent37-eu-perrun',
            'kodus-static',
        ]);
    });

    it('a cordoned pool, or one whose controller says it cannot grow, is dropped', () => {
        expect(candidatePools([kodusStatic, { ...agent37, cordoned: true }], run)).toBeNull();
        expect(candidatePools([kodusStatic, { ...agent37, scalable: false }], run)).toBeNull();
    });

    // A pool whose breaker is open or whose start budget is spent comes back by itself: a Run placed on it waits as a demand
    // (the fleet starts its host once the pool is scalable again) instead of finding no cell and failing at once.
    it('a pool that is only recovering (breaker open, start budget spent) is still a candidate, so the Run waits for its host', () => {
        const recovering = { ...agent37, scalable: false, recovering: true };
        expect(candidatePools([kodusStatic, recovering], run)).toEqual({ pools: ['agent37-eu-perrun', 'kodus-static'], perRun: ['agent37-eu-perrun'], boundKey: 'run:kodus/r-1' });
        expect(candidatePools([recovering], run)?.perRun).toEqual(['agent37-eu-perrun']);
        // Cordoned wins over recovering: an operator took the pool out.
        expect(candidatePools([kodusStatic, { ...recovering, cordoned: true }], run)).toBeNull();
    });

    it('only a claim with something to bind a host to goes to a perRun pool: a sandbox, a Run with no id, a setup with no environment never do', () => {
        expect(candidatePools([kodusStatic, agent37], { ...run, consumer: 'setup', runId: undefined })).toBeNull();
        expect(candidatePools([kodusStatic, agent37], { ...run, consumer: 'sandbox' })).toBeNull();
        expect(candidatePools([kodusStatic, agent37], { ...run, runId: undefined })).toBeNull();
    });

    it("an environment's own setup goes to a perRun pool like a Run, bound to that setup", () => {
        const setup = { organizationId: 'kodus', consumer: 'setup', setupKey: 'env-1:2026-11-27T00:00:00.000Z' };
        const boundKey = boundKeyOfSetup('kodus', setup.setupKey);
        expect(candidatePools([kodusStatic, agent37], setup)).toEqual({ pools: ['agent37-eu-perrun', 'kodus-static'], perRun: ['agent37-eu-perrun'], boundKey });
        // Only agent37: the setup still has a machine (before, placement was unrestricted and found no cell).
        expect(candidatePools([agent37], setup)).toEqual({ pools: ['agent37-eu-perrun'], perRun: ['agent37-eu-perrun'], boundKey });
        // A setup key never makes a sandbox's claim perRun.
        expect(candidatePools([kodusStatic, agent37], { ...setup, consumer: 'sandbox' })).toBeNull();
    });

    it('a pool whose isolation label does not satisfy the claim minimum is dropped', () => {
        const gvisorPerRun = { ...agent37, labels: { isolation: 'sandboxed-container' as const } };
        expect(candidatePools([kodusStatic, gvisorPerRun], { ...run, isolation: 'vm' })).toBeNull();
        expect(candidatePools([kodusStatic, agent37], { ...run, isolation: 'vm' })?.pools[0]).toBe('agent37-eu-perrun');
    });

    it('the bound key carries the org, so two orgs with the same Run id never share a host', () => {
        expect(boundKeyOfRun('a', 'r')).not.toBe(boundKeyOfRun('b', 'r'));
        expect(boundKeyOfRun('a', 'r')).toBe('run:a/r');
    });

    it("binds a template's setup host to its environment alone", () => {
        expect(boundKeyOfTemplate('a', 'e')).toBe('template:a/e');
        expect(boundKeyOfTemplate('a', 'e')).not.toBe(boundKeyOfRun('a', 'e'));
    });

    it('binds a setup host to that one setup: the next setup of the environment gets a key, and so a host, of its own', () => {
        const first = boundKeyOfSetup('a', 'env-1:2026-11-27T00:00:00.000Z');
        expect(first).toMatch(/^setup:a\/[0-9a-f]{32}$/);
        expect(boundKeyOfSetup('a', 'env-1:2026-11-27T00:00:00.000Z')).toBe(first);
        expect(boundKeyOfSetup('a', 'env-1:2026-11-27T01:00:00.000Z')).not.toBe(first);
        // Two orgs never share it, and it is never a template's key (its setup record stays the environment's).
        expect(boundKeyOfSetup('b', 'env-1:2026-11-27T00:00:00.000Z')).not.toBe(first);
        expect(templateSetupKey('a', first)).toBeNull();
    });

    it('accepts only the claim org\'s own template key for a template setup', () => {
        expect(templateSetupKey('a', 'template:a/e')).toBe('template:a/e');
        expect(templateSetupKey('a', 'template:b/e')).toBeNull();
        expect(templateSetupKey('a', 'run:a/r1')).toBeNull();
        expect(templateSetupKey('a', 'template:a/')).toBeNull();
        expect(templateSetupKey('a', 'template:a/e/x')).toBeNull();
        expect(templateSetupKey('a', undefined)).toBeNull();
    });

    describe('a suite shard (docs/runtime/e2e-suites.md section 5)', () => {
        const shard = { organizationId: 'kodus', consumer: 'suite', suiteRunId: 'sr-1', shard: 2 };

        it('gets its own perRun host: the key names the org, the suite run and the shard', () => {
            expect(boundKeyOfSuite('kodus', 'sr-1', 2)).toBe('suite:kodus/sr-1/2');
            expect(candidatePools([kodusStatic, agent37], shard)).toEqual({ pools: ['agent37-eu-perrun', 'kodus-static'], perRun: ['agent37-eu-perrun'], boundKey: 'suite:kodus/sr-1/2' });
        });

        it('two shards of one run, and two orgs with one run id, never share a host', () => {
            expect(boundKeyOfSuite('a', 'sr', 0)).not.toBe(boundKeyOfSuite('a', 'sr', 1));
            expect(boundKeyOfSuite('a', 'sr', 0)).not.toBe(boundKeyOfSuite('b', 'sr', 0));
            expect(boundKeyOfSuite('a', 'sr', 0)).not.toBe(boundKeyOfRun('a', 'sr'));
        });

        it('with no suite run or no shard there is no host to bind: placement stays unrestricted', () => {
            expect(candidatePools([kodusStatic, agent37], { ...shard, suiteRunId: undefined })).toBeNull();
            expect(candidatePools([kodusStatic, agent37], { ...shard, shard: undefined })).toBeNull();
            // A Run id alone does not make a suite shard.
            expect(candidatePools([kodusStatic, agent37], { organizationId: 'kodus', consumer: 'suite', runId: 'r-1' })).toBeNull();
        });

        it("reads a suite key back only for the claim's own org and a numeric shard", () => {
            expect(suiteKeyOf('kodus', 'suite:kodus/sr-1/2')).toEqual({ suiteRunId: 'sr-1', shard: 2 });
            expect(suiteKeyOf('acme', 'suite:kodus/sr-1/2')).toBeNull();
            expect(suiteKeyOf('kodus', 'suite:kodus/sr-1/x')).toBeNull();
            expect(suiteKeyOf('kodus', 'suite:kodus/sr-1')).toBeNull();
            expect(suiteKeyOf('kodus', 'run:kodus/r-1')).toBeNull();
            expect(suiteKeyOf('kodus', undefined)).toBeNull();
        });
    });
});

describe('a Run whose two sides do not fit one host', () => {
    const large = { memoryMb: 15_991, cpus: 8 };
    const sized = (hostClass?: { memoryMb: number; cpus: number }) => pool({ ...agent37, hostClass });
    const ask = (side: 'base' | 'pr', memoryMb: number, cpus = 4) => ({ ...run, side, sideSize: { memoryMb, cpus } });

    // Behavior: two sides of 8192 MB (16384 MB together) cannot share a host that keeps 1024 MB for the cell and holds 15991 MB.
    it('the pair does not fit when both sides together exceed the host memory less the cell reserve', () => {
        expect(pairFitsHost({ memoryMb: 8192, cpus: 4 }, large)).toBe(false);
    });

    // Behavior: two sides of 4096 MB fit the same host, so today's single host stays.
    it('the pair fits when both sides together are within the host memory less the reserve', () => {
        expect(pairFitsHost({ memoryMb: 4096, cpus: 2 }, large)).toBe(true);
    });

    // Behavior: CPU is soft. Sides small in memory but together over the host CPUs still share one host (the cell clamps the CPUs).
    it('the pair still fits when both sides together ask more CPUs than the host has', () => {
        expect(pairFitsHost({ memoryMb: 1024, cpus: 5 }, large)).toBe(true);
        expect(pairFitsHost({ memoryMb: 1024, cpus: 64 }, large)).toBe(true);
    });

    // Behavior (live case): agent37 4x32 (32768 MB, 4 vCPU), each side 14336 MB / 8 CPUs: memory 28672 <= 32768 - 1024, so one host.
    it('14336 MB / 8 CPUs per side on a 32768 MB / 4 CPU host shares one host', () => {
        const agent37x32 = { memoryMb: 32_768, cpus: 4 };
        expect(pairFitsHost({ memoryMb: 14_336, cpus: 8 }, agent37x32)).toBe(true);
        for (const side of ['base', 'pr'] as const) {
            expect(candidatePools([sized(agent37x32)], ask(side, 14_336, 8))).toEqual({ pools: ['agent37-eu-perrun'], perRun: ['agent37-eu-perrun'], boundKey: 'run:kodus/r-1' });
        }
    });

    // Behavior: memory is the hard limit; when the pair does not fit in memory it splits, however few CPUs it asks.
    it('a pair whose memory does not fit still splits, whatever its CPUs', () => {
        const agent37x32 = { memoryMb: 32_768, cpus: 4 };
        expect(pairFitsHost({ memoryMb: 16_384, cpus: 1 }, agent37x32)).toBe(false);
        expect(candidatePools([sized(agent37x32)], ask('pr', 16_384, 1))).toMatchObject({ boundKey: 'run:kodus/r-1/pr', splitSides: true });
        // A side whose memory alone exceeds the host's cannot share it either.
        expect(pairFitsHost({ memoryMb: 40_000, cpus: 1 }, agent37x32)).toBe(false);
    });

    // Behavior: with no host class known the pair is assumed to fit (never split on a guess).
    it('an unknown host class keeps one host for the Run', () => {
        expect(pairFitsHost({ memoryMb: 65_536, cpus: 32 }, undefined)).toBe(true);
    });

    // Behavior: a pair that fits gets today's single run key whichever side asks.
    it('when the pair fits, base and PR share the one key run:<org>/<run>', () => {
        for (const side of ['base', 'pr'] as const) {
            expect(candidatePools([sized(large)], ask(side, 4096, 2))).toEqual({ pools: ['agent37-eu-perrun'], perRun: ['agent37-eu-perrun'], boundKey: 'run:kodus/r-1' });
        }
    });

    // Behavior: a pair that does not fit gets one key per side, so each side has its own perRun host.
    it("when the pair does not fit, each side gets its own key (run:<org>/<run>/base and /pr)", () => {
        const base = candidatePools([sized(large)], ask('base', 8192));
        const pr = candidatePools([sized(large)], ask('pr', 8192));
        expect(base?.boundKey).toBe('run:kodus/r-1/base');
        expect(pr?.boundKey).toBe(boundKeyOfRunSide('kodus', 'r-1', 'pr'));
        expect(base?.splitSides).toBe(true);
    });

    // Behavior: the base built cold (the fair comparison for a PR's boot failure) gets a host of its own when sides are split:
    // the base's host is full with the base claim and the PR's may already be retiring.
    it('a base built cold gets its own key beside the sides when the pair does not fit one host, and the Run key when it does', () => {
        const cold = candidatePools([sized(large)], ask('cold', 8192));
        expect(cold?.boundKey).toBe(boundKeyOfRunSide('kodus', 'r-1', 'cold'));
        expect(cold?.boundKey).toBe('run:kodus/r-1/cold');
        expect(candidatePools([sized(large)], ask('cold', 4096, 2))?.boundKey).toBe('run:kodus/r-1');
    });

    // Behavior: a pool that asks for it splits every pair, even one that fits and one whose size is unknown.
    it('a pool with ownHostPerSide gives each side its own key whatever the size; a cold base too', () => {
        const own = pool({ ...agent37, hostClass: large, ownHostPerSide: true });
        expect(candidatePools([own], ask('base', 1024, 1))).toMatchObject({ boundKey: 'run:kodus/r-1/base', splitSides: true });
        expect(candidatePools([own], { ...run, side: 'pr' })).toMatchObject({ boundKey: 'run:kodus/r-1/pr', splitSides: true });
        expect(candidatePools([own], { ...run, side: 'cold' })?.boundKey).toBe('run:kodus/r-1/cold');
        // Only the first perRun pool decides; a setup or a suite shard is never split.
        expect(candidatePools([own], { organizationId: 'kodus', consumer: 'setup', setupKey: 's-1' })?.splitSides).toBeUndefined();
    });

    // Behavior: a pool with no recorded host class never splits, as before.
    it('a pool without a host class keeps the single key even for a large size', () => {
        expect(candidatePools([sized(undefined)], ask('pr', 8192))?.boundKey).toBe('run:kodus/r-1');
    });
});

describe('templateSetupHostOf', () => {
    it('names the setup host of a template build setup key of the org, and nothing for any other key', () => {
        expect(templateSetupHostOf('a', 'template:a/env-1:tpl-host-1')).toBe('tpl-host-1');
        expect(templateSetupHostOf('a', 'template:a/env-1')).toBeNull();
        expect(templateSetupHostOf('a', 'template:b/env-1:tpl-1')).toBeNull();
        expect(templateSetupHostOf('a', 'setup:a/env-1:tpl-1')).toBeNull();
        expect(templateSetupHostOf('a', 'template:a/env-1:tpl 1')).toBeNull();
        expect(templateSetupHostOf('a', undefined)).toBeNull();
    });
});
