import type { MachineSize, MachineSizePreset } from "../contracts";

// The memory and CPUs every build and service of an environment gets (Agent37
// VM shapes: S, M, L, XL). The values mirror libs/runtime/contracts/machine-size.ts
// (MACHINE_SIZES, MACHINE_SIZE_USABLE_MEMORY_MB and MACHINE_SIZE_PRICING), checked by
// machine-size.parity.spec.ts.

/** A preset, or none chosen: the cell's default. */
export type MachineSizeChoice = MachineSizePreset | "default";

export type MachineSizeOption = {
    value: MachineSizeChoice;
    label: string;
    /** Absent for the cell's default, which each cell sets. */
    size?: MachineSize;
    /** What builds and services can really use on the VM, in MB: its RAM less what the host keeps for itself. */
    usableMemoryMb?: number;
    /** Included disk size in GB on Agent37. */
    diskGb?: number;
    /** Customer price per VM-minute in USD (billed by the second). */
    usdPerVmMinute?: number;
    /** Monthly allowance consumption multiplier relative to S. */
    multiplier?: number;
    hint: string;
};

export const MACHINE_SIZE_OPTIONS: readonly MachineSizeOption[] = [
    {
        value: "default",
        label: "Host default",
        hint: "Uses your host's default configuration.",
    },
    {
        value: "small",
        label: "S",
        size: { memoryMb: 8_192, cpus: 4 },
        usableMemoryMb: 5_751,
        diskGb: 6,
        usdPerVmMinute: 0.001,
        multiplier: 1,
        hint: "Most web apps, APIs, and standard builds.",
    },
    {
        value: "medium",
        label: "M",
        size: { memoryMb: 16_384, cpus: 4 },
        usableMemoryMb: 13_803,
        diskGb: 12,
        usdPerVmMinute: 0.002,
        multiplier: 2,
        hint: "Large JS/TS monorepos, Next.js, Java, and multi-service stacks.",
    },
    {
        value: "large",
        label: "L",
        size: { memoryMb: 32_768, cpus: 4 },
        usableMemoryMb: 29_729,
        diskGb: 24,
        usdPerVmMinute: 0.003,
        multiplier: 3,
        hint: "Memory-heavy builds, large Docker Compose stacks, and heavy test suites.",
    },
    {
        value: "xlarge",
        label: "XL",
        size: { memoryMb: 65_536, cpus: 8 },
        usableMemoryMb: 60_000,
        diskGb: 48,
        usdPerVmMinute: 0.006,
        multiplier: 6,
        hint: "Maximum compute for Rust, C++, or massive multi-repo environments.",
    },
];

/** "5.6 GB", "29 GB": memory in GB to one decimal, without a trailing ".0". */
export const formatMemoryGb = (mb: number) =>
    `${Number((mb / 1_024).toFixed(1))} GB`;

/** "8 GB · 4 CPUs". */
export const formatMachineSize = (s: MachineSize) =>
    `${s.memoryMb % 1_024 === 0 ? s.memoryMb / 1_024 : (s.memoryMb / 1_024).toFixed(1)} GB · ${s.cpus} CPU${s.cpus === 1 ? "" : "s"}`;

/** "$0.001 / min". */
export const formatMachinePrice = (usdPerVmMinute: number) =>
    `$${usdPerVmMinute.toFixed(3)} / min`;

export const machineSizeOption = (choice: string) =>
    MACHINE_SIZE_OPTIONS.find((o) => o.value === choice);

/** A choice as a sentence reads it: "L · 32 GB · 4 CPUs", or "the host default". */
export const machineSizeChoiceLabel = (choice: MachineSizeChoice) => {
    const o = machineSizeOption(choice);
    return o?.size
        ? `${o.label} · ${formatMachineSize(o.size)}`
        : "the host default";
};

/**
 * The saved choice is not the size the last setup booted at, so it waits for
 * the next setup. Absent on either side is the cell's default.
 */
export const machineSizeAwaitsSetup = (
    saved: MachineSizeChoice,
    bootedAt: MachineSize | undefined,
) => {
    const want = machineSizeOption(saved)?.size;
    return (
        want?.memoryMb !== bootedAt?.memoryMb || want?.cpus !== bootedAt?.cpus
    );
};

/** The preset a size is exactly, if any. */
export const presetOfMachineSize = (size: MachineSize | null | undefined) =>
    size
        ? MACHINE_SIZE_OPTIONS.find(
              (o) =>
                  o.size?.memoryMb === size.memoryMb &&
                  o.size?.cpus === size.cpus,
          )
        : undefined;

/** A size a setup booted at, as a sentence reads it: "M · 16 GB · 4 CPUs", "6 GB · 3 CPUs" (a recipe's own), or "the host default". */
export const machineSizeLabel = (size: MachineSize | null | undefined) => {
    if (!size) return "the host default";
    const o = presetOfMachineSize(size);
    return o ? machineSizeChoiceLabel(o.value) : formatMachineSize(size);
};

/** The same size, absent on either side being the cell's default. */
export const sameMachineSize = (
    a: MachineSize | null | undefined,
    b: MachineSize | null | undefined,
) => a?.memoryMb === b?.memoryMb && a?.cpus === b?.cpus;

/** What the API says of the presets (environment `machineSizeOffer`): the unset default and the ones not offered. */
export type MachineSizeOfferLike = {
    defaultPreset: MachineSizePreset | null;
    unavailable: Partial<Record<MachineSizePreset, unknown>>;
};

const PRESETS_SMALLEST_FIRST: readonly MachineSizePreset[] =
    MACHINE_SIZE_OPTIONS.flatMap((o) =>
        o.value === "default" ? [] : [o.value],
    );

/**
 * A blocker that asks for a larger machine, as one click: the size the environment is on (its saved preset, else the
 * offer's default) and the next larger one the installation offers. No next when nothing larger is offered, when the
 * offer is unknown, or when the environment is on the host's own default (its size is the host's, not a preset).
 */
export const machineSizeStepOf = (
    saved: MachineSizePreset | null | undefined,
    offer: MachineSizeOfferLike | undefined,
): { current: MachineSizePreset; next?: MachineSizePreset } | undefined => {
    const current = saved ?? offer?.defaultPreset ?? undefined;
    if (!current || !offer) return undefined;
    const next = PRESETS_SMALLEST_FIRST.slice(
        PRESETS_SMALLEST_FIRST.indexOf(current) + 1,
    ).find((p) => !offer.unavailable[p]);
    return next ? { current, next } : { current };
};
