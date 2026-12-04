"use client";

import { useState } from "react";
import Link from "next/link";
import { Card } from "@components/ui/card";
import { useRuntimeBillingSummary } from "@services/runtime/queries";
import { ArrowUpRight, ChevronDown } from "lucide-react";
import { KODUS_CREDITS_PATH } from "src/features/ee/byok/_hooks/use-kodus-credit-balance";

const minutes = new Intl.NumberFormat("en-US", { maximumFractionDigits: 1 });
const percent = new Intl.NumberFormat("en-US", { maximumFractionDigits: 1 });
const dollars = new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
});
const resetDate = new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric",
    timeZone: "UTC",
});
const plans = { free: "Free", teams: "Teams", enterprise: "Enterprise" };

function formatReset(iso?: string): string | null {
    if (!iso) return null;
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return null;
    return `Resets ${resetDate.format(date)}`;
}

export function RuntimeBillingCard() {
    const { data } = useRuntimeBillingSummary();
    const [ratesOpen, setRatesOpen] = useState(false);

    if (!data) return null;

    const { includedMinutes, usedStandardMinutes, plan } = data;
    const rawPct =
        includedMinutes > 0 ? (usedStandardMinutes / includedMinutes) * 100 : 0;
    const barPct = Math.min(100, rawPct);
    const overAllowance = usedStandardMinutes > includedMinutes;
    const remainingMinutes = Math.max(0, includedMinutes - usedStandardMinutes);
    const resetLabel = formatReset(data.period?.end);
    const allowanceRule =
        plan === "free"
            ? `${minutes.format(includedMinutes)} min/mo`
            : `${minutes.format(includedMinutes / data.paidSeats)} min/seat/mo`;

    return (
        <section
            aria-label="Runtime compute and prepaid balance"
            className="mt-4 grid w-full grid-cols-1 gap-4 md:grid-cols-2">
            <Card
                color="lv1"
                className="flex flex-col justify-between gap-4 p-5 text-sm">
                <div className="flex flex-col gap-4">
                    <div className="flex items-start justify-between gap-3">
                        <div className="flex flex-col gap-0.5">
                            <h2 className="text-text-primary text-sm font-medium">
                                Monthly compute
                            </h2>
                            <p className="text-text-tertiary text-xs">
                                {plans[plan]} · {allowanceRule}
                            </p>
                        </div>
                        <Link
                            href="/runtime/settings/usage"
                            className="text-text-secondary hover:text-text-primary inline-flex shrink-0 items-center gap-1 text-xs font-medium transition-colors">
                            Usage
                            <ArrowUpRight className="size-3.5" />
                        </Link>
                    </div>

                    <div className="flex flex-col gap-2">
                        <div className="flex items-baseline justify-between gap-2">
                            <div className="flex items-baseline gap-1.5 tabular-nums">
                                <span className="text-text-primary text-2xl font-semibold tracking-tight">
                                    {minutes.format(usedStandardMinutes)}
                                </span>
                                <span className="text-text-tertiary text-xs">
                                    / {minutes.format(includedMinutes)} min
                                </span>
                            </div>
                            <span
                                className={`text-xs font-medium tabular-nums ${
                                    overAllowance
                                        ? "text-amber-400"
                                        : "text-text-secondary"
                                }`}>
                                {overAllowance
                                    ? `Overage ${dollars.format(data.overageUsd)}`
                                    : `${percent.format(rawPct)}% used`}
                            </span>
                        </div>

                        <div
                            role="progressbar"
                            aria-label="Monthly compute allowance used"
                            aria-valuemin={0}
                            aria-valuemax={includedMinutes}
                            aria-valuenow={Math.min(
                                usedStandardMinutes,
                                includedMinutes,
                            )}
                            className="bg-card-lv3 h-1.5 w-full overflow-hidden rounded-full">
                            <div
                                className={`h-full rounded-full transition-all ${
                                    overAllowance
                                        ? "bg-red-500"
                                        : "bg-amber-400"
                                }`}
                                style={{ width: `${barPct}%` }}
                            />
                        </div>

                        <p className="text-text-tertiary text-xs tabular-nums">
                            {overAllowance
                                ? "Included minutes exhausted. Extra usage draws from prepaid balance."
                                : `${minutes.format(remainingMinutes)} min remaining this cycle`}
                        </p>
                    </div>
                </div>

                <div className="border-card-lv3/60 flex flex-col gap-3 border-t pt-3">
                    <div className="flex items-center justify-between gap-2 text-xs">
                        <span className="text-text-tertiary">
                            {resetLabel ?? "Monthly cycle"}
                        </span>
                        <button
                            type="button"
                            aria-expanded={ratesOpen}
                            onClick={() => setRatesOpen((open) => !open)}
                            className="text-text-secondary hover:text-text-primary inline-flex items-center gap-1 font-medium transition-colors">
                            Machine rates (S–XL)
                            <ChevronDown
                                className={`size-3.5 transition-transform ${
                                    ratesOpen ? "rotate-180" : ""
                                }`}
                            />
                        </button>
                    </div>

                    {ratesOpen && (
                        <div className="flex flex-col gap-2">
                            <table
                                aria-label="Runtime machine rates"
                                className="w-full text-left text-xs tabular-nums">
                                <thead className="text-text-tertiary">
                                    <tr>
                                        <th className="py-1 font-normal">
                                            Size
                                        </th>
                                        <th className="py-1 text-right font-normal">
                                            Memory
                                        </th>
                                        <th className="py-1 text-right font-normal">
                                            vCPU
                                        </th>
                                        <th className="py-1 text-right font-normal">
                                            US$/min
                                        </th>
                                        <th className="py-1 text-right font-normal">
                                            Draw
                                        </th>
                                    </tr>
                                </thead>
                                <tbody>
                                    {data.rates.map((rate) => (
                                        <tr
                                            className="border-card-lv3/50 border-t"
                                            key={rate.preset}>
                                            <th
                                                scope="row"
                                                className="text-text-primary py-1.5 font-medium">
                                                {rate.label}
                                            </th>
                                            <td className="text-text-secondary py-1.5 text-right">
                                                {rate.memoryMb / 1024} GB
                                            </td>
                                            <td className="text-text-secondary py-1.5 text-right">
                                                {rate.cpus}
                                            </td>
                                            <td className="text-text-primary py-1.5 text-right font-medium">
                                                $
                                                {rate.usdPerVmMinute.toFixed(3)}
                                            </td>
                                            <td className="text-text-secondary py-1.5 text-right">
                                                {rate.multiplier}×
                                            </td>
                                        </tr>
                                    ))}
                                </tbody>
                            </table>
                            <p className="text-text-tertiary text-[11px] leading-relaxed">
                                Billed per second. Larger VMs consume monthly
                                minutes at their multiplier rate (M = 2×, L =
                                3×, XL = 6×).
                            </p>
                        </div>
                    )}
                </div>
            </Card>

            <Card
                color="lv1"
                className="flex flex-col justify-between gap-4 p-5 text-sm">
                <div className="flex flex-col gap-4">
                    <div className="flex items-start justify-between gap-3">
                        <div className="flex flex-col gap-0.5">
                            <h2 className="text-text-primary text-sm font-medium">
                                Prepaid balance
                            </h2>
                            <p className="text-text-tertiary text-xs">
                                Compute overage &amp; Kodus-routed models
                            </p>
                        </div>
                        <Link
                            href={KODUS_CREDITS_PATH}
                            className="border-card-lv3/60 bg-card-lv2/70 text-text-secondary hover:bg-card-lv2 hover:text-text-primary inline-flex shrink-0 items-center gap-1 rounded-lg border px-2.5 py-1 text-xs font-medium transition-colors">
                            Manage balance
                            <ArrowUpRight className="size-3.5" />
                        </Link>
                    </div>

                    <div className="flex flex-col gap-1.5">
                        <div className="flex items-baseline gap-2 tabular-nums">
                            <span className="text-text-primary text-2xl font-semibold tracking-tight">
                                {data.prepaidBalanceUsd === null
                                    ? "—"
                                    : dollars.format(data.prepaidBalanceUsd)}
                            </span>
                            {data.prepaidBalanceUsd === null && (
                                <span className="text-text-tertiary text-xs">
                                    Unavailable
                                </span>
                            )}
                        </div>
                        <p className="text-text-tertiary text-xs leading-relaxed">
                            Draws automatically after your monthly included
                            minutes are used.
                        </p>
                    </div>
                </div>

                <div className="border-card-lv3/60 flex items-center justify-between gap-2 border-t pt-3 text-xs">
                    <span className="text-text-tertiary">
                        {data.overageUsd > 0
                            ? `This month's overage: ${dollars.format(data.overageUsd)}`
                            : "No overage this cycle"}
                    </span>
                    <span className="text-text-tertiary">
                        Pay-as-you-go · USD
                    </span>
                </div>
            </Card>
        </section>
    );
}
