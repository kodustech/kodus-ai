import { defaultMachineSize, machineSizeUnavailable, MachineSizeUnavailableError, parseMachineSizeSetting, runsOnOf, servedPresetsOf, sizeServed } from '../domain/machine-size-plan';

const plan = { maxPreset: 'xlarge' as const };

// The environment's size IS a VM shape: a preset is offered when placement runs it, on a pool of its shape or a larger one.
describe('machine size against the pools the installation has', () => {
    it("the presets served are the perRun pools' shapes whose account holds a Run's two VMs; unknown when a pool has no shape or there is none", () => {
        expect(servedPresetsOf([{ poolId: 's', serves: 'small' }, { poolId: 'l', serves: 'large', maxHosts: 2 }])).toEqual(new Set(['small', 'large']));
        // Dev account: 40 GB awake holds one 32 GB VM, never a Run's two.
        expect(servedPresetsOf([{ poolId: 's', serves: 'small', maxHosts: 5 }, { poolId: 'l', serves: 'large', maxHosts: 1 }, { poolId: 'xl', serves: 'xlarge', maxHosts: 0 }])).toEqual(new Set(['small']));
        expect(servedPresetsOf([{ poolId: 's', serves: 'small' }, { poolId: 'fake' }])).toBeNull();
        expect(servedPresetsOf([])).toBeNull();
    });

    it('offers a preset a pool of its shape or a larger one runs, under the plan, and refuses the rest with why', () => {
        const served = new Set(['small', 'medium', 'large'] as const);
        expect(machineSizeUnavailable(plan, 'large', served)).toBeNull();
        expect(machineSizeUnavailable(plan, 'xlarge', served)).toEqual({ reason: 'unserved', message: 'XL is not available here: no machine of that size or larger can run a Run.' });
        expect(machineSizeUnavailable({ maxPreset: 'medium' }, 'large', served)).toMatchObject({ reason: 'plan' });
        expect(() => parseMachineSizeSetting(plan, 'xlarge', served)).toThrow(MachineSizeUnavailableError);
        expect(parseMachineSizeSetting(plan, 'large', served)).toBe('large');
        // Nothing known of the pools: only the plan bounds it.
        expect(parseMachineSizeSetting(plan, 'xlarge', null)).toBe('xlarge');
    });

    it("a size is served when the preset whose VM holds it runs, on its own shape or a larger one", () => {
        const served = new Set(['small', 'large'] as const);
        expect(sizeServed({ memoryMb: 32_768, cpus: 4 }, served)).toBe(true);
        // M has no pool: it runs on L.
        expect(sizeServed({ memoryMb: 12_000, cpus: 4 }, served)).toBe(true);
        expect(sizeServed({ memoryMb: 65_536, cpus: 8 }, served)).toBe(false);
        expect(sizeServed({ memoryMb: 4_096, cpus: 2 }, served)).toBe(true);
        expect(sizeServed({ memoryMb: 131_072, cpus: 16 }, served)).toBe(false);
        expect(sizeServed({ memoryMb: 131_072, cpus: 16 }, null)).toBe(true);
    });

    it('an unset size is S when anything runs it; the host default on own cells, when nothing runs, or nothing is known', () => {
        expect(defaultMachineSize({ ownCells: false, served: new Set(['small', 'large']) })).toBe('small');
        expect(defaultMachineSize({ ownCells: true, served: new Set(['small']) })).toBeNull();
        // Prod before the pools of every shape: S runs on L.
        expect(defaultMachineSize({ ownCells: false, served: new Set(['large']) })).toBe('small');
        expect(defaultMachineSize({ ownCells: false, served: new Set() })).toBeNull();
        expect(defaultMachineSize({ ownCells: false, served: null })).toBeNull();
    });

    // Behavior (rollout): prod had one 4x32 pool and S environments, and refused every S and M Run. The offer says what
    // placement does: S and M run on L, XL is refused, a size is never moved down.
    it('says the shape a preset runs on while its own has no pool, and never a smaller one', () => {
        const onlyL = servedPresetsOf([{ poolId: 'l', serves: 'large', maxHosts: 4 }]);
        expect(runsOnOf('small', onlyL)).toBe('large');
        expect(runsOnOf('medium', onlyL)).toBe('large');
        expect(runsOnOf('large', onlyL)).toBe('large');
        expect(runsOnOf('xlarge', onlyL)).toBeNull();
        expect(machineSizeUnavailable(plan, 'small', onlyL)).toBeNull();
        expect(machineSizeUnavailable(plan, 'xlarge', onlyL)).toMatchObject({ reason: 'unserved' });
        expect(runsOnOf('xlarge', null)).toBe('xlarge');
    });
});
