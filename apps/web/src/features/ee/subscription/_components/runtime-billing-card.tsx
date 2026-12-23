"use client";

import { useState } from "react";
import Link from "next/link";
import { Card } from "@components/ui/card";
import { useRuntimeBillingSummary } from "@services/runtime/queries";
import { ArrowUpRight, ChevronDown } from "lucide-react";

const minutes = new Intl.NumberFormat("en-US", { maximumFractionDigits: 1 });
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
    const barPct =
        includedMinutes > 0
            ? Math.min(100, (usedStandardMinutes / includedMinutes) * 100)
            : 0;
    const overAllowance = usedStandardMinutes > includedMinutes;
    const resetLabel = formatReset(data.period?.end);
    const allowanceRule =
        plan === "free"
            ? `${minutes.format(includedMinutes)} min/mo`
            : `${minutes.format(includedMinutes / data.paidSeats)} min/seat/mo`;

    return (
        <Card
            color="lv1"
            className="mt-4 flex w-full flex-col gap-2.5 px-5 py-4 text-sm">
            <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-baseline gap-2">
                    <h2 className="text-text-primary text-sm font-medium">
                        Included compute
                    </h2>
                    <span className="text-text-tertiary text-xs">
                        {plans[plan]} · {allowanceRule}
                    </span>
                </div>
                <div className="flex items-center gap-3 text-xs tabular-nums">
                    <span className="text-text-primary font-medium">
                        {minutes.format(usedStandardMinutes)}
                        <span className="text-text-tertiary font-normal">
                            {" "}
                            / {minutes.format(includedMinutes)} min
                        </span>
                    </span>
                    <Link
                        href="/runtime/settings/usage"
                        className="text-text-secondary hover:text-text-primary inline-flex items-center gap-0.5 transition-colors">
                        Usage
                        <ArrowUpRight className="size-3.5" />
                    </Link>
                </div>
            </div>

            <div
                role="progressbar"
                aria-label="Monthly compute allowance used"
                aria-valuemin={0}
                aria-valuemax={includedMinutes}
                aria-valuenow={Math.min(usedStandardMinutes, includedMinutes)}
                className="bg-card-lv3 h-1.5 w-full overflow-hidden rounded-full">
                <div
                    className={`h-full rounded-full transition-all ${
                        overAllowance ? "bg-red-500" : "bg-amber-400"
                    }`}
                    style={{ width: `${barPct}%` }}
                />
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <span
                    className={
                        overAllowance
                            ? "font-medium text-amber-400 tabular-nums"
                            : "text-text-tertiary"
                    }>
                    {overAllowance
                        ? `Overage ${dollars.format(data.overageUsd)} · draws from prepaid balance`
                        : (resetLabel ?? "Monthly cycle")}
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
                <div className="border-card-lv3/60 mt-1 flex flex-col gap-2 border-t pt-3">
                    <table
                        aria-label="Runtime machine rates"
                        className="w-full text-left text-xs tabular-nums">
                        <thead className="text-text-tertiary">
                            <tr>
                                <th className="py-1 font-normal">Size</th>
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
                                        ${rate.usdPerVmMinute.toFixed(3)}
                                    </td>
                                    <td className="text-text-secondary py-1.5 text-right">
                                        {rate.multiplier}×
                                    </td>
                                </tr>
                            ))}
                        </tbody>
                    </table>
                    <p className="text-text-tertiary text-[11px] leading-relaxed">
                        Billed per second. Larger VMs draw faster from included
                        minutes (
                        {data.rates
                            .filter((rate) => rate.multiplier !== 1)
                            .map((rate) => `${rate.label} = ${rate.multiplier}×`)
                            .join(", ")}
                        ).
                    </p>
                </div>
            )}
        </Card>
    );
}
