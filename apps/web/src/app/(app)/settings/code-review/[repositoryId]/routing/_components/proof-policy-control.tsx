"use client";

import { Label } from "@components/ui/label";
import {
    Select,
    SelectContent,
    SelectItem,
    SelectTrigger,
    SelectValue,
} from "@components/ui/select";
import { Controller, useFormContext } from "react-hook-form";
import { cn } from "src/core/utils/components";

import { OverrideIndicatorForm } from "../../../_components/override";
import type { CodeReviewFormType } from "../../../_types";
import type {
    RuntimePolicy,
    RuntimePolicyDraft,
} from "./runtime-policy-preview";

const RUNTIME_POLICY_OPTIONS: readonly {
    value: RuntimePolicy;
    label: string;
}[] = [
    { value: "off", label: "Off" },
    { value: "manual", label: "On request" },
    { value: "risk", label: "When risk is found" },
    { value: "automatic", label: "All eligible PRs" },
];

const FALLBACK_LABELS: Record<"manual" | "off", string> = {
    manual: "On request",
    off: "Off",
};

export function resolvedRuntimePolicy(
    mode: RuntimePolicy | undefined,
    enabled: boolean | undefined,
    riskUnavailable: "off" | "manual" | undefined,
): RuntimePolicyDraft {
    const resolvedMode: RuntimePolicy =
        mode ??
        (enabled === false ? "off" : enabled === true ? "manual" : "off");
    return {
        policy: resolvedMode,
        fallback: riskUnavailable ?? "manual",
    };
}

export function ProofPolicyControl({
    disabled,
    policy,
}: {
    disabled: boolean;
    policy: RuntimePolicyDraft;
}) {
    const form = useFormContext<CodeReviewFormType>();
    return (
        <div className="flex flex-col gap-4">
            <Controller
                name="runtimePolicy.mode.value"
                control={form.control}
                render={({ field }) => {
                    const isDisabled = disabled || field.disabled;
                    return (
                        <div className="flex flex-wrap items-center justify-between gap-3">
                            <div
                                role="radiogroup"
                                aria-label="When to run Proof"
                                className="border-card-lv3/60 bg-background/70 inline-flex flex-wrap items-center gap-1 rounded-xl border p-1">
                                {RUNTIME_POLICY_OPTIONS.map((option) => {
                                    const active =
                                        policy.policy === option.value;
                                    const isRisk = option.value === "risk";
                                    return (
                                        <button
                                            key={option.value}
                                            type="button"
                                            role="radio"
                                            aria-checked={active}
                                            disabled={isDisabled}
                                            onClick={() => {
                                                if (isDisabled) return;
                                                field.onChange(option.value);
                                                form.setValue(
                                                    "runtimeEnabled.value",
                                                    option.value !== "off",
                                                    { shouldDirty: true },
                                                );
                                            }}
                                            className={cn(
                                                "relative inline-flex items-center gap-2 rounded-lg border px-3 py-1.5 text-xs font-medium whitespace-nowrap outline-none transition-colors focus-visible:ring-1 focus-visible:ring-primary-light/50 sm:text-[13px]",
                                                isDisabled
                                                    ? "cursor-not-allowed opacity-50"
                                                    : "cursor-pointer",
                                                active
                                                    ? isRisk
                                                        ? "border-primary-light/40 bg-primary-light/12 text-primary-light shadow-xs"
                                                        : "border-card-lv3 bg-card-lv2 text-text-primary shadow-xs"
                                                    : "text-text-tertiary hover:text-text-secondary border-transparent bg-transparent",
                                            )}>
                                            {option.label}
                                        </button>
                                    );
                                })}
                            </div>
                            <OverrideIndicatorForm
                                fieldName="runtimePolicy.mode"
                                disabled={isDisabled}
                            />
                        </div>
                    );
                }}
            />
            {policy.policy === "risk" && (
                <div className="border-card-lv3/50 bg-background/45 divide-card-lv3/35 divide-y overflow-hidden rounded-xl border text-sm">
                    <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-2.5">
                        <span className="text-text-secondary">Risk found</span>
                        <span className="text-text-primary inline-flex items-center gap-2 font-medium">
                            <span
                                aria-hidden
                                className="bg-success size-2 rounded-full"
                            />
                            Run automatically
                        </span>
                    </div>
                    <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-2.5">
                        <span className="text-text-secondary">
                            No risk found
                        </span>
                        <span className="text-text-secondary">
                            On request{" "}
                            <code className="border-card-lv3/50 bg-card-lv2 text-text-secondary ml-1 rounded-md border px-1.5 py-0.5 font-mono text-xs">
                                @kody runtime
                            </code>
                        </span>
                    </div>
                    <Controller
                        name="runtimePolicy.riskUnavailable.value"
                        control={form.control}
                        render={({ field }) => {
                            const isDisabled = disabled || field.disabled;
                            return (
                                <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-2.5">
                                    <div className="flex flex-wrap items-center gap-2">
                                        <Label
                                            htmlFor="runtime-risk-fallback"
                                            className="text-text-secondary font-normal">
                                            Assessment unavailable or off
                                        </Label>
                                        <OverrideIndicatorForm
                                            fieldName="runtimePolicy.riskUnavailable"
                                            disabled={isDisabled}
                                        />
                                    </div>
                                    <Select
                                        value={policy.fallback}
                                        disabled={isDisabled}
                                        onValueChange={(value) =>
                                            field.onChange(
                                                value as "manual" | "off",
                                            )
                                        }>
                                        <SelectTrigger
                                            id="runtime-risk-fallback"
                                            aria-label="Assessment unavailable or off"
                                            size="sm"
                                            className="min-h-8 w-40 rounded-lg text-xs">
                                            <SelectValue>
                                                {
                                                    FALLBACK_LABELS[
                                                        policy.fallback
                                                    ]
                                                }
                                            </SelectValue>
                                        </SelectTrigger>
                                        <SelectContent>
                                            <SelectItem value="manual">
                                                On request
                                            </SelectItem>
                                            <SelectItem value="off">
                                                Off
                                            </SelectItem>
                                        </SelectContent>
                                    </Select>
                                </div>
                            );
                        }}
                    />
                </div>
            )}
        </div>
    );
}
