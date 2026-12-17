import { defaultMachineSize, machineSizeUnavailable, MachineSizeUnavailableError, parseMachineSizeSetting, servedPresetsOf, sizeServed } from '../domain/machine-size-plan';

const plan = { maxPreset: 'xlarge' as const };

// The environment's size IS a VM shape: a preset is offered when a perRun pool the org may use serves that shape.
describe('machine size against the pools the installation has', () => {
    it("the presets served are the perRun pools' shapes whose account holds a Run's two VMs; unknown when a pool has no shape or there is none", () => {
        expect(servedPresetsOf([{ poolId: 's', serves: 'small' }, { poolId: 'l', serves: 'large', maxHosts: 2 }])).toEqual(new Set(['small', 'large']));
        // Dev account: 40 GB awake holds one 32 GB VM, never a Run's two.
        expect(servedPresetsOf([{ poolId: 's', serves: 'small', maxHosts: 5 }, { poolId: 'l', serves: 'large', maxHosts: 1 }, { poolId: 'xl', serves: 'xlarge', maxHosts: 0 }])).toEqual(new Set(['small']));
        expect(servedPresetsOf([{ poolId: 's', serves: 'small' }, { poolId: 'fake' }])).toBeNull();
        expect(servedPresetsOf([])).toBeNull();
    });

    it('offers a preset a pool serves, under the plan, and refuses the rest with why', () => {
        const served = new Set(['small', 'medium', 'large'] as const);
        expect(machineSizeUnavailable(plan, 'large', served)).toBeNull();
        expect(machineSizeUnavailable(plan, 'xlarge', served)).toEqual({ reason: 'unserved', message: 'XL is not available on this installation.' });
        expect(machineSizeUnavailable({ maxPreset: 'medium' }, 'large', served)).toMatchObject({ reason: 'plan' });
        expect(() => parseMachineSizeSetting(plan, 'xlarge', served)).toThrow(MachineSizeUnavailableError);
        expect(parseMachineSizeSetting(plan, 'large', served)).toBe('large');
        // Nothing known of the pools: only the plan bounds it.
        expect(parseMachineSizeSetting(plan, 'xlarge', null)).toBe('xlarge');
    });

    it("a size is served when the preset whose VM holds it is", () => {
        const served = new Set(['small', 'large'] as const);
        expect(sizeServed({ memoryMb: 32_768, cpus: 4 }, served)).toBe(true);
        expect(sizeServed({ memoryMb: 12_000, cpus: 4 }, served)).toBe(false);
        expect(sizeServed({ memoryMb: 4_096, cpus: 2 }, served)).toBe(true);
        expect(sizeServed({ memoryMb: 131_072, cpus: 16 }, served)).toBe(false);
        expect(sizeServed({ memoryMb: 131_072, cpus: 16 }, null)).toBe(true);
    });

    it('an unset size is S when a pool serves it; the host default on own cells, when S is not served, or nothing is known', () => {
        expect(defaultMachineSize({ ownCells: false, served: new Set(['small', 'large']) })).toBe('small');
        expect(defaultMachineSize({ ownCells: true, served: new Set(['small']) })).toBeNull();
        expect(defaultMachineSize({ ownCells: false, served: new Set(['large']) })).toBeNull();
        expect(defaultMachineSize({ ownCells: false, served: null })).toBeNull();
    });
});
