import { GetRuntimeBillingSummaryUseCase } from '../application/use-cases/runtime-billing.use-case';
import { currentUsageMonth } from '../domain/usage-report';
import { runtimeBillingSummary } from '../domain/runtime-billing';

const now = new Date('2026-12-31T23:59:00Z');
const month = currentUsageMonth(now);
describe('Runtime compute billing', () => {
    it.each([['free', 500], ['teams_managed_monthly', 3000], ['enterprise_byok', 6000]])('includes the %s allowance', (plan, expected) => {
        expect(runtimeBillingSummary(month, [], { valid: true, planType: String(plan), numberOfLicenses: 3 }, null).includedMinutes).toBe(expected);
    });
    it('weights every VM-minute and prices only the excess', () => {
        const usage = [8192, 16384, 32768, 65536].map(memoryMb => ({ memoryMb, minutes: 50 }));
        expect(runtimeBillingSummary(month, usage, null, 5)).toMatchObject({ usedStandardMinutes: 600, remainingIncludedMinutes: 0, overageUsd: 0.1, prepaidBalanceUsd: 5 });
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
