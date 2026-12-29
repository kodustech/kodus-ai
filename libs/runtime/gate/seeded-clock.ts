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
export function instantOf(leaf: string | undefined): number | undefined {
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

/** When each machine's app was ready (epoch ms): its data was seeded a little before. */
export interface ReadyTimes {
    base: number;
    pr: number;
}

/** Two boots end their seeds this much closer or farther than their apps were ready. */
const READY_JITTER_MS = 90_000;

/**
 * The fields that differ only because the two machines seeded their data at different moments: every leaf that differs is a
 * time, every time of the answer moved by the same distance, and that distance is how far apart the two apps were ready. A
 * distance of whole seconds proves nothing (a PR that adds a minute to a deadline moves it exactly so), and one time that
 * moved by another distance is the PR's: then no field is named.
 */
export function movedWithTheBoot(fields: readonly string[], base: Record<string, string>, pr: Record<string, string>, ready: ReadyTimes): string[] {
    const moved = fields.flatMap((field) => {
        const moves = Object.hasOwn(base, field) && Object.hasOwn(pr, field) ? movesOf(base[field], pr[field]) : undefined;
        return moves ? [{ field, moves }] : [];
    });
    const all = moved.flatMap((m) => m.moves);
    if (!all.length) return [];
    const [least, most] = [Math.min(...all), Math.max(...all)];
    const apart = ready.pr - ready.base;
    const oneBoot = most - least <= SEED_JITTER_MS && Math.abs(apart) <= BOOTS_APART_MAX_MS && all.every((ms) => Math.abs(ms - apart) <= READY_JITTER_MS);
    return oneBoot && all.some((ms) => ms % 1_000 !== 0) ? moved.map((m) => m.field) : [];
}

/** A seed ends at most this long before its app is ready. */
const SEEDED_BEFORE_READY_MIN = 15;
/** An instant or a clock ("21:46", "21:46:05") inside a text, as a page or an assistant's answer writes the time. */
const TIME_IN_TEXT = /\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})|(?<![\d:.])(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?(?![\d:])/g;
const DAY_MS = 86_400_000;
/** Whole hours, more than any two times are apart: the difference stays positive under `%`. */
const YEARS_OF_MINUTES = 60 * 24 * 366 * 1_000;

const clockMs = (clock: string) => clock.split(':').reduce((ms, n, i) => ms + Number(n) * [3_600_000, 60_000, 1_000][i], 0);

/**
 * Whether a time carries the moment of the seed: data due "in two days" and a clock of an unknown zone keep its minutes of the hour,
 * so those are what is read, a little before the app was ready.
 */
const keepsTheSeed = (timeMs: number, readyMs: number) => (Math.floor(readyMs / 60_000) - Math.floor(timeMs / 60_000) + YEARS_OF_MINUTES) % 60 <= SEEDED_BEFORE_READY_MIN;

/** Whether this time of the base's answer became that one of the PR's by the distance between the two boots. */
function movedByReady(base: string, pr: string, ready: ReadyTimes): boolean {
    const [instant, other] = [instantOf(base), instantOf(pr)];
    if ((instant === undefined) !== (other === undefined) || (instant === undefined && base.length !== pr.length)) return false;
    const [from, to] = [instant ?? clockMs(base), other ?? clockMs(pr)];
    // A clock past midnight moved by minutes, not back by a day.
    const day = (((to - from) % DAY_MS) + DAY_MS) % DAY_MS;
    const moved = instant !== undefined ? to - from : day > DAY_MS / 2 ? day - DAY_MS : day;
    return Math.abs(moved - (ready.pr - ready.base)) <= READY_JITTER_MS && keepsTheSeed(from, ready.base) && keepsTheSeed(to, ready.pr);
}

/**
 * The fields whose texts are the same but for times written inside them, each moved as the two boots are apart: a text
 * formatted for a person ("seg 28/12 21:46") has no milliseconds to tell a seed by, so when each machine was ready does.
 */
export function textMovedWithTheBoot(fields: readonly string[], base: Record<string, string>, pr: Record<string, string>, ready: ReadyTimes): string[] {
    if (Math.abs(ready.pr - ready.base) > BOOTS_APART_MAX_MS) return [];
    const said = (text: string) => text.replace(TIME_IN_TEXT, '\0');
    return fields.filter((field) => {
        if (!Object.hasOwn(base, field) || !Object.hasOwn(pr, field) || base[field] === pr[field] || said(base[field]) !== said(pr[field])) return false;
        const [a, b] = [base[field].match(TIME_IN_TEXT) ?? [], pr[field].match(TIME_IN_TEXT) ?? []];
        return a.every((time, i) => time === b[i] || movedByReady(time, b[i], ready));
    });
}
