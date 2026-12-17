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
    formatMemoryGb,
    MACHINE_SIZE_OPTIONS,
    machineSizeChoiceLabel,
    machineSizeLabel,
    machineSizeOption,
    sameMachineSize,
    type MachineSizeChoice as Choice,
} from "@services/runtime/model/machine-size";
import { useUpdateEnvironmentSettings } from "@services/runtime/queries";
import { isSelfHosted } from "src/core/utils/self-hosted";

// The environment's Machine size setting: the size its Runs use now, the
// size a running setup moves it to, the presets to choose from
// (services/runtime/model/machine-size.ts) and the ceiling a cell in the
// org's own cloud sets. Saving a new size starts the setup on it (the API
// answers what it did in machineSizeSetup).

type Unavailable = { reason: "plan" | "unserved"; message: string };

export const MachineSizeSetting = ({
    environmentId,
    setting,
    runningAt,
    setupTarget,
    setupRunning = false,
    hasSetup,
    canEdit,
    selfHosted = false,
    selfHostedInstall = isSelfHosted,
    offer,
    setupAction,
}: {
    environmentId: string;
    /** The saved preset; null or absent: the cell's default. */
    setting?: MachineSizePreset | null;
    /** The size the environment's Runs use now (the last good setup's); null or absent: the host's default. */
    runningAt?: Size | null;
    /** While a setup is on its way: the size it boots at (absent: the saved one). */
    setupTarget?: Size | null;
    /** A setup is on its way (requested or setting up). */
    setupRunning?: boolean;
    /** A setup ran at least once, so the card says what the environment runs on. */
    hasSetup: boolean;
    canEdit: boolean;
    /** The environment runs on a cell in the org's own cloud, which sets its own ceiling. */
    selfHosted?: boolean;
    /** The whole installation is self-hosted (its sizes come from its own provider account). */
    selfHostedInstall?: boolean;
    /**
     * What the API offers: the preset a setup with none chosen boots at (null: the host's default), why each preset that
     * cannot be chosen is not offered (above the plan, or no machine that large on this installation), and the larger
     * machine a preset runs on while its own size has none.
     */
    offer?: {
        defaultPreset: MachineSizePreset | null;
        unavailable: Partial<Record<MachineSizePreset, Unavailable>>;
        runsOn?: Partial<Record<MachineSizePreset, MachineSizePreset>>;
    };
    /** Sets the environment up again, shown when the saved size is not the one it runs on and no setup moves it there. */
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
    const savedSize = machineSizeOption(
        setting ?? (offer ? unsetChoice : "default"),
    )?.size;
    // Where a running setup takes the environment: the size it was asked with, else the saved one.
    const moving = setupRunning
        ? setupTarget !== undefined
            ? setupTarget
            : savedSize
        : undefined;
    const movesThere = setupRunning && !sameMachineSize(moving, runningAt);
    // The saved size is neither what Runs use nor where a running setup goes: a setup must still move it.
    const waiting =
        hasSetup &&
        !sameMachineSize(savedSize, setupRunning ? moving : runningAt);
    const ownInstall = selfHosted || selfHostedInstall;
    const unavailableReason = (value: Choice): Unavailable | undefined =>
        value === "default" ? undefined : offer?.unavailable[value];
    const unavailableHint = (reason: Unavailable) =>
        reason.reason === "plan"
            ? "Not included in your plan"
            : ownInstall
              ? "Raise your provider account's limit or add a pool of this size"
              : "Not available yet. Contact us to turn it on";
    const savedUnavailable = unavailableReason(saved);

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
        const label = machineSizeChoiceLabel(next);
        update.mutate(
            {
                environmentId,
                machineSize: next === "default" ? null : next,
            },
            {
                onSuccess: (res) => {
                    const outcome = res?.machineSizeSetup;
                    toast({
                        variant: "success",
                        title:
                            outcome === "started"
                                ? `Moving to ${label}`
                                : "Machine size saved",
                        description:
                            outcome === "started"
                                ? "A setup on the new size started. Runs use it once the setup is done."
                                : outcome === "in_flight"
                                  ? `A setup is already running, so this one did not start. When it ends, set up again to move to ${label}.`
                                  : outcome === "not_started"
                                    ? `The setup on ${label} did not start. Set up again to move to it.`
                                    : undefined,
                    });
                },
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
            {hasSetup && (
                <div
                    className="flex flex-col gap-1.5 text-sm"
                    aria-live="polite">
                    <p className="text-text-secondary">
                        Runs on{" "}
                        <span className="text-text-primary font-medium">
                            {machineSizeLabel(runningAt)}
                        </span>
                        .
                    </p>
                    {movesThere && (
                        <p className="text-primary-light">
                            Moving to {machineSizeLabel(moving)}: the setup on
                            it is running. Runs keep the current size until it
                            is done.
                        </p>
                    )}
                    {waiting && !savedUnavailable && (
                        <div className="flex flex-wrap items-center gap-3">
                            <p className="text-warning">
                                {machineSizeChoiceLabel(saved)} is saved but not
                                in use yet.{" "}
                                {setupRunning
                                    ? "Set up again when the running setup ends to move to it."
                                    : "Set up again to move to it."}
                            </p>
                            {!setupRunning && setupAction}
                        </div>
                    )}
                </div>
            )}
            {savedUnavailable && (
                <p className="text-warning text-sm" role="status">
                    {machineSizeChoiceLabel(saved)} is saved but cannot run here
                    now, so setups and Runs do not start.{" "}
                    {savedUnavailable.reason === "plan"
                        ? "Choose a size your plan includes."
                        : ownInstall
                          ? "Choose another size, or raise your provider account's limit or add a pool of this size."
                          : "Choose another size, or contact us to turn it on."}
                </p>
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
                                    {!selfHosted && o.usableMemoryMb && (
                                        <span className="text-text-tertiary text-xs font-normal whitespace-nowrap">
                                            About{" "}
                                            {formatMemoryGb(o.usableMemoryMb)}{" "}
                                            usable by builds and services
                                        </span>
                                    )}
                                    {reason && (
                                        <span
                                            id={`machine-size-${o.value}-reason`}
                                            className="text-text-tertiary text-xs font-normal">
                                            {unavailableHint(reason)}
                                        </span>
                                    )}
                                    {!reason &&
                                        o.value !== "default" &&
                                        offer?.runsOn?.[o.value] && (
                                            <span className="text-text-tertiary text-xs font-normal">
                                                Runs on an{" "}
                                                {
                                                    machineSizeOption(
                                                        offer.runsOn[o.value]!,
                                                    )?.label
                                                }{" "}
                                                machine for now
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
                    S-min/seat/mo (2,000 on Enterprise). Usable memory is the
                    VM's RAM less what the machine keeps for itself.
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
