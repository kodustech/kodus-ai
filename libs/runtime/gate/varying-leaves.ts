import { parsedJson } from '@libs/runtime/contracts/json-text';

import type { GateStep } from './gate';
import { instantOf } from './seeded-clock';

// An answer that is a list is compared as one field (`json`), and the verdict rests on it: one creation time in one entry
// made main vary on the whole answer, and the check ended inconclusive (seen live: a list of recorded calls, each with its
// time). A list inside an object (`json.data`) was masked whole, and what the PR changed beside the time was missed. An
// object's own `createdAt` is a field of its own and is masked alone; here the same is done inside a list.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** A list nested deeper is left as it came: the app under test chose it, and the walk is recursive. */
const MAX_DEPTH = 64;

const isJsonField = (field: string) => field === 'json' || field.startsWith('json.');

/** What a time or a generated id is compared as, a time with how it is written: a client that parses a date breaks on a number. Undefined for any other value, which stays compared. */
const placeholderOf = (value: unknown): string | undefined => {
    if (typeof value === 'string' && UUID.test(value)) return '<id>';
    if ((typeof value !== 'number' && typeof value !== 'string') || instantOf(String(value)) === undefined) return undefined;
    return typeof value === 'number' ? '<time:number>' : /^\d+$/.test(value) ? '<time:digits>' : '<time:date>';
};

const nestedWithin = (value: unknown, depth: number): boolean =>
    value === null || typeof value !== 'object' || (depth > 0 && Object.values(value).every((v) => nestedWithin(v, depth - 1)));

/** The list a field holds; undefined for any other answer, one cut before its end or nested too deep included. */
const listOf = (text: string | undefined): unknown[] | undefined => {
    const answer = parsedJson(text);
    return answer.ok && Array.isArray(answer.value) && nestedWithin(answer.value, MAX_DEPTH) ? answer.value : undefined;
};

/** The value with each leaf handed to `leaf` with its place, every entry of a list at one place (`json[].at`), and what it returns put there. */
function mapLeaves(value: unknown, place: string, leaf: (value: unknown, place: string) => unknown): unknown {
    if (Array.isArray(value)) return value.map((v) => mapLeaves(v, `${place}[]`, leaf));
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, mapLeaves(v, `${place}.${k}`, leaf)]));
    return leaf(value, place);
}

/** A list's leaves in order, and what the list is once its times and ids are set aside. */
function readList(list: unknown[], field: string) {
    const leaves: { value: unknown; place: string }[] = [];
    const shape = JSON.stringify(mapLeaves(list, field, (value, place) => (leaves.push({ value, place }), placeholderOf(value) ?? value)));
    return { leaves, shape };
}

/** An answer's fields with the times and ids at these places set aside (`json[].at`, as `maskedFields` names them). */
export function withoutPlaces(fields: Record<string, string>, places: readonly string[]): Record<string, string> {
    const at = new Set(places.filter((p) => p.includes('[]')));
    if (!at.size) return fields;
    return Object.fromEntries(
        Object.entries(fields).map(([field, text]) => {
            const list = isJsonField(field) ? listOf(text) : undefined;
            return [field, list ? JSON.stringify(mapLeaves(list, field, (value, place) => (at.has(place) ? (placeholderOf(value) ?? value) : value))) : text];
        }),
    );
}

/** The places main's own list varies on, when times and ids are all it varies on; and whether the PR has another one in an entry where main repeats its own. */
function varyingIn(field: string, base: GateStep[], pr: GateStep[]): { places: string[]; moved: boolean } {
    const none = { places: [], moved: false };
    if (new Set(base.map((s) => s.fields[field])).size < 2) return none;
    const lists = base.map((s) => listOf(s.fields[field]));
    if (!lists.every((l) => l !== undefined)) return none;
    const rounds = lists.map((l) => readList(l, field));
    const [{ leaves, shape }] = rounds;
    if (rounds.some((r) => r.shape !== shape)) return none;
    const varies = leaves.map((l, i) => rounds.some((r) => r.leaves[i].value !== l.value));
    const places = new Set(leaves.filter((_, i) => varies[i]).map((l) => l.place));
    const moved = pr.some((s) => {
        const list = listOf(s.fields[field]);
        const read = list && readList(list, field);
        return read?.shape === shape && read.leaves.some((l, i) => !varies[i] && places.has(l.place) && l.value !== leaves[i].value);
    });
    return { places: [...places], moved };
}

/**
 * The rounds with the times and ids main's own lists vary on set aside, on both sides, and where they were. A list whose
 * length or another value varies stays as it came. `moved`: the PR has another time or id in an entry where main repeats
 * its own, which the place set aside no longer shows.
 */
export function setAsideVaryingLeaves(steps: GateStep[], max: number): { steps: GateStep[]; places: string[]; moved: boolean } {
    const observer = steps.filter((s) => s.executor === 'observer');
    const base = observer.filter((s) => s.side === 'base');
    const pr = observer.filter((s) => s.side === 'pr');
    const places: string[] = [];
    let moved = false;
    for (const field of new Set(base.flatMap((s) => Object.keys(s.fields).filter(isJsonField)))) {
        const found = varyingIn(field, base, pr);
        if (places.length + found.places.length > max) continue;
        places.push(...found.places);
        moved ||= found.moved;
    }
    if (!places.length) return { steps, places, moved };
    return { steps: steps.map((s) => (s.executor === 'observer' ? { ...s, fields: withoutPlaces(s.fields, places) } : s)), places, moved };
}
