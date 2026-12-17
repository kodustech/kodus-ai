// The plan's machine size ceiling, the way pool.ts bounds the warm pool: a
// bigger machine costs more per minute, so the plan names the largest preset
// an admin may choose. The cell bounds it once more with its own maximum
// (resources/size_unavailable). The ceiling holds for every environment: the
// hub may place an org's claim on a shared cell when its own cells are full,
// so an org with its own cells is not exempt from the plan here.
//
// The installation bounds it too: the environment's size IS a VM shape, so a
// preset is offered only when the shape rule placement uses runs it
// (contracts/machine-size.ts shapeFor over runnableShapesOf): a perRun pool
// of its shape, or of a larger one (an upsize, said on the screen as "runs on
// L"), whose account holds a Run's two VMs. One nothing runs is refused when
// it is saved and disabled on the screen (`unserved`), so it never asks for a
// VM nothing can make. The claim gets the whole VM, whatever its cell grants.

import { DEFAULT_MACHINE_SIZE_PRESET, MACHINE_SIZE_PRESETS, MACHINE_SIZE_PRICING, presetOfSize, runnableShapesOf, shapeFor, type MachineSize, type MachineSizePreset } from '@libs/runtime/contracts/machine-size';

export interface RuntimeMachineSizePlan {
    /** The largest preset an admin may choose (API_RUNTIME_MACHINE_SIZE_MAX). */
    maxPreset: MachineSizePreset;
}

/** A perRun pool the org may use, as the API reads it: the preset its VM shape is (absent: unknown), and the hosts its account holds awake at once. */
export interface MachineShapePool {
    poolId: string;
    serves?: MachineSizePreset;
    maxHosts?: number | null;
}

export { RUN_VMS } from '@libs/runtime/contracts/machine-size';

/**
 * The shapes the installation runs for the org (`runnableShapesOf`, the set placement reads): those of the perRun pools it may
 * use whose account holds a Run's two VMs at once (or whose limit is unknown). null: nothing known (no perRun pool, or one of
 * unknown shape), so only the plan bounds the size, as before pools had shapes.
 */
export function servedPresetsOf(pools: readonly MachineShapePool[]): Set<MachineSizePreset> | null {
    if (!pools.length || pools.some((p) => p.serves === undefined)) return null;
    return runnableShapesOf(pools);
}

export { DEFAULT_MACHINE_SIZE_PRESET };

// The presets are listed smallest first, so their position is their order.
const rank = (preset: MachineSizePreset) => MACHINE_SIZE_PRESETS.indexOf(preset);

/** The shape a preset runs on (`shapeFor`): its own, or the smallest larger one served; null: nothing as large. Unknown (null served): its own. */
export function runsOnOf(preset: MachineSizePreset, served: Set<MachineSizePreset> | null | undefined): MachineSizePreset | null {
    return served ? shapeFor(preset, served) : preset;
}

/** A size is served when the shape rule runs the preset whose VM holds it (`presetOfSize`), on its own shape or a larger one. Unknown (null): served. */
export function sizeServed(size: MachineSize, served: Set<MachineSizePreset> | null | undefined): boolean {
    if (!served) return true;
    return shapeFor(presetOfSize(size), served) !== null;
}

/** The sentence an unserved preset is refused with. The screen adds what the customer can do (contact Kodus, or raise the account's limit). */
export const unservedMessage = (preset: MachineSizePreset) => `${MACHINE_SIZE_PRICING[preset].label} is not available here: no machine of that size or larger can run a Run.`;

/** Why a preset cannot be chosen: above the plan's ceiling, or no pool of the installation serves its VM shape; null when it can. */
export function machineSizeUnavailable(plan: RuntimeMachineSizePlan, preset: MachineSizePreset, served: Set<MachineSizePreset> | null | undefined): { reason: 'plan' | 'unserved'; message: string } | null {
    const label = MACHINE_SIZE_PRICING[preset].label;
    if (rank(preset) > rank(plan.maxPreset)) return { reason: 'plan', message: `${label} is above this plan's largest size (${MACHINE_SIZE_PRICING[plan.maxPreset].label}).` };
    if (runsOnOf(preset, served) === null) return { reason: 'unserved', message: unservedMessage(preset) };
    return null;
}

/**
 * The size the setup asks for: the admin's choice under the plan's ceiling,
 * or none (the cell's default). Read at request time, so a plan lowered after
 * the choice was saved boots at the plan's largest instead of a size the
 * plan no longer pays for.
 */
export function effectiveMachineSize(plan: RuntimeMachineSizePlan, setting: MachineSizePreset | null | undefined): MachineSizePreset | null {
    if (!setting) return null;
    return rank(setting) > rank(plan.maxPreset) ? plan.maxPreset : setting;
}

/**
 * The size an environment with none chosen boots at: S on the Kodus fleet, so it never gets the cell's smaller default for the
 * same price (on a larger VM while no S pool exists: the shape rule's upsize). None (the host's own default) for an org that
 * runs its own cells, whose screen offers "Host default"; when nothing runs S or larger; and when nothing is known of the pools.
 */
export function defaultMachineSize(input: { ownCells: boolean; served: Set<MachineSizePreset> | null | undefined }): MachineSizePreset | null {
    if (input.ownCells || !input.served) return null;
    return runsOnOf(DEFAULT_MACHINE_SIZE_PRESET, input.served) ? DEFAULT_MACHINE_SIZE_PRESET : null;
}

export class MachineSizeAbovePlanError extends Error {}

/** A preset no pool of the installation serves: refused before it can ask for a VM nothing makes. */
export class MachineSizeUnavailableError extends Error {}

/** An admin's choice, already known to be a preset or null: refused above the plan's ceiling, or when no pool serves its shape. */
export function parseMachineSizeSetting(plan: RuntimeMachineSizePlan, value: MachineSizePreset | null, served?: Set<MachineSizePreset> | null): MachineSizePreset | null {
    if (value !== null && rank(value) > rank(plan.maxPreset)) throw new MachineSizeAbovePlanError(`machineSize is at most ${plan.maxPreset} on this plan`);
    if (value !== null) {
        const unavailable = machineSizeUnavailable(plan, value, served);
        if (unavailable) throw new MachineSizeUnavailableError(unavailable.message);
    }
    return value;
}
