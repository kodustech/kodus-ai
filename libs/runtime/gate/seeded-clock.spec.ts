import { decideProbe, type GateOptions, type GateStep } from './gate';
import { movedWithTheBoot, textMovedWithTheBoot } from './seeded-clock';

const F = 'json.data.items';
const at = (ms: number) => new Date(Date.UTC(2026, 11, 28, 22, 44, 50, 768) + ms).toISOString();
const items = (seed: number, more: Record<string, unknown> = {}) => JSON.stringify([{ id: 1, startsAt: at(seed), endsAt: at(seed + 172_800_000), ...more }]);
/** The PR's app was ready this long after main's. */
const apart = (ms: number) => ({ base: Date.UTC(2026, 11, 28, 22, 45), pr: Date.UTC(2026, 11, 28, 22, 45) + ms });
const moved = (base: string, pr: string, ready = apart(67_000)) => movedWithTheBoot([F], { [F]: base }, { [F]: pr }, ready);

describe('movedWithTheBoot', () => {
    it('names a field whose every time moved by the one distance between the two boots', () => {
        expect(moved(items(0), items(67_471))).toEqual([F]);
        expect(moved(items(67_471), items(0), apart(-67_000))).toEqual([F]);
    });

    it('reads a scalar time, an epoch in milliseconds and a time with an offset', () => {
        const base = { 'json.a': `"${at(0)}"`, 'json.b': '1798497890768', 'json.c': '"2026-12-28T19:44:50.768-03:00"' };
        const pr = { 'json.a': `"${at(5_250)}"`, 'json.b': '1798497896018', 'json.c': '"2026-12-28T19:44:56.018-03:00"' };
        expect(movedWithTheBoot(Object.keys(base), base, pr, apart(5_000))).toEqual(Object.keys(base));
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
        expect(movedWithTheBoot(Object.keys(base), base, { 'json.a': `"${at(67_471)}"`, 'json.b': `"${at(97_471)}"` }, apart(67_000))).toEqual([]);
    });

    it('names nothing when the times moved by another distance than the two apps were ready apart', () => {
        expect(moved(items(0), items(-596_583), apart(3_417))).toEqual([]);
        expect(moved(items(0), items(67_471), apart(-300_000))).toEqual([]);
    });
});

/** Ready at 21:46:47 and 21:47:58 in the zone the texts are written in (UTC-3). */
const READY = { base: Date.parse('2026-12-29T00:46:47Z'), pr: Date.parse('2026-12-29T00:47:58Z') };
const week = (clock: string, more = '') => `week of 28/12, started seg 28/12 ${clock}; next post ter 29/12 ${clock}, store open 11:00-23:00${more}`;

describe('textMovedWithTheBoot', () => {
    const named = (base: string, pr: string, ready = READY) => textMovedWithTheBoot([F], { [F]: base }, { [F]: pr }, ready);

    it('names a text whose clocks moved as the two boots are apart, in any order and across midnight', () => {
        expect(named(week('21:46'), week('21:47'))).toEqual([F]);
        expect(named(week('21:47'), week('21:46'), { base: READY.pr, pr: READY.base })).toEqual([F]);
        expect(named('at 23:59', 'at 00:00', { base: Date.parse('2026-12-29T02:59:50Z'), pr: Date.parse('2026-12-29T03:00:40Z') })).toEqual([F]);
        expect(named('due 2028-12-31T00:46:12Z', 'due 2028-12-31T00:47:20Z')).toEqual([F]);
        expect(named('due 2026-12-29T00:46:12Z, 21:46:12', 'due 2026-12-29T00:47:20Z, 21:47:20')).toEqual([F]);
    });

    it.each([
        ['another word changed too', week('21:46'), week('21:47', ', closed')],
        ['the clock is not the moment the machines were seeded', 'delivery at 19:10', 'delivery at 19:11'],
        ['a date far from the seed moved as the boots did', 'until 2030-01-01T12:00:00Z', 'until 2030-01-01T12:01:00Z'],
        ['a clock moved farther than the boots are apart', week('21:46'), week('21:52')],
        ['one clock moved and another moved by an hour', `${week('21:46')} until 21:46`, `${week('21:47')} until 22:46`],
        ['a time was added', 'at 21:46', 'at 21:47 and 21:47'],
        ['a time was written in another form', 'at 21:46', 'at 21:47:00'],
    ])('names nothing when %s', (_when, base, pr) => {
        expect(named(base, pr)).toEqual([]);
    });

    it('names nothing when the boots are farther apart than one Run starts them', () => {
        expect(named(week('21:46'), week('22:46'), { base: READY.base, pr: READY.base + 3_600_000 })).toEqual([]);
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
    const run = (base: Record<string, string>, pr: Record<string, string>, opts: Partial<GateOptions> = {}) =>
        decideProbe([step('base', 1, base), step('base', 2, base), step('pr', 1, pr), step('pr', 2, pr)], { pinnedImageId: 'img', ...opts });

    // Seen live (2026-12-29): a text of the answer wrote the seed's hour and minute. Known to the history, the probe ended with
    // no conclusion; on an environment with no history yet it read as a regression.
    it("a seeded time inside a text is no change, whether or not earlier Runs saw it vary", () => {
        const [base, pr] = [{ [F]: week('21:46') }, { [F]: week('21:47') }];
        expect(run(base, pr)).toMatchObject({ verdict: 'finding' });
        expect(run(base, pr, { readyAt: READY })).toMatchObject({ verdict: 'not_reproduced', maskedFields: [F] });
        expect(run(base, pr, { readyAt: READY, knownUnstableFields: [F] })).toMatchObject({ verdict: 'not_reproduced', maskedFields: [F] });
        expect(run(base, { [F]: week('21:47', ', closed') }, { readyAt: READY })).toMatchObject({ verdict: 'finding' });
        expect(run(base, { [F]: week('21:47', ', closed') }, { readyAt: READY, knownUnstableFields: [F] })).toMatchObject({ kind: 'more_rounds' });
    });

    it('each side repeating its own times is no change, and the masked field is named', () => {
        expect(run({ [F]: items(0) }, { [F]: items(67_471) }, { readyAt: apart(67_000) })).toMatchObject({ verdict: 'not_reproduced', maskedFields: [F] });
    });

    it('a deadline the PR shortens is a change, and so is any moved time when nobody says when the apps were ready', () => {
        const deadline = (ms: number) => ({ 'json.expiresAt': `"${at(ms)}"` });
        expect(run(deadline(1_800_000), deadline(1_200_000 + 3_417), { readyAt: apart(3_400) })).toMatchObject({ verdict: 'finding', differingFields: ['json.expiresAt'] });
        expect(run({ [F]: items(0) }, { [F]: items(67_471) })).toMatchObject({ verdict: 'finding' });
    });

    it('a body that is one array is masked the same way', () => {
        expect(run({ json: items(0) }, { json: items(67_471) }, { readyAt: apart(67_000) })).toMatchObject({ verdict: 'not_reproduced', maskedFields: ['json'] });
    });

    it('does not hide the field that did change', () => {
        expect(run({ [F]: items(0), 'json.total': '10' }, { [F]: items(67_471), 'json.total': '9' }, { readyAt: apart(67_000) })).toMatchObject({ verdict: 'finding', differingFields: ['json.total'] });
    });

    it('does not count toward the masked ceiling', () => {
        const many = (seed: number) => Object.fromEntries(Array.from({ length: 6 }, (_, i) => [`json.k${i}`, `"${at(seed)}"`]));
        expect(run(many(0), many(67_471), { readyAt: apart(67_000) })).toMatchObject({ verdict: 'not_reproduced' });
    });
});
