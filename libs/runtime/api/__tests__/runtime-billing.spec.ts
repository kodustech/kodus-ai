import { GetRuntimeBillingSummaryUseCase } from '../application/use-cases/runtime-billing.use-case';
import { MACHINE_SIZE_PRESETS, MACHINE_SIZE_PRICING } from '../../contracts/machine-size';
import { currentUsageMonth } from '../domain/usage-report';
import { runtimeBillingSummary } from '../domain/runtime-billing';

const now = new Date('2026-12-31T23:59:00Z');
const month = currentUsageMonth(now);
describe('Runtime compute billing', () => {
    it.each([['free', 500], ['teams_managed_monthly', 3000], ['enterprise_byok', 6000]])('includes the %s allowance', (plan, expected) => {
        expect(runtimeBillingSummary(month, [], { valid: true, planType: String(plan), numberOfLicenses: 3 }, null).includedMinutes).toBe(expected);
    });
    it('weights every VM-minute and prices only the excess', () => {
        const usage = MACHINE_SIZE_PRESETS.map(size => ({ size, memoryMb: null, minutes: 100 }));
        expect(runtimeBillingSummary(month, usage, null, 5)).toMatchObject({ usedStandardMinutes: 1050, remainingIncludedMinutes: 0, overageUsd: 1.1, prepaidBalanceUsd: 5 });
    });
    // Behavior (2026-12-23): a claim on a host of its own records the memory that host granted (29729 MB of a 32 GB VM), which is no
    // preset's nominal memory, so every L and XL minute was billed at S's price.
    it('bills the size the environment chose, whatever memory its host granted', () => {
        const used = (size: 'small' | 'large' | null, memoryMb: number) => runtimeBillingSummary(month, [{ size, memoryMb, minutes: 10 }], null, null).usedStandardMinutes;
        expect(used('large', 29_729)).toBe(30);
        // An S environment upsized to an XL host, while no pool of its shape exists, still pays S.
        expect(used('small', 60_000)).toBe(10);
        // Claims recorded before the size was kept: the exact catalog memory, else the minimum rate.
        expect(used(null, 32_768)).toBe(30);
        expect(used(null, 29_729)).toBe(10);
    });
    it('keeps every multiplier at its size price over the S price, so included and paid minutes agree', () => {
        for (const p of MACHINE_SIZE_PRESETS) expect(MACHINE_SIZE_PRICING[p].multiplier).toBeCloseTo(MACHINE_SIZE_PRICING[p].usdPerVmMinute / MACHINE_SIZE_PRICING.small.usdPerVmMinute, 9);
    });
    it('uses the live organization license and wallet independently', async () => {
        const org = { organizationId: 'org' };
        const license = {
            validateOrganizationLicense: jest.fn().mockResolvedValue({ valid: true, planType: 'enterprise_managed', numberOfLicenses: 4, creditBalanceUsd: 3 }),
            getCreditBalance: jest.fn().mockResolvedValue({ balanceUsd: 7 }),
        };
        const reader = { billingMachineTime: jest.fn().mockResolvedValue([]) };
        const result = await new GetRuntimeBillingSummaryUseCase(reader, () => now, license).execute({ user: { organization: { uuid: 'org' } } });
        expect(license.validateOrganizationLicense).toHaveBeenCalledWith(org);
        expect(license.getCreditBalance).toHaveBeenCalledWith(org);
        expect(result).toMatchObject({ plan: 'enterprise', paidSeats: 4, includedMinutes: 8000, prepaidBalanceUsd: 7 });
    });

    it('reads this organization through now, with free allowance when billing is unavailable', async () => {
        const reader = { billingMachineTime: jest.fn().mockResolvedValue([]) };
        const useCase = new GetRuntimeBillingSummaryUseCase(reader, () => now);
        const result = await useCase.execute({ user: { organization: { uuid: 'org' } } });
        expect(reader.billingMachineTime).toHaveBeenCalledWith('org', month.start, now);
        expect(result).toMatchObject({ plan: 'free', paidSeats: 1, remainingIncludedMinutes: 500, prepaidBalanceUsd: null, period: { start: month.start.toISOString(), end: '2027-01-01T00:00:00.000Z' } });
    });
});
