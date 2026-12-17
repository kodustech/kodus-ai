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
    offer,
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
    /**
     * What the API offers: the preset a setup with none chosen boots at (null: the host's default), and why each
     * preset that cannot be chosen is not offered (above the plan, or no machine of that size on this installation).
     */
    offer?: {
        defaultPreset: MachineSizePreset | null;
        unavailable: Partial<
            Record<
                MachineSizePreset,
                { reason: "plan" | "unserved"; message: string }
            >
        >;
    };
    /** Sets the environment up again, shown when the saved size is not the one it booted at. */
    setupAction?: ReactNode;
    saveTarget?: HTMLDivElement | null;
}) => {
    // None chosen boots at the API's default preset (S on Kodus Cloud); "Host default" is offered only where none
    // chosen means the host's own size.
    const unsetChoice: Choice = offer
        ? (offer.defaultPreset ?? "default")
        : selfHosted
          ? "default"
          : "small";
    const options = MACHINE_SIZE_OPTIONS.filter(
        (o) => o.value !== "default" || unsetChoice === "default",
    );
    // Remounted with a new `key` when the saved value changes.
    const saved: Choice = setting ?? unsetChoice;
    const [choice, setChoice] = useState<Choice>(saved);
    const update = useUpdateEnvironmentSettings();
    // Unset with no word from the API boots at the host's default, whatever the card selects.
    const pending =
        hasSetup &&
        machineSizeAwaitsSetup(
            setting ?? (offer ? unsetChoice : "default"),
            bootedAt,
        );
    const unavailableReason = (value: Choice) =>
        value === "default" ? undefined : offer?.unavailable[value];

    const select = (next: Choice) => {
        if (
            !canEdit ||
            next === choice ||
            update.isPending ||
            unavailableReason(next)
        )
            return;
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
                    const reason = unavailableReason(o.value);
                    return (
                        <Label
                            key={o.value}
                            title={reason?.message}
                            className={`flex items-center justify-between gap-3 rounded-lg border px-3 py-2 text-sm transition-colors ${
                                reason
                                    ? "border-card-lv3/40 cursor-not-allowed opacity-60"
                                    : active
                                      ? "border-primary-light/60 bg-primary-light/5 cursor-pointer"
                                      : "border-card-lv3/40 hover:bg-card-lv2/50 cursor-pointer"
                            }`}>
                            <span className="flex min-w-0 items-center gap-2.5">
                                <RadioGroup.Item
                                    value={o.value}
                                    disabled={!!reason}
                                    aria-describedby={
                                        reason
                                            ? `machine-size-${o.value}-reason`
                                            : undefined
                                    }
                                />
                                <span className="text-text-primary w-6 font-semibold">
                                    {o.label}
                                </span>
                                <span className="flex min-w-0 flex-col">
                                    <span className="text-text-secondary text-xs font-normal whitespace-nowrap">
                                        {o.size
                                            ? formatMachineSize(o.size)
                                            : "Host configuration"}
                                        {o.value === unsetChoice &&
                                            o.value !== "default" &&
                                            " · Default"}
                                    </span>
                                    {reason && (
                                        <span
                                            id={`machine-size-${o.value}-reason`}
                                            className="text-text-tertiary text-xs font-normal">
                                            {reason.reason === "plan"
                                                ? "Not included in your plan"
                                                : "Not available on this installation"}
                                        </span>
                                    )}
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
