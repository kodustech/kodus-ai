// The plan's machine size ceiling, the way pool.ts bounds the warm pool: a
// bigger machine costs more per minute, so the plan names the largest preset
// an admin may choose. The cell bounds it once more with its own maximum
// (resources/size_unavailable). The ceiling holds for every environment: the
// hub may place an org's claim on a shared cell when its own cells are full,
// so an org with its own cells is not exempt from the plan here.
//
// The installation bounds it too: the environment's size IS a VM shape, so a
// preset is offered only when a perRun pool the org may use serves that shape
// (a pool of class 4x32 serves L). One no pool serves is refused when it is
// saved and disabled on the screen (`unserved`), so it never asks for a VM
// nothing can make. The claim gets the whole VM, whatever its cell grants.

import { MACHINE_SIZE_PRESETS, MACHINE_SIZE_PRICING, presetOfSize, type MachineSize, type MachineSizePreset } from '@libs/runtime/contracts/machine-size';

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

/** A Run needs two VMs of its shape awake at once (base and PR, never one machine). */
export const RUN_VMS = 2;

/**
 * The presets the installation serves the org: the shapes of the perRun pools it may use whose account holds a Run's two VMs
 * at once (or whose limit is unknown). null: nothing known (no perRun pool, or one of unknown shape), so only the plan bounds
 * the size, as before pools had shapes.
 */
export function servedPresetsOf(pools: readonly MachineShapePool[]): Set<MachineSizePreset> | null {
    if (!pools.length || pools.some((p) => p.serves === undefined)) return null;
    return new Set(pools.filter((p) => p.maxHosts === undefined || p.maxHosts === null || p.maxHosts >= RUN_VMS).map((p) => p.serves!));
}

/** What an environment with no size chosen boots at on the Kodus fleet: the cheapest preset, never the cell's own default. */
export const DEFAULT_MACHINE_SIZE_PRESET: MachineSizePreset = 'small';

// The presets are listed smallest first, so their position is their order.
const rank = (preset: MachineSizePreset) => MACHINE_SIZE_PRESETS.indexOf(preset);

/** A size is served when the preset whose VM holds it is (`presetOfSize`). Unknown (null): served. */
export function sizeServed(size: MachineSize, served: Set<MachineSizePreset> | null | undefined): boolean {
    if (!served) return true;
    const preset = presetOfSize(size);
    return !!preset && served.has(preset);
}

/** The sentence an unserved preset is refused with. */
export const unservedMessage = (preset: MachineSizePreset) => `${MACHINE_SIZE_PRICING[preset].label} is not available on this installation.`;

/** Why a preset cannot be chosen: above the plan's ceiling, or no pool of the installation serves its VM shape; null when it can. */
export function machineSizeUnavailable(plan: RuntimeMachineSizePlan, preset: MachineSizePreset, served: Set<MachineSizePreset> | null | undefined): { reason: 'plan' | 'unserved'; message: string } | null {
    const label = MACHINE_SIZE_PRICING[preset].label;
    if (rank(preset) > rank(plan.maxPreset)) return { reason: 'plan', message: `${label} is above this plan's largest size (${MACHINE_SIZE_PRICING[plan.maxPreset].label}).` };
    if (served && !served.has(preset)) return { reason: 'unserved', message: unservedMessage(preset) };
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
 * same price. None (the host's own default) for an org that runs its own cells, whose screen offers "Host default"; when no
 * pool serves S; and when nothing is known of the pools.
 */
export function defaultMachineSize(input: { ownCells: boolean; served: Set<MachineSizePreset> | null | undefined }): MachineSizePreset | null {
    if (input.ownCells || !input.served) return null;
    return input.served.has(DEFAULT_MACHINE_SIZE_PRESET) ? DEFAULT_MACHINE_SIZE_PRESET : null;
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
