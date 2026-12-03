"use client";

import { useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Page } from "@components/ui/page";
import { Button } from "@components/ui/button";
import { Label } from "@components/ui/label";
import { RadioGroup } from "@components/ui/radio-group";
import { toast } from "@components/ui/toaster/use-toast";
import type {
    MachineSizePreset,
    MachineSize as Size,
} from "@services/runtime/contracts";
import { runtimeErrorMessage } from "@services/runtime/model/errors";
import {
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
    saveTarget,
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
    const dirty = choice !== saved;
    const pending =
        hasSetup &&
        machineSizeAwaitsSetup(setting ?? "default", bootedAt);

    const save = () =>
        update.mutate(
            {
                environmentId,
                machineSize: choice === "default" ? null : choice,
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
                onError: (error) =>
                    toast({
                        variant: "danger",
                        title: "Couldn't save the machine size",
                        description: runtimeErrorMessage(error, {
                            fallback: "Try again in a moment.",
                            403: "Only the owner of the organization can change it.",
                        }),
                    }),
            },
        );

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

            <form
                className="flex flex-col gap-4"
                onSubmit={(event) => {
                    event.preventDefault();
                    if (dirty) save();
                }}>
                <RadioGroup.Root
                    aria-label="Machine size"
                    value={choice}
                    onValueChange={(value) => {
                        const o = machineSizeOption(value);
                        if (o) setChoice(o.value);
                    }}
                    disabled={!canEdit || update.isPending}
                    className="gap-2">
                    {options.map((o) => (
                        <Label
                            key={o.value}
                            className="flex cursor-pointer items-start gap-3 text-sm leading-snug">
                            <RadioGroup.Item
                                value={o.value}
                                className="mt-0.5"
                            />
                            <span className="flex flex-col gap-0.5">
                                <span className="text-text-primary">
                                    {o.label}
                                </span>
                                <span className="text-text-secondary text-xs font-normal">
                                    {o.size
                                        ? formatMachineSize(o.size)
                                        : "Uses the host configuration"}
                                </span>
                            </span>
                        </Label>
                    ))}
                </RadioGroup.Root>
                {saveTarget ? (
                    createPortal(
                        <Page.SaveActions
                            isDirty={dirty}
                            isSaving={update.isPending}
                            canSave={canEdit}
                            onReset={() => setChoice(saved)}
                            onSave={save}
                            saveLabel="Save changes"
                        />,
                        saveTarget,
                    )
                ) : (
                    <div>
                        <Button
                            type="submit"
                            size="md"
                            variant="primary"
                            disabled={!canEdit || !dirty}
                            loading={update.isPending}>
                            Save
                        </Button>
                    </div>
                )}
            </form>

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
