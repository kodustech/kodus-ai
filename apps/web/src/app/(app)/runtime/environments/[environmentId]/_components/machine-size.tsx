"use client";

import { useState, type ReactNode } from "react";
import { Label } from "@components/ui/label";
import { RadioGroup } from "@components/ui/radio-group";
import { toast } from "@components/ui/toaster/use-toast";
import type {
    MachineSizePreset,
    MachineSize as Size,
} from "@services/runtime/contracts";
import { runtimeErrorMessage } from "@services/runtime/model/errors";
import {
    formatMachinePrice,
    formatMachineSize,
    MACHINE_SIZE_OPTIONS,
    machineSizeAwaitsSetup,
    machineSizeChoiceLabel,
    machineSizeOption,
    type MachineSizeChoice as Choice,
} from "@services/runtime/model/machine-size";
import { useUpdateEnvironmentSettings } from "@services/runtime/queries";

// The environment's Machine size setting: what its setups boot at now, the
// presets to choose from (services/runtime/model/machine-size.ts) and the
// ceiling a cell in the org's own cloud sets.

export const MachineSizeSetting = ({
    environmentId,
    setting,
    bootedAt,
    hasSetup,
    canEdit,
    selfHosted = false,
    setupAction,
}: {
    environmentId: string;
    /** The saved preset; null or absent: the cell's default. */
    setting?: MachineSizePreset | null;
    /** The size the last setup booted at; absent: the cell's default. */
    bootedAt?: Size;
    /** A setup ran at least once, so a saved change waits for the next one. */
    hasSetup: boolean;
    canEdit: boolean;
    /** The environment runs on a cell in the org's own cloud, which sets its own ceiling. */
    selfHosted?: boolean;
    /** Sets the environment up again, shown when the saved size is not the one it booted at. */
    setupAction?: ReactNode;
    saveTarget?: HTMLDivElement | null;
}) => {
    const options = selfHosted
        ? MACHINE_SIZE_OPTIONS
        : MACHINE_SIZE_OPTIONS.filter((o) => o.value !== "default");
    // Remounted with a new `key` when the saved value changes.
    const saved: Choice = setting ?? (selfHosted ? "default" : "small");
    const [choice, setChoice] = useState<Choice>(saved);
    const update = useUpdateEnvironmentSettings();
    const pending =
        hasSetup && machineSizeAwaitsSetup(setting ?? "default", bootedAt);

    const select = (next: Choice) => {
        if (!canEdit || next === choice || update.isPending) return;
        const previous = choice;
        setChoice(next);
        update.mutate(
            {
                environmentId,
                machineSize: next === "default" ? null : next,
            },
            {
                onSuccess: () =>
                    toast({
                        variant: "success",
                        title: "Machine size saved",
                        description: hasSetup
                            ? "It applies from the next setup."
                            : undefined,
                    }),
                onError: (error) => {
                    setChoice(previous);
                    toast({
                        variant: "danger",
                        title: "Couldn't save the machine size",
                        description: runtimeErrorMessage(error, {
                            fallback: "Try again in a moment.",
                            403: "Only the owner of the organization can change it.",
                        }),
                    });
                },
            },
        );
    };

    return (
        <div className="flex flex-col gap-4">
            {pending && (
                <div className="flex flex-wrap items-center gap-3">
                    <p className="text-warning text-sm" aria-live="polite">
                        Set up again to switch from{" "}
                        {bootedAt
                            ? formatMachineSize(bootedAt)
                            : "the host default"}{" "}
                        to {machineSizeChoiceLabel(saved)}.
                    </p>
                    {setupAction}
                </div>
            )}

            <RadioGroup.Root
                aria-label="Machine size"
                value={choice}
                onValueChange={(value) => {
                    const o = machineSizeOption(value);
                    if (o) select(o.value);
                }}
                disabled={!canEdit || update.isPending}
                className="gap-1.5">
                {options.map((o) => {
                    const active = choice === o.value;
                    return (
                        <Label
                            key={o.value}
                            className={`flex cursor-pointer items-center justify-between gap-3 rounded-lg border px-3 py-2 text-sm transition-colors ${
                                active
                                    ? "border-primary-light/60 bg-primary-light/5"
                                    : "border-card-lv3/40 hover:bg-card-lv2/50"
                            }`}>
                            <span className="flex items-center gap-2.5">
                                <RadioGroup.Item value={o.value} />
                                <span className="text-text-primary w-6 font-semibold">
                                    {o.label}
                                </span>
                                <span className="text-text-secondary text-xs font-normal whitespace-nowrap">
                                    {o.size
                                        ? formatMachineSize(o.size)
                                        : "Host configuration"}
                                </span>
                            </span>
                            {!selfHosted && o.usdPerVmMinute !== undefined && (
                                <span
                                    className={`shrink-0 font-mono text-xs whitespace-nowrap ${
                                        active
                                            ? "text-primary-light font-semibold"
                                            : "text-text-tertiary font-normal"
                                    }`}>
                                    {formatMachinePrice(o.usdPerVmMinute)}
                                </span>
                            )}
                        </Label>
                    );
                })}
            </RadioGroup.Root>

            {!selfHosted && (
                <p className="text-text-tertiary text-xs leading-relaxed">
                    Per VM-minute, billed by the second. Teams includes 1,000
                    S-min/seat/mo (2,000 on Enterprise).
                </p>
            )}
            {selfHosted && (
                <p className="text-text-tertiary text-xs">
                    Available sizes depend on the CPU and memory limits of your
                    host.
                </p>
            )}
            {!canEdit && (
                <p className="text-text-tertiary text-xs">
                    Only an organization owner can change the size.
                </p>
            )}
        </div>
    );
};
