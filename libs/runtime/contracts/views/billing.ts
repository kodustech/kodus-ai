import type { MachineSize, MachineSizePreset, MachineSizePricingTier } from '../machine-size';

export interface RuntimeBillingSummary {
    period: { start: string; end: string };
    plan: 'free' | 'teams' | 'enterprise';
    paidSeats: number;
    includedMinutes: number;
    usedStandardMinutes: number;
    remainingIncludedMinutes: number;
    overageUsd: number;
    prepaidBalanceUsd: number | null;
    rates: Array<MachineSize & MachineSizePricingTier & { preset: MachineSizePreset }>;
}
