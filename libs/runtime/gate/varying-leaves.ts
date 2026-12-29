import { parsedJson } from '@libs/runtime/contracts/json-text';

import type { GateStep } from './gate';
import { instantOf } from './seeded-clock';

// An answer that is a list is compared as one field (`json`), and the verdict rests on it: one creation time in one entry
// made main vary on the whole answer, and the check ended inconclusive (seen live: a list of recorded calls, each with its
// time). An object's own `createdAt` is a field of its own and is masked alone; here the same is done inside the list.

const FIELD = 'json';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** What a time or a generated id is compared as; undefined for any other value, which stays compared. */
const placeholderOf = (value: unknown): string | undefined => {
    if (typeof value === 'string' && UUID.test(value)) return '<id>';
    return (typeof value === 'number' || typeof value === 'string') && instantOf(String(value)) !== undefined ? '<time>' : undefined;
};

/** The list a round answered; undefined for any other answer, one cut before its end included. */
const listOf = (s: GateStep): unknown[] | undefined => {
    const answer = parsedJson(s.fields[FIELD]);
    return answer.ok && Array.isArray(answer.value) ? answer.value : undefined;
};

/** The value with each leaf handed to `leaf` with its place, every entry of a list at one place (`[].at`), and what it returns put there. */
function mapLeaves(value: unknown, place: string, leaf: (value: unknown, place: string) => unknown): unknown {
    if (Array.isArray(value)) return value.map((v) => mapLeaves(v, `${place}[]`, leaf));
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, mapLeaves(v, `${place}.${k}`, leaf)]));
    return leaf(value, place);
}

/**
 * The rounds with the times and ids main's own list varies on set aside, on both sides, and where they were. Only when they
 * are all that main varies on: a list of another length, or another value that varies, leaves the rounds as they came.
 */
export function setAsideVaryingLeaves(steps: GateStep[], max: number): { steps: GateStep[]; places: string[] } {
    const asCame = { steps, places: [] };
    const base = steps.filter((s) => s.executor === 'observer' && s.side === 'base');
    if (new Set(base.map((s) => s.fields[FIELD])).size < 2) return asCame;
    const lists = base.map(listOf);
    if (!lists.every((l) => l !== undefined)) return asCame;
    const rounds = lists.map((list) => {
        const leaves: { value: unknown; place: string }[] = [];
        const shape = JSON.stringify(mapLeaves(list, FIELD, (value, place) => (leaves.push({ value, place }), placeholderOf(value) ?? value)));
        return { leaves, shape };
    });
    if (new Set(rounds.map((r) => r.shape)).size > 1) return asCame;
    const places = new Set(rounds[0].leaves.filter((l, i) => rounds.some((r) => r.leaves[i].value !== l.value)).map((l) => l.place));
    if (places.size > max) return asCame;
    return {
        steps: steps.map((s) => {
            const list = s.executor === 'observer' ? listOf(s) : undefined;
            if (!list) return s;
            const json = JSON.stringify(mapLeaves(list, FIELD, (value, place) => (places.has(place) ? (placeholderOf(value) ?? value) : value)));
            return { ...s, fields: { ...s.fields, [FIELD]: json } };
        }),
        places: [...places],
    };
}
