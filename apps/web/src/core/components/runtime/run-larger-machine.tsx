"use client";

import { usePermission } from "@services/permissions/hooks";
import { Action, ResourceType } from "@services/permissions/types";
import {
    isEnvironmentBusy,
    isRunOnlyEnvironment,
} from "@services/runtime/model/environment";
import {
    machineSizeChoiceLabel,
    machineSizeStepOf,
} from "@services/runtime/model/machine-size";
import { useRuntimeEnvironment } from "@services/runtime/queries";

import { NextMachineSize } from "./blocker-card";

// A Run whose side was killed for its memory (wantsLargerMachine): the environment's blocker card offers the next
// size, but a PR's own boot never becomes an environment blocker, so the Run page offers the same one click under
// the log. It saves the size and starts the setup on it, the same as the Machine size section.

/** A setup that finished after the Run ended: the Run's failure is older than the machine the environment has now. */
const setUpSince = (
    setup: { state: string; finishedAt?: string } | undefined,
    runEndedAt: string | undefined,
) =>
    setup?.state === "active" &&
    !!setup.finishedAt &&
    !!runEndedAt &&
    Date.parse(setup.finishedAt) > Date.parse(runEndedAt);

export const RunLargerMachine = ({
    environmentId,
    runEndedAt,
}: {
    environmentId: string;
    /** When the Run ended: a setup after it is what the next Run boots on. */
    runEndedAt?: string;
}) => {
    const environment = useRuntimeEnvironment(environmentId);
    const canManage = usePermission(
        Action.Manage,
        ResourceType.RuntimeEnvironment,
    );
    const env = environment.data ?? undefined;
    const step = env
        ? machineSizeStepOf(env.machineSize, env.machineSizeOffer)
        : undefined;
    if (!env || !step) return null;
    const offer = (recommended: boolean) => (
        <NextMachineSize
            environmentId={environmentId}
            step={step}
            recommended={recommended}
            canApply={canManage && !isRunOnlyEnvironment(env)}
            setupInFlight={isEnvironmentBusy(env)}
        />
    );
    // A setup after the Run may have kept the size the Run ran out of memory on (a "Set up again"), so the next
    // size stays on offer beside the note; with no next size, the note alone (the largest-size advice is about the
    // Run's machine, which the environment may no longer have).
    if (!isEnvironmentBusy(env) && setUpSince(env.setup, runEndedAt))
        return (
            <div className="flex flex-col gap-2">
                <p className="text-text-tertiary text-xs">
                    The environment was set up on{" "}
                    {machineSizeChoiceLabel(step.current)} after this Run. Run
                    again to boot on it.
                </p>
                {step.next && offer(false)}
            </div>
        );
    return offer(true);
};
