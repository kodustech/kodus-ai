import { decideProbe, type GateStep, LIST_ENTRY_MOVED } from './gate';
import { baseUnstableFields } from './stability';
import { leavesOfFinding } from './stated-intent';
import { withoutPlaces } from './varying-leaves';

const IMAGE = 'img';
let n = 0;
const step = (side: 'base' | 'pr', round: number, json: unknown): GateStep => ({
    stepId: `s${++n}`,
    probeId: 'calls',
    side,
    round,
    executor: 'observer',
    imageId: IMAGE,
    transport: 'ok',
    vmHealth: 'ok',
    timedOut: false,
    fields: { status: '200', json: typeof json === 'string' ? json : JSON.stringify(json) },
    expectedHolds: true,
});
const T0 = 1_798_537_259_814;
const call = (at: unknown, body = 'hello', more = {}) => ({ at, call: 'POST /v1/messages', body, ...more });
const decide = (base: unknown[], pr: unknown[]) => {
    const steps = [...base.map((j, i) => step('base', i + 1, j)), ...pr.map((j, i) => step('pr', i + 1, j))];
    const d = decideProbe(steps, { pinnedImageId: IMAGE });
    if (d.kind !== 'verdict') throw new Error(`asked for more rounds: ${d.reason}`);
    return d;
};

// Seen live (2026-12-29): four checks read the calls an app sent out, a list whose entries carry the time of each call. Main
// varied on `json`, the whole answer, and the Run tested nothing.
describe('a list whose entries carry a time or a generated id', () => {
    it.each<[string, unknown]>([
        ['a number', 1_798_538_400_173],
        ['digits in a text', '1798538400173'],
    ])('a date that became %s is a change: a client that parses the date breaks', (_, at) => {
        const main = [[call('2026-12-29T10:00:00.123Z')], [call('2026-12-29T10:00:09.456Z')]];
        expect(decide(main, [[call('2026-12-29T10:01:00.789Z')], [call('2026-12-29T10:01:08.012Z')]])).toMatchObject({ verdict: 'not_reproduced' });
        expect(decide(main, [[call(at)], [call(at)]])).toMatchObject({ verdict: 'finding' });
    });

    const main = [[call(T0), call(T0 + 19)], [call(T0 + 20_000), call(T0 + 20_018)]];

    it('is the same answer when only those change', () => {
        expect(decide(main, [[call(T0 - 60_000), call(T0 - 59_970)]])).toMatchObject({ verdict: 'not_reproduced', maskedFields: ['json[].at'] });
    });

    it('still shows what the PR changes beside them', () => {
        const pr = [call(T0 - 60_000), call(T0 - 59_970, 'hello, Ana')];
        expect(decide(main, [pr, pr])).toMatchObject({ verdict: 'finding', differingFields: ['json'], maskedFields: ['json[].at'] });
        const longer = [...pr.slice(0, 1), call(T0), call(T0)];
        expect(decide(main, [longer, longer]).verdict).toBe('finding');
        const without = [call(null), call(T0)];
        expect(decide(main, [without, without]).verdict).toBe('finding');
    });

    it('sets aside a date in words and a generated id, however deep', () => {
        const entry = (at: string, id: string) => [{ order: { id, dates: [{ created: at }] }, total: 10 }];
        const base = [entry('2026-12-29T09:00:00.000Z', '0f3e4577-4d99-4b96-b88d-c6d02d438af8'), entry('2026-12-29T09:00:07.120Z', 'c48abd9f-406f-48d5-b25b-b0a3b0052c6c')];
        expect(decide(base, [entry('2026-12-29T09:01:00.500Z', 'aa32e427-02d8-4293-a8d3-8e17b70ec749')])).toMatchObject({ verdict: 'not_reproduced', maskedFields: ['json[].order.id', 'json[].order.dates[].created'] });
    });

    it.each<[string, unknown[]]>([
        ['another value varies too', [[call(T0, 'hello')], [call(T0 + 9, 'hi')]]],
        ['the length varies', [[call(T0)], [call(T0 + 9), call(T0 + 10)]]],
        ['a counter varies', [[call(T0, 'a', { n: 1 })], [call(T0, 'a', { n: 2 })]]],
        ['the answer was cut', [`[{"at":${T0},"call":"PO`, `[{"at":${T0 + 9},"call":"PO`]],
    ])('leaves the check undecided when %s', (_, base) => {
        expect(decide(base, [base[0]])).toMatchObject({ verdict: 'inconclusive', reason: 'the base itself varies on json, which the verdict rests on' });
    });

    // Seen live: the first Run left `json` in the probe's history, and every later one ended undecided on it.
    it('leaves no mark in the history of the probe, and one with something else that varies does', () => {
        const varied = (base: unknown[]) => baseUnstableFields(base.map((j, i) => step('base', i + 1, j)));
        expect(varied(main)).toEqual([]);
        expect(varied([[call(T0, 'hello')], [call(T0 + 9, 'hi')]])).toEqual(['json']);
    });

    it('does the same for a list inside an object, whose change beside the time was missed', () => {
        const inside = (...entries: unknown[]) => ({ data: entries });
        const steps = (json: Record<string, unknown>, side: 'base' | 'pr', round: number) => ({ ...step(side, round, ''), fields: { status: '200', 'json.data': JSON.stringify(json.data) } });
        const base = [steps(inside(call(T0)), 'base', 1), steps(inside(call(T0 + 9_000)), 'base', 2)];
        const pr = (body: string) => [1, 2].map((r) => steps(inside(call(T0 + 60_000, body)), 'pr', r));
        expect(decideProbe([...base, ...pr('hello')], { pinnedImageId: IMAGE })).toMatchObject({ verdict: 'not_reproduced', maskedFields: ['json.data[].at'] });
        const all = [...base, ...pr('hello, Ana')];
        const d = decideProbe(all, { pinnedImageId: IMAGE });
        expect(d).toMatchObject({ verdict: 'finding', differingFields: ['json.data'] });
        // What the PR changed, and not the time beside it.
        expect(leavesOfFinding(d as never, all)?.undescribed.map((l) => l.path)).toEqual(['data[0].body']);
    });

    it('is undecided when the PR has another time in an entry where main repeats its own', () => {
        const base = [[call(T0), call(T0 + 5)], [call(T0), call(T0 + 9_000)]];
        expect(decide(base, [[call(T0), call(T0 + 70_000)]]).verdict).toBe('not_reproduced');
        expect(decide(base, [[call(T0 + 3_600_000), call(T0 + 70_000)]])).toMatchObject({ verdict: 'inconclusive', reason: LIST_ENTRY_MOVED });
    });

    it('leaves a list nested thousands deep as it came', () => {
        const deep = (at: number) => `${'['.repeat(20_000)}${at}${']'.repeat(20_000)}`;
        expect(withoutPlaces({ json: deep(T0) }, ['json[].at']).json).toBe(deep(T0));
        expect(() => decide([deep(T0), deep(T0 + 9)], [deep(T0)])).not.toThrow();
    });

    it('does not touch a time main repeats: one the PR changes is a change', () => {
        const base = [call(T0)];
        const pr = [call(T0 + 3_600_000)];
        expect(decide([base, base], [pr, pr]).verdict).toBe('finding');
    });
});
