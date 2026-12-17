import { boundKeyOfRunSide, templateSetupKey, templateSetupHostOf, boundKeyOfRun, boundKeyOfSetup, boundKeyOfSuite, boundKeyOfTemplate, candidatePools, suiteKeyOf, type PoolView } from './candidate-pools';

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
        expect(candidatePools([kodusStatic, agent37], run)).toEqual({ pools: ['agent37-eu-perrun', 'kodus-static'], perRun: ['agent37-eu-perrun'], boundKey: 'run:kodus/r-1', splitSides: true });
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
        expect(candidatePools([kodusStatic, recovering], run)).toEqual({ pools: ['agent37-eu-perrun', 'kodus-static'], perRun: ['agent37-eu-perrun'], boundKey: 'run:kodus/r-1', splitSides: true });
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

describe('the machine size is one VM of its shape', () => {
    const shape = (poolId: string, serves: PoolView['serves'], over: Partial<PoolView> = {}) => pool({ ...agent37, poolId, serves, ...over });
    const s = shape('a37-s', 'small');
    const m = shape('a37-m', 'medium');
    const l = shape('a37-l', 'large');
    const xl = shape('a37-xl', 'xlarge');
    const sized = (memoryMb: number, cpus: number, side: 'base' | 'pr' | 'cold' = 'pr') => ({ ...run, side, size: { memoryMb, cpus } });

    // Behavior (dev 2026-12-16): every Run landed on the one 4x32 pool whatever its size; each preset goes to the pool of its shape.
    it('a sized Run goes only to the perRun pool whose shape is its preset, even when a heavier pool weighs more', () => {
        const pools = [shape('a37-l', 'large', { weight: 900 }), s, m, xl, kodusStatic];
        expect(candidatePools(pools, sized(8_192, 4))).toEqual({ pools: ['a37-s', 'kodus-static'], perRun: ['a37-s'], boundKey: 'run:kodus/r-1/pr', splitSides: true });
        expect(candidatePools(pools, sized(16_384, 4))?.perRun).toEqual(['a37-m']);
        expect(candidatePools(pools, sized(32_768, 4))?.perRun).toEqual(['a37-l']);
        expect(candidatePools(pools, sized(65_536, 8))?.perRun).toEqual(['a37-xl']);
    });

    // Behavior: a recipe size between two presets takes the smallest VM that holds it.
    it('a size between presets takes the smallest shape that holds it', () => {
        expect(candidatePools([s, m, l], sized(4_096, 2))?.perRun).toEqual(['a37-s']);
        expect(candidatePools([s, m, l], sized(12_000, 4))?.perRun).toEqual(['a37-m']);
        expect(candidatePools([s, m, l], sized(8_192, 8))?.perRun).toEqual([]);
    });

    // Behavior: a setup and a suite shard of the environment also go to the pool of its shape.
    it('a setup and a suite shard of a sized environment go to the pool of its shape', () => {
        expect(candidatePools([s, l], { organizationId: 'kodus', consumer: 'setup', setupKey: 'k-1', size: { memoryMb: 32_768, cpus: 4 } })?.perRun).toEqual(['a37-l']);
        expect(candidatePools([s, l], { organizationId: 'kodus', consumer: 'suite', suiteRunId: 'sr', shard: 0, size: { memoryMb: 8_192, cpus: 4 } })?.perRun).toEqual(['a37-s']);
    });

    // Behavior: no pool of the shape is a refusal said as such, never a host of another shape.
    it('a size no pool serves is unserved, never placed on another shape', () => {
        expect(candidatePools([s, m], sized(32_768, 4))).toEqual({ pools: [], perRun: [], sizeUnserved: true });
        expect(candidatePools([s, m, l], sized(131_072, 16))).toEqual({ pools: [], perRun: [], sizeUnserved: true });
        // A static pool still takes it, as when no perRun pool admits the claim.
        expect(candidatePools([s, kodusStatic], sized(32_768, 4))).toBeNull();
        // A pool of unknown shape (fake) takes any size, as before.
        expect(candidatePools([s, shape('fake', undefined, { provider: 'fake' })], sized(32_768, 4))?.perRun).toEqual(['fake']);
        // No size asked (a record from before sizes): the default preset S when a pool serves it, the shape its template is on.
        expect(candidatePools([s, shape('a37-l', 'large', { weight: 900 })], { ...run, side: 'pr' })?.perRun).toEqual(['a37-s']);
        // With no S pool: any shape, by weight, as before.
        expect(candidatePools([m, shape('a37-l', 'large', { weight: 900 })], { ...run, side: 'pr' })?.perRun).toEqual(['a37-l', 'a37-m']);
    });

    // Behavior: two sides never share a VM; each side, and a base built cold, has a key of its own.
    it('every Run side on a perRun pool has its own key, whatever its size; a setup or a shard is never split', () => {
        expect(candidatePools([s], sized(1_024, 1, 'base'))).toMatchObject({ boundKey: boundKeyOfRunSide('kodus', 'r-1', 'base'), splitSides: true });
        expect(candidatePools([s], { ...run, side: 'pr' })).toMatchObject({ boundKey: 'run:kodus/r-1/pr', splitSides: true });
        expect(candidatePools([s], sized(8_192, 4, 'cold'))?.boundKey).toBe('run:kodus/r-1/cold');
        expect(candidatePools([s], { organizationId: 'kodus', consumer: 'setup', setupKey: 's-1' })?.splitSides).toBeUndefined();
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
