import { INCLUDED_MACHINE_MINUTES_PER_MONTH, MACHINE_SIZES, MACHINE_SIZE_PRESETS, MACHINE_SIZE_PRICING } from '../../contracts/machine-size';
import type { RuntimeBillingSummary } from '../../contracts/views/billing';
import type { UsageMonth } from './usage-report';

export interface BillingMachineTime {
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
    // Older claims without a catalog size consume at the minimum rate.
    const usedStandardMinutes = usage.reduce((total, row) => total + row.minutes * (rates.find(rate => rate.memoryMb === row.memoryMb)?.multiplier ?? 1), 0);
    return {
        period: { start: month.start.toISOString(), end: month.end.toISOString() },
        plan, paidSeats, includedMinutes, usedStandardMinutes, rates, prepaidBalanceUsd,
        remainingIncludedMinutes: Math.max(0, includedMinutes - usedStandardMinutes),
        overageUsd: Math.max(0, usedStandardMinutes - includedMinutes) * MACHINE_SIZE_PRICING.small.usdPerVmMinute,
    };
}
