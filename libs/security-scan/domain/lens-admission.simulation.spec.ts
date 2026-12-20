import { LensCostLedger } from './plan-forecast';

/**
 * Deterministic replay, no model: the per-class lens costs and the 4 lanes of
 * a real USD 3 scan (55 lens runs, 51M tokens, USD 2.84 spent when the cap
 * stopped it, at least 3 lenses cut midway) through the admission, against
 * the same cap.
 *
 * What is real: the tokens each class's lens runs took (the scan's usage by
 * run name), the 4 units audited at once, and the cap. What is modeled: the
 * plan is 20 units of the 6 usual classes (the data does not split the 55
 * runs by unit), and a lens costs its class's mean, accruing evenly over its
 * run. A lens running when the cap is reached is cut: read in part, paid
 * for, and run again from the start by the carried-on scan.
 */
const TOKENS_PER_RUN: Record<string, number> = {
    authz: 9_866_000 / 11,
    misconfiguration: 9_558_000 / 11,
    injection: 8_536_000 / 10,
    resource_exhaustion: 8_336_000 / 9,
    data_exposure: 7_267_000 / 8,
    ssrf: 3_140_000 / 5,
};
/** USD per token, so that the 55 real lens runs add up to the lens share of USD 2.84. */
const USD_PER_TOKEN = (2.84 * 0.93) / 47_895_000;

const UNITS: string[][] = Array.from({ length: 20 }, () => [
    'authz',
    'misconfiguration',
    'injection',
    'resource_exhaustion',
    'data_exposure',
    'ssrf',
]);

/** The lens share of the USD 3 limit. */
const CAP = 3 * 0.93;
const LANES = 4;

interface Lane {
    unit: number | null;
    index: number;
    /** When the lens running in it ends; null when idle. */
    endsAt: number | null;
}

function replay(admission: boolean) {
    const costOf = (unit: number, index: number) =>
        TOKENS_PER_RUN[UNITS[unit][index]] * USD_PER_TOKEN;
    const ledger = new LensCostLedger();
    const lanes: Lane[] = Array.from({ length: LANES }, () => ({
        unit: null,
        index: 0,
        endsAt: null,
    }));
    let spent = 0;
    let now = 0;
    let nextUnit = 0;
    let stopped = false;
    let finished = 0;
    let cut = 0;

    const running = () => lanes.filter((l) => l.endsAt !== null);
    const start = (lane: Lane) => {
        if (stopped) return;
        if (lane.unit === null || lane.index >= UNITS[lane.unit].length) {
            if (nextUnit >= UNITS.length) {
                lane.unit = null;
                return;
            }
            lane.unit = nextUnit++;
            lane.index = 0;
        }
        const refused = admission
            ? !ledger.admits(CAP - spent, running().length)
            : spent >= CAP;
        if (refused) {
            // No lens starts after the first refusal: the unit waits.
            stopped = true;
            return;
        }
        lane.endsAt = now + costOf(lane.unit, lane.index);
    };

    lanes.forEach(start);
    while (running().length) {
        const active = running();
        const next = Math.min(...active.map((l) => l.endsAt!));
        // A lens of cost c lasts c, so each running lens spends 1 USD per unit of time.
        const burn = (next - now) * active.length;
        if (spent + burn >= CAP) {
            // The cap comes before the next lens ends: all in flight are cut.
            cut += active.length;
            spent = CAP;
            break;
        }
        spent += burn;
        now = next;
        for (const lane of active) {
            if (lane.endsAt! > now + 1e-12) continue;
            finished++;
            ledger.record(costOf(lane.unit!, lane.index));
            lane.index++;
            lane.endsAt = null;
            start(lane);
        }
    }
    return { finished, cut, spent };
}

describe('lens admission replayed on the lens costs of a real USD 3 scan', () => {
    it('the measured class costs add up to the real lens spend', () => {
        const counts = [11, 11, 10, 9, 8, 5];
        const classes = Object.keys(TOKENS_PER_RUN);
        const total = classes.reduce(
            (sum, c, i) => sum + TOKENS_PER_RUN[c] * counts[i],
            0,
        );
        // 55 lens runs less the secrets run, which this plan leaves out.
        expect(total * USD_PER_TOKEN).toBeCloseTo(2.84 * 0.93 * 0.975, 1);
    });

    it('without the admission, the lenses running at the cap are cut midway', () => {
        const before = replay(false);
        expect(before.cut).toBeGreaterThanOrEqual(3);
    });

    it('with it, no lens is cut at the same cap, and it reads nearly as many', () => {
        const before = replay(false);
        const after = replay(true);
        expect(after.cut).toBe(0);
        expect(after.spent).toBeLessThanOrEqual(CAP);
        // What it gives up is the lenses it would have cut, and the few it
        // left unstarted for the headroom it could not trust.
        expect(after.finished).toBeGreaterThanOrEqual(before.finished - 4);
        expect(after.finished).toBeGreaterThanOrEqual(35);
    });
});
