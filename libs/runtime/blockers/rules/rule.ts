import { MACHINE_SIZE_PRESETS, MACHINE_SIZE_PRICING, MACHINE_SIZES } from '@libs/runtime/contracts/machine-size';

import type { BlockerEvidence, BlockerFixView, BlockerInput, ClassifiedBlocker } from '../catalog';

// The shape of one rule of the blocker classifier (catalog.ts BLOCKER_RULES)
// and what several rules share: the lines they read, the evidence they keep
// and the fixes more than one card offers.

/** One log line, with the service that wrote it when it came from the bundle. */
export type Line = { service?: string; text: string };

/** What a rule reads: the blocker as the cell and the worker named it, and its lines. */
export interface RuleContext {
    input: BlockerInput;
    /** The bundle's log tails, oldest first per service, then the reason as one line. */
    lines: Line[];
}

/**
 * One rule: the card when it reads the blocker, null when it does not. The
 * classifier tries the rules in the order of BLOCKER_RULES and the first card
 * wins, so a rule never needs to know which rules come before it.
 */
export interface BlockerRule {
    /** Stable, for specs and logs: the signature or the cause it reads. */
    id: string;
    classify(ctx: RuleContext): ClassifiedBlocker | null;
}

/** A rule for one signature the cell or the hub sets: the card, built only when the signature is that one. */
export const bySignature = (signature: string, card: (ctx: RuleContext) => ClassifiedBlocker): BlockerRule => ({
    id: signature,
    classify: (ctx) => (ctx.input.signature === signature ? card(ctx) : null),
});

export const linesOf = (input: BlockerInput): Line[] => {
    const out: Line[] = [];
    for (const s of input.bundle?.services ?? []) for (const text of s.logTail) out.push({ service: s.name, text });
    out.push({ text: input.message });
    return out;
};

export const evidenceOf = (line: Line | undefined): BlockerEvidence => ({
    lines: line ? [line.text.slice(0, 500)] : [],
    ...(line?.service ? { service: line.service } : {}),
});

export const ENV_NAME = /^[A-Z][A-Z0-9_]{1,63}$/;
export const HOST = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
export const SERVICE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/;

export const retry: BlockerFixView = {
    id: 'retry_setup',
    action: 'retry_setup',
    who: 'one_click',
    label: 'Run the setup again',
    detail: 'The failure was on the Kodus side, not in your repository. A new setup usually gets past it.',
};

/**
 * A retry when the failure is not known to be Kodus's: a new setup with the same code and recipe usually fails the
 * same way, and each one starts a machine, so the card never promises it gets past.
 */
export const retryIfTemporary: BlockerFixView = {
    ...retry,
    detail: 'Only if the failure looks temporary, like a download that timed out. The same code and recipe usually fail the same way, and each setup starts a machine.',
};

/**
 * The failure is Kodus's and running it again fails the same way until Kodus fixes it: the card says so and offers
 * no button, so nobody starts machines that cannot get past it.
 */
export const waitForKodus = (detail: string): BlockerFixView => ({
    id: 'wait_for_kodus',
    action: 'wait_for_kodus',
    who: 'kodus',
    label: 'Nothing to change on your side',
    detail,
});

/** A retry after the Machine size setting changed: the next setup boots at the new size. */
export const retryAfterResize: BlockerFixView = {
    ...retry,
    detail: 'Once a larger machine size is saved, run the setup again: it boots at the new size.',
};

/** The project's own build or start failed and no rule named why: the output the card quotes is the cause. */
export const readBuildError: BlockerFixView = {
    id: 'read_build_error',
    action: 'fix_recipe',
    who: 'dev',
    label: 'Fix what the build stopped on',
    detail: "Your project's build or start failed, and the lines shown are its own output. Fix that error in the repository or the recipe, then run the setup again.",
};

export const useOwnCell: BlockerFixView = {
    id: 'use_own_cell',
    action: 'use_own_cell',
    who: 'settings',
    label: 'Run it on a host of your own',
    detail: 'Register a host of your organization under Hosts: its machines serve only your environments, and no limit of the shared Kodus hosts applies there.',
};

/** The environment's Machine size setting (contracts/machine-size.ts), and a self-hosted cell's own bounds. */
export const largerMachine = (detail: string): BlockerFixView => ({
    id: 'bump_machine',
    action: 'bump_machine',
    who: 'settings',
    label: 'Give the environment a larger machine',
    detail,
});

/** The machine sizes as a card names them: "S 8 GB, M 16 GB, L 32 GB, XL 64 GB". */
export const MACHINE_SIZES_SAID = MACHINE_SIZE_PRESETS.map((p) => `${MACHINE_SIZE_PRICING[p].label} ${MACHINE_SIZES[p].memoryMb / 1_024} GB`).join(', ');

/** The last line of a message with text on it (a build's output ends with the line that names the failure). */
export const lastLineOf = (message: string) => message.split('\n').filter((l) => l.trim()).at(-1) ?? message;

export const SELF_HOSTED_MEMORY =
    'On your own host, a claim gets at most -gvisor-mem-max and -gvisor-cpus-max, and -gvisor-mem-limit when it asks no size: raise them on a machine that has the memory.';

export const fixRecipe = (detail: string): BlockerFixView => ({
    id: 'fix_recipe',
    action: 'fix_recipe',
    who: 'dev',
    label: 'Fix the recipe',
    detail,
});
