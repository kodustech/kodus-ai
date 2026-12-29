import { INCLUDED_MACHINE_MINUTES_PER_MONTH, MACHINE_SIZES, MACHINE_SIZE_PRESETS, MACHINE_SIZE_PRICING, type MachineSizePreset } from '../../contracts/machine-size';
import type { RuntimeBillingSummary } from '../../contracts/views/billing';
import type { UsageMonth } from './usage-report';

export interface BillingMachineTime {
    /** The size the environment chose; null on a claim recorded before it was kept, or that asked none. */
    size: MachineSizePreset | null;
    memoryMb: number | null;
    minutes: number;
}

export interface RuntimeBillingUsageReader {
    billingMachineTime(organizationId: string, start: Date, until: Date): Promise<BillingMachineTime[]>;
}

export function runtimeBillingSummary(month: UsageMonth, usage: BillingMachineTime[], license: { valid: boolean; planType?: string; numberOfLicenses?: number } | null, prepaidBalanceUsd: number | null): RuntimeBillingSummary {
    const tier = license?.valid && license.planType?.toLowerCase().split('_')[0];
    const plan = tier === 'teams' || tier === 'enterprise' ? tier : 'free';
    const seats = license?.numberOfLicenses;
    const paidSeats = seats && Number.isSafeInteger(seats) && seats > 0 ? seats : 1;
    const allowance = INCLUDED_MACHINE_MINUTES_PER_MONTH;
    const includedMinutes = plan === 'free' ? allowance.freeOrg : paidSeats * (plan === 'teams' ? allowance.teamsPerSeat : allowance.enterprisePerSeat);
    const rates = MACHINE_SIZE_PRESETS.map(preset => ({ preset, ...MACHINE_SIZES[preset], ...MACHINE_SIZE_PRICING[preset] }));
    // Billed at the size the environment chose, never at the host that served it: an S that ran on a larger machine, because no
    // S one existed, still pays S. A claim with no recorded size counts at its exact catalog memory, else at the minimum rate.
    const rateOf = (row: BillingMachineTime) => rates.find(rate => (row.size ? rate.preset === row.size : rate.memoryMb === row.memoryMb))?.multiplier ?? 1;
    const usedStandardMinutes = usage.reduce((total, row) => total + row.minutes * rateOf(row), 0);
    return {
        period: { start: month.start.toISOString(), end: month.end.toISOString() },
        plan, paidSeats, includedMinutes, usedStandardMinutes, rates, prepaidBalanceUsd,
        remainingIncludedMinutes: Math.max(0, includedMinutes - usedStandardMinutes),
        overageUsd: Math.max(0, usedStandardMinutes - includedMinutes) * MACHINE_SIZE_PRICING.small.usdPerVmMinute,
    };
}
