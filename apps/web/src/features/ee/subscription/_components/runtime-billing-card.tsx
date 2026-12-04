"use client";

import Link from "next/link";
import { Card } from "@components/ui/card";
import { useRuntimeBillingSummary } from "@services/runtime/queries";
import { KODUS_CREDITS_PATH } from "src/features/ee/byok/_hooks/use-kodus-credit-balance";

const minutes = new Intl.NumberFormat("en-US", { maximumFractionDigits: 1 });
const dollars = new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
});
const plans = { free: "Free", teams: "Teams", enterprise: "Enterprise" };

export function RuntimeBillingCard() {
    const { data } = useRuntimeBillingSummary();
    if (!data) return null;
    const { includedMinutes, usedStandardMinutes, plan } = data;
    const pct =
        includedMinutes > 0
            ? Math.min(100, (usedStandardMinutes / includedMinutes) * 100)
            : 0;
    const overAllowance = usedStandardMinutes > includedMinutes;
    return (
        <Card color="lv1" className="mt-4 w-full gap-4 p-5 text-sm">
            <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="flex flex-col gap-0.5">
                    <h2 className="text-text-primary text-sm font-medium">
                        Runtime compute
                    </h2>
                    <p className="text-text-tertiary text-xs">
                        Included monthly allowance and pay-as-you-go VM rates.
                    </p>
                </div>
                <Link
                    href="/runtime/settings/usage"
                    className="border-card-lv3/60 bg-card-lv2/70 text-text-secondary hover:bg-card-lv2 hover:text-text-primary inline-flex items-center gap-1 rounded-lg border px-2.5 py-1 text-xs font-medium transition-colors">
                    Usage breakdown ↗
                </Link>
            </div>
            <div className="flex flex-col gap-2">
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                    <p className="text-text-primary font-medium tabular-nums">
                        {minutes.format(usedStandardMinutes)} /{" "}
                        {minutes.format(includedMinutes)} S-min used this month
                    </p>
                    <p className="text-text-secondary text-xs">
                        {plans[plan]} ·{" "}
                        {plan === "free"
                            ? `${minutes.format(includedMinutes)} S-min/mo`
                            : `${minutes.format(includedMinutes / data.paidSeats)} S-min/seat/mo`}
                    </p>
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
                    className="bg-card-lv3 h-2 w-full overflow-hidden rounded-full">
                    <div
                        className={`h-full rounded-full transition-all ${overAllowance ? "bg-red-500" : "bg-amber-400"}`}
                        style={{ width: `${pct}%` }}
                    />
                </div>
                {data.overageUsd > 0 && (
                    <p className="text-xs font-medium text-amber-400 tabular-nums">
                        Usage above allowance: {dollars.format(data.overageUsd)}
                    </p>
                )}
            </div>
            <div className="border-card-lv3/60 flex flex-wrap items-center justify-between gap-2 border-t pt-4">
                <div className="flex flex-col gap-0.5">
                    <span className="text-text-primary">
                        Prepaid balance
                        <strong className="ml-2 font-medium tabular-nums">
                            {data.prepaidBalanceUsd === null
                                ? "Unavailable"
                                : dollars.format(data.prepaidBalanceUsd)}
                        </strong>
                    </span>
                    <span className="text-text-tertiary text-xs">
                        Draws automatically after monthly included minutes.
                    </span>
                </div>
                <Link
                    href={KODUS_CREDITS_PATH}
                    className="border-card-lv3/60 bg-card-lv2/70 text-text-secondary hover:bg-card-lv2 hover:text-text-primary inline-flex items-center gap-1 rounded-lg border px-2.5 py-1 text-xs font-medium transition-colors">
                    Manage balance ↗
                </Link>
            </div>
            <div className="border-card-lv3/60 border-t pt-3">
                <table
                    aria-label="Runtime machine rates"
                    className="w-full text-left text-xs tabular-nums">
                    <thead className="text-text-tertiary">
                        <tr>
                            <th className="py-1.5 font-normal">Size</th>
                            <th className="py-1.5 text-right font-normal">
                                Memory
                            </th>
                            <th className="py-1.5 text-right font-normal">
                                vCPU
                            </th>
                            <th className="py-1.5 text-right font-normal">
                                US$/VM-min
                            </th>
                            <th className="py-1.5 text-right font-normal">
                                Allowance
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
                                    className="text-text-primary py-2 font-medium">
                                    {rate.label}
                                </th>
                                <td className="text-text-secondary py-2 text-right">
                                    {rate.memoryMb / 1024} GB
                                </td>
                                <td className="text-text-secondary py-2 text-right">
                                    {rate.cpus}
                                </td>
                                <td className="text-text-primary py-2 text-right font-medium">
                                    ${rate.usdPerVmMinute.toFixed(3)}
                                </td>
                                <td className="text-text-secondary py-2 text-right">
                                    {rate.multiplier}×
                                </td>
                            </tr>
                        ))}
                    </tbody>
                </table>
            </div>
        </Card>
    );
}
