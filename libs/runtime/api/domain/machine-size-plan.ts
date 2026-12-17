// The plan's machine size ceiling, the way pool.ts bounds the warm pool: a
// bigger machine costs more per minute, so the plan names the largest preset
// an admin may choose. The cell bounds it once more with its own maximum
// (resources/size_unavailable). The ceiling holds for every environment: the
// hub may place an org's claim on a shared cell when its own cells are full,
// so an org with its own cells is not exempt from the plan here.
//
// The hosts bound it too: a preset no host of the org's pools can grant is
// refused when it is saved and not offered on the screen, so it never starts a
// host that ends in size_unavailable (MachineGrant, read by
// RuntimeMachineCapacity from the Runtime database).

import { CELL_MEMORY_RESERVE_MB } from '@libs/runtime/placement/candidate-pools';
import { describeMachineSize, MACHINE_SIZE_PRESETS, MACHINE_SIZE_PRICING, MACHINE_SIZES, type MachineSize, type MachineSizePreset } from '@libs/runtime/contracts/machine-size';

export interface RuntimeMachineSizePlan {
    /** The largest preset an admin may choose (API_RUNTIME_MACHINE_SIZE_MAX). */
    maxPreset: MachineSizePreset;
}

/**
 * The most one claim can get on a host of the org's pools: the largest any live cell grants
 * (its hello's maxClaimSize), else the pool's host class less the cell's reserve. CPUs absent:
 * not bounded (a host class names memory as the hard limit; the cell clamps CPUs).
 */
export interface MachineGrant {
    memoryMb: number;
    cpus?: number;
}

/**
 * The grant of the org's hosts from what the Runtime database holds: a pool with live cells grants what they announce
 * (the cell's real maximum: the memory the host lets it commit, less its reserve), a pool with none its host class less
 * the cell's reserve, and a cell outside any pool what it announces. The largest of them, since placement may take any
 * of them; null when nothing is known, so nothing is refused on a guess. A Run's two sides never need to share a host
 * for a size to be offered: placement gives each side a host of its own when the pair does not fit one
 * (candidate-pools.ts pairFitsHost, splitSides), so one claim fitting one host is the bound.
 */
export function machineGrantOf(facts: { cells: { poolId: string | null; memoryMb: number; cpus: number }[]; pools: { poolId: string; hostMemoryMb: number }[] }): MachineGrant | null {
    const sources: MachineGrant[] = facts.cells.map((c) => ({ memoryMb: c.memoryMb, cpus: c.cpus }));
    const pooledWithCells = new Set(facts.cells.map((c) => c.poolId).filter((id): id is string => id !== null));
    for (const p of facts.pools) if (!pooledWithCells.has(p.poolId)) sources.push({ memoryMb: p.hostMemoryMb - CELL_MEMORY_RESERVE_MB });
    const known = sources.filter((g) => Number.isFinite(g.memoryMb) && g.memoryMb > 0);
    if (!known.length) return null;
    const memoryMb = Math.max(...known.map((g) => g.memoryMb));
    const cpus = known.every((g) => g.cpus !== undefined) ? Math.max(...known.map((g) => g.cpus!)) : undefined;
    return cpus === undefined ? { memoryMb } : { memoryMb, cpus };
}

/** What an environment with no size chosen boots at on the Kodus fleet: the cheapest preset, never the cell's own default. */
export const DEFAULT_MACHINE_SIZE_PRESET: MachineSizePreset = 'small';

// The presets are listed smallest first, so their position is their order.
const rank = (preset: MachineSizePreset) => MACHINE_SIZE_PRESETS.indexOf(preset);

/** A size fits a grant when its memory, and its CPUs when the grant names them, are not above it. Unknown grant: it fits. */
export function grantFits(size: MachineSize, grant: MachineGrant | null | undefined): boolean {
    if (!grant) return true;
    return size.memoryMb <= grant.memoryMb && (grant.cpus === undefined || size.cpus <= grant.cpus);
}

/** Why a preset cannot be chosen: above the plan's ceiling, or above what the hosts grant; null when it can. */
export function machineSizeUnavailable(plan: RuntimeMachineSizePlan, preset: MachineSizePreset, grant: MachineGrant | null | undefined): { reason: 'plan' | 'hosts'; message: string } | null {
    const label = MACHINE_SIZE_PRICING[preset].label;
    if (rank(preset) > rank(plan.maxPreset)) return { reason: 'plan', message: `${label} is above this plan's largest size (${MACHINE_SIZE_PRICING[plan.maxPreset].label}).` };
    const size = MACHINE_SIZES[preset];
    if (!grantFits(size, grant)) {
        const largest = largestOfferedPreset(plan, grant);
        return {
            reason: 'hosts',
            message: `${label} (${describeMachineSize(size)}) does not fit this organization's hosts: the most one machine gets is ${grant!.memoryMb} MB${grant!.cpus !== undefined ? ` / ${grant!.cpus} CPUs` : ''}.${largest ? ` Choose ${MACHINE_SIZE_PRICING[largest].label} or smaller.` : ''}`,
        };
    }
    return null;
}

/** The largest preset under both the plan and the hosts; null when even the smallest does not fit. */
export function largestOfferedPreset(plan: RuntimeMachineSizePlan, grant: MachineGrant | null | undefined): MachineSizePreset | null {
    for (let i = rank(plan.maxPreset); i >= 0; i--) if (grantFits(MACHINE_SIZES[MACHINE_SIZE_PRESETS[i]], grant)) return MACHINE_SIZE_PRESETS[i];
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
 * The size an environment with none chosen boots at: S on the Kodus fleet, so it never gets the cell's
 * smaller default for the same price. None (the host's own default) for an org that runs its own cells,
 * whose screen offers "Host default"; when the hosts cannot grant S; and when nothing is known of them
 * (a sized claim goes only to a cell that announced its maximum, so S is asked only where one did).
 */
export function defaultMachineSize(input: { ownCells: boolean; grant: MachineGrant | null | undefined }): MachineSizePreset | null {
    if (input.ownCells || !input.grant) return null;
    return grantFits(MACHINE_SIZES[DEFAULT_MACHINE_SIZE_PRESET], input.grant) ? DEFAULT_MACHINE_SIZE_PRESET : null;
}

export class MachineSizeAbovePlanError extends Error {}

/** A preset no host of the org's pools grants: refused before it can start a host for nothing. */
export class MachineSizeUnavailableError extends Error {}

/** An admin's choice, already known to be a preset or null: refused above the plan's ceiling, or above what the hosts grant. */
export function parseMachineSizeSetting(plan: RuntimeMachineSizePlan, value: MachineSizePreset | null, grant?: MachineGrant | null): MachineSizePreset | null {
    if (value !== null && rank(value) > rank(plan.maxPreset)) throw new MachineSizeAbovePlanError(`machineSize is at most ${plan.maxPreset} on this plan`);
    if (value !== null) {
        const unavailable = machineSizeUnavailable(plan, value, grant);
        if (unavailable) throw new MachineSizeUnavailableError(unavailable.message);
    }
    return value;
}
