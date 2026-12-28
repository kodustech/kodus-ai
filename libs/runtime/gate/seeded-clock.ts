import { leafChanges } from '@libs/runtime/run/leaf-changes';

// Data an environment seeds with the clock ("due in two days") carries the moment its machine booted, and the two machines
// of a Run never boot at the same one. When the reset re-seeds, the base's own rounds disagree and the gate masks the field.
// When it restores a copy of the seeded data, each side repeats its own times on every round, and they read as a change.

/** Farther apart than this is no longer two boots of one Run: a deadline the PR moves by an hour stays compared. */
const BOOTS_APART_MAX_MS = 15 * 60_000;
/** A seed reads the clock more than once: its times may sit this much closer or farther on one machine than on the other. */
const SEED_JITTER_MS = 1_000;

const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:?\d{2})$/;
/** Milliseconds since 1970 between 2001 and 2033. */
const EPOCH_MS = /^1\d{12}$/;

/** The instant a leaf's JSON text holds; undefined for a date without a time, a number of another size or any other text. */
function instantOf(leaf: string | undefined): number | undefined {
    if (leaf === undefined) return undefined;
    if (EPOCH_MS.test(leaf)) return Number(leaf);
    const text = leaf.startsWith('"') && leaf.endsWith('"') ? leaf.slice(1, -1) : leaf;
    const at = ISO_INSTANT.test(text) ? Date.parse(text) : NaN;
    return Number.isNaN(at) ? undefined : at;
}

/** How far each time of the field moved; undefined when anything of it that differs is not a time. */
function movesOf(base: string, pr: string): number[] | undefined {
    const { leaves, truncated } = leafChanges(base, pr);
    if (truncated || !leaves.length) return undefined;
    const moves: number[] = [];
    for (const leaf of leaves) {
        const [a, b] = [instantOf(leaf.base), instantOf(leaf.pr)];
        if (leaf.kind !== 'changed' || a === undefined || b === undefined) return undefined;
        moves.push(b - a);
    }
    return moves;
}

/**
 * The fields that differ only because the two machines seeded their data at different moments: every leaf that differs is a
 * time, and every time of the answer moved by the same distance. A distance of whole seconds proves nothing (a PR that adds
 * a minute to a deadline moves it exactly so), and one time that moved by another distance is the PR's: then no field is named.
 */
export function movedWithTheBoot(fields: readonly string[], base: Record<string, string>, pr: Record<string, string>): string[] {
    const moved = fields.flatMap((field) => {
        const moves = Object.hasOwn(base, field) && Object.hasOwn(pr, field) ? movesOf(base[field], pr[field]) : undefined;
        return moves ? [{ field, moves }] : [];
    });
    const all = moved.flatMap((m) => m.moves);
    if (!all.length) return [];
    const [least, most] = [Math.min(...all), Math.max(...all)];
    const oneBoot = most - least <= SEED_JITTER_MS && Math.max(Math.abs(least), Math.abs(most)) <= BOOTS_APART_MAX_MS;
    return oneBoot && all.some((ms) => ms % 1_000 !== 0) ? moved.map((m) => m.field) : [];
}
