import { defaultMachineSize, largestOfferedPreset, machineGrantOf, MachineSizeUnavailableError, parseMachineSizeSetting } from '../domain/machine-size-plan';

const plan = { maxPreset: 'xlarge' as const };

describe('machine size against the hosts', () => {
    it('a pool with live cells grants what they announce; one without, its host class less the reserve; the largest wins', () => {
        expect(machineGrantOf({ cells: [{ poolId: 'a', memoryMb: 29_729, cpus: 8 }], pools: [{ poolId: 'a', hostMemoryMb: 32_768 }] })).toEqual({ memoryMb: 29_729, cpus: 8 });
        expect(machineGrantOf({ cells: [], pools: [{ poolId: 'a', hostMemoryMb: 32_768 }] })).toEqual({ memoryMb: 31_744 });
        expect(machineGrantOf({ cells: [{ poolId: 'a', memoryMb: 29_729, cpus: 8 }], pools: [{ poolId: 'b', hostMemoryMb: 65_536 + 1_024 }] })).toEqual({ memoryMb: 65_536 });
        expect(machineGrantOf({ cells: [], pools: [] })).toBeNull();
    });

    it('offers the largest preset under the plan and the hosts, and refuses the rest with why', () => {
        const grant = { memoryMb: 29_729, cpus: 8 };
        expect(largestOfferedPreset(plan, grant)).toBe('medium');
        expect(largestOfferedPreset({ maxPreset: 'small' }, grant)).toBe('small');
        expect(largestOfferedPreset(plan, { memoryMb: 4_096 })).toBeNull();
        expect(() => parseMachineSizeSetting(plan, 'large', grant)).toThrow(MachineSizeUnavailableError);
        expect(parseMachineSizeSetting(plan, 'medium', grant)).toBe('medium');
        // Nothing known of the hosts: only the plan bounds it.
        expect(parseMachineSizeSetting(plan, 'xlarge', null)).toBe('xlarge');
    });

    it('an unset size is S on the Kodus fleet, the host default on own cells, when S does not fit or nothing is known', () => {
        expect(defaultMachineSize({ ownCells: false, grant: { memoryMb: 29_729, cpus: 8 } })).toBe('small');
        expect(defaultMachineSize({ ownCells: true, grant: { memoryMb: 29_729, cpus: 8 } })).toBeNull();
        expect(defaultMachineSize({ ownCells: false, grant: { memoryMb: 6_000, cpus: 8 } })).toBeNull();
        expect(defaultMachineSize({ ownCells: false, grant: null })).toBeNull();
    });
});
