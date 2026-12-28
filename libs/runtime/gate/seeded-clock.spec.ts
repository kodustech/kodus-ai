import { decideProbe, type GateStep } from './gate';
import { movedWithTheBoot } from './seeded-clock';

const F = 'json.data.items';
const at = (ms: number) => new Date(Date.UTC(2026, 11, 28, 22, 44, 50, 768) + ms).toISOString();
const items = (seed: number, more: Record<string, unknown> = {}) => JSON.stringify([{ id: 1, startsAt: at(seed), endsAt: at(seed + 172_800_000), ...more }]);
const moved = (base: string, pr: string) => movedWithTheBoot([F], { [F]: base }, { [F]: pr });

describe('movedWithTheBoot', () => {
    it('names a field whose every time moved by the one distance between the two boots', () => {
        expect(moved(items(0), items(67_471))).toEqual([F]);
        expect(moved(items(67_471), items(0))).toEqual([F]);
    });

    it('reads a scalar time, an epoch in milliseconds and a time with an offset', () => {
        const base = { 'json.a': `"${at(0)}"`, 'json.b': '1798497890768', 'json.c': '"2026-12-28T19:44:50.768-03:00"' };
        const pr = { 'json.a': `"${at(5_250)}"`, 'json.b': '1798497896018', 'json.c': '"2026-12-28T19:44:56.018-03:00"' };
        expect(movedWithTheBoot(Object.keys(base), base, pr)).toEqual(Object.keys(base));
    });

    it('lets a seed that reads the clock more than once drift by less than a second', () => {
        expect(moved(JSON.stringify([at(0), at(40)]), JSON.stringify([at(67_471), at(67_530)]))).toEqual([F]);
    });

    it.each([
        ['another value of the field changed too', items(0, { total: 10 }), items(67_471, { total: 9 })],
        ['the field gained a key', items(0), items(67_471, { total: 9 })],
        ['one time moved by another distance', JSON.stringify([at(0), at(0)]), JSON.stringify([at(67_471), at(67_471 + 3_600_000)])],
        ['the times moved by whole seconds, as a deadline a PR extends does', items(0), items(60_000)],
        ['the times moved by more than two boots can', items(0), items(3_600_471)],
        ['the values are dates without a time', '["2026-12-28"]', '["2026-12-29"]'],
        ['a number is not an instant', '[1000]', '[1471]'],
    ])('names nothing when %s', (_when, base, pr) => {
        expect(moved(base, pr)).toEqual([]);
    });

    it('names nothing when two fields moved by different distances', () => {
        const base = { 'json.a': `"${at(0)}"`, 'json.b': `"${at(0)}"` };
        expect(movedWithTheBoot(Object.keys(base), base, { 'json.a': `"${at(67_471)}"`, 'json.b': `"${at(97_471)}"` })).toEqual([]);
    });
});

describe('decideProbe on data seeded at boot', () => {
    const step = (side: 'base' | 'pr', round: number, fields: Record<string, string>): GateStep => ({
        stepId: `${side}-${round}`,
        probeId: 'p1',
        side,
        round,
        executor: 'observer',
        imageId: 'img',
        transport: 'ok',
        vmHealth: 'ok',
        timedOut: false,
        fields: { status: '200', ...fields },
        expectedHolds: true,
    });
    const run = (base: Record<string, string>, pr: Record<string, string>) =>
        decideProbe([step('base', 1, base), step('base', 2, base), step('pr', 1, pr), step('pr', 2, pr)], { pinnedImageId: 'img' });

    it('each side repeating its own times is no change, and the masked field is named', () => {
        expect(run({ [F]: items(0) }, { [F]: items(67_471) })).toMatchObject({ verdict: 'not_reproduced', maskedFields: [F] });
    });

    it('a body that is one array is masked the same way', () => {
        expect(run({ json: items(0) }, { json: items(67_471) })).toMatchObject({ verdict: 'not_reproduced', maskedFields: ['json'] });
    });

    it('does not hide the field that did change', () => {
        expect(run({ [F]: items(0), 'json.total': '10' }, { [F]: items(67_471), 'json.total': '9' })).toMatchObject({ verdict: 'finding', differingFields: ['json.total'] });
    });

    it('does not count toward the masked ceiling', () => {
        const many = (seed: number) => Object.fromEntries(Array.from({ length: 6 }, (_, i) => [`json.k${i}`, `"${at(seed)}"`]));
        expect(run(many(0), many(67_471))).toMatchObject({ verdict: 'not_reproduced' });
    });
});
