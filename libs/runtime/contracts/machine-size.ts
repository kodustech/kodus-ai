import { z } from 'zod';

/**
 * A machine size: the memory (MB) and whole CPUs every build and service of
 * a claim's workload gets. The environment's setting chooses one of the
 * presets (absent: the cell's default size); the hub sends it in
 * claim.acquire, and the cell refuses a size above the largest it grants
 * (blocker resources/size_unavailable). The bounds only keep the numbers
 * sane: what a claim can get is the cell's own maximum.
 */
export const MACHINE_SIZE_LIMITS = {
    memoryMb: { min: 512, max: 262_144 },
    cpus: { min: 1, max: 64 },
} as const;

export const MachineSizeSchema = z.strictObject({
    memoryMb: z.number().int().min(MACHINE_SIZE_LIMITS.memoryMb.min).max(MACHINE_SIZE_LIMITS.memoryMb.max),
    cpus: z.number().int().min(MACHINE_SIZE_LIMITS.cpus.min).max(MACHINE_SIZE_LIMITS.cpus.max),
});

export type MachineSize = z.infer<typeof MachineSizeSchema>;

/** The sizes an environment can choose (Agent37 VM shapes: S, M, L, XL); none chosen is S on the Kodus fleet (api/domain/machine-size-plan.ts defaultMachineSize), the cell's default on an org's own cells. */
export const MACHINE_SIZE_PRESETS = ['small', 'medium', 'large', 'xlarge'] as const;
export type MachineSizePreset = (typeof MACHINE_SIZE_PRESETS)[number];

/**
 * What an environment with no size chosen boots at on the Kodus fleet: the cheapest preset, never the cell's own default.
 * Placement and the template trigger read a missing size as this preset, so a record written before sizes existed lands on
 * one VM shape and its template on that shape's pool only.
 */
export const DEFAULT_MACHINE_SIZE_PRESET: MachineSizePreset = 'small';

export const MACHINE_SIZES: Readonly<Record<MachineSizePreset, MachineSize>> = {
    small: { memoryMb: 8_192, cpus: 4 },
    medium: { memoryMb: 16_384, cpus: 4 },
    large: { memoryMb: 32_768, cpus: 8 },
    xlarge: { memoryMb: 65_536, cpus: 8 },
};

/**
 * The memory a claim can really use on each preset's VM: what the cell grants (its maxClaimMemoryMb, the VM's MemTotal less
 * the cell's reserve for Docker, the cell, the egress and mirror containers), not the VM's nominal RAM. S, M and L are what
 * live fleet cells announced (dev 2026-12-16); XL is estimated from them (no 8x64 host has run yet) and kept a little low.
 * A claim on its own VM asks the whole grant (placement sizeOnOwnHost), so this is what builds and services get.
 */
export const MACHINE_SIZE_USABLE_MEMORY_MB: Readonly<Record<MachineSizePreset, number>> = {
    small: 5_751,
    medium: 13_803,
    large: 29_729,
    xlarge: 60_000,
};

export interface MachineSizePricingTier {
    /** Short display label shown in UI (S, M, L, XL). */
    label: 'S' | 'M' | 'L' | 'XL';
    /** Included disk size in GB on Agent37. */
    diskGb: number;
    /** Customer rate per VM-minute in USD (billed by the second). */
    usdPerVmMinute: number;
    /** Allowance consumption multiplier relative to S (1x / 1.5x / 3x / 5x): always the size's price over S's. */
    multiplier: number;
}

/**
 * What a customer pays per VM-minute. Every size is sold on agent37 `performance` machines (cores held for the VM), and the
 * customer is not offered another kind: the price carries it, at about twice what the machine and its 100 GB disk cost us.
 */
export const MACHINE_SIZE_PRICING: Readonly<Record<MachineSizePreset, MachineSizePricingTier>> = {
    small: { label: 'S', diskGb: 6, usdPerVmMinute: 0.002, multiplier: 1 },
    medium: { label: 'M', diskGb: 12, usdPerVmMinute: 0.003, multiplier: 1.5 },
    large: { label: 'L', diskGb: 24, usdPerVmMinute: 0.006, multiplier: 3 },
    xlarge: { label: 'XL', diskGb: 48, usdPerVmMinute: 0.01, multiplier: 5 },
};

/** Monthly included VM-minutes (at S 1x rate) before prepaid USD balance is drawn. */
export const INCLUDED_MACHINE_MINUTES_PER_MONTH = {
    freeOrg: 500,
    teamsPerSeat: 1_000,
    enterprisePerSeat: 2_000,
} as const;

export const isMachineSizePreset = (v: unknown): v is MachineSizePreset => typeof v === 'string' && (MACHINE_SIZE_PRESETS as readonly string[]).includes(v);

/** The size a preset asks for; none (null or absent) asks none, so the cell's default applies. */
export function machineSizeOf(preset: MachineSizePreset | null | undefined): MachineSize | undefined {
    return preset ? { ...MACHINE_SIZES[preset] } : undefined;
}

/**
 * The preset a size is served by: the smallest whose VM holds it (memory and CPUs not above the preset's). A preset's own
 * size is that preset; a recipe's size between two is the larger. null: above the largest preset.
 */
export function presetOfSize(size: MachineSize): MachineSizePreset | null {
    return MACHINE_SIZE_PRESETS.find((p) => size.memoryMb <= MACHINE_SIZES[p].memoryMb && size.cpus <= MACHINE_SIZES[p].cpus) ?? null;
}

/** A size fits a maximum when neither its memory nor its CPUs are above it. */
export const fitsWithin = (size: MachineSize, max: MachineSize): boolean => size.memoryMb <= max.memoryMb && size.cpus <= max.cpus;

/** A Run needs two VMs of its shape awake at once (base and PR, never one machine). */
export const RUN_VMS = 2;

/** A perRun pool as the shape rule reads it: the preset its VM shape is (absent: not a known shape), and the hosts its account holds awake at once (absent or null: no limit known). */
export interface ShapedPool {
    serves?: MachineSizePreset;
    maxHosts?: number | null;
}

/**
 * The VM shapes an installation can run an environment on: those of its perRun pools whose account holds a Run's two VMs at
 * once, or whose limit is unknown. Placement (candidate-pools.ts), the template trigger and the API's offer all read it, so
 * the screen never offers a size placement would refuse.
 */
export function runnableShapesOf(pools: readonly ShapedPool[]): Set<MachineSizePreset> {
    return new Set(pools.filter((p) => p.serves !== undefined && (p.maxHosts === undefined || p.maxHosts === null || p.maxHosts >= RUN_VMS)).map((p) => p.serves!));
}

/**
 * The shape a preset runs on, given the shapes the installation runs: its own when served; else the smallest larger shape
 * served (an upsize, so an environment keeps running while its own shape has no pool, as during a rollout); null when no
 * shape as large is served, or the size is above the largest preset (null preset). Never a smaller shape: a size the customer
 * chose is never silently shrunk.
 */
export function shapeFor(preset: MachineSizePreset | null, served: ReadonlySet<MachineSizePreset>): MachineSizePreset | null {
    if (preset === null) return null;
    if (served.has(preset)) return preset;
    return MACHINE_SIZE_PRESETS.slice(MACHINE_SIZE_PRESETS.indexOf(preset) + 1).find((p) => served.has(p)) ?? null;
}

/** A size as the cell names it in its refusals (driver.ClaimSize.String): "16384 MB / 8 CPUs". */
export const describeMachineSize = (s: MachineSize): string => `${s.memoryMb} MB / ${s.cpus} CPUs`;
