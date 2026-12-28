import { afterLostClaim, batchCapMs, batchSize, leaseExpired, QUEUE_BATCH_MAX_SPECS, QUEUE_BATCH_TARGET_MS, QUEUE_MAX_ATTEMPTS, QUEUE_MIN_PULL_MS, pullDueMs, pullSize, queuePlan, queueEntries, splitAtCap } from './queue';

const file = (path: string, sizeBytes = 100) => ({ path, sizeBytes });

describe('queueEntries', () => {
    // The queue hands out the longest spec first, by the stored duration.
    it('orders by the stored duration, longest first', () => {
        const out = queueEntries({ specs: [file('a'), file('b'), file('c')], stats: { a: { p50Ms: 10_000 }, b: { p50Ms: 90_000 }, c: { p50Ms: 40_000 } } });
        expect(out.map((e) => e.spec)).toEqual(['b', 'c', 'a']);
        expect(out.map((e) => e.estMs)).toEqual([90_000, 40_000, 10_000]);
    });

    // A spec the stats never saw is queued with the average of the known ones, as the balance gives it.
    it('gives a spec with no stat the average of the known ones', () => {
        const out = queueEntries({ specs: [file('known1'), file('known2'), file('fresh')], stats: { known1: { p50Ms: 10_000 }, known2: { p50Ms: 30_000 } } });
        expect(out.find((e) => e.spec === 'fresh')?.estMs).toBe(20_000);
    });

    // With no duration stored at all the order is by file size and nothing claims to be an estimate.
    it('orders by file size and carries no estimate when no duration is stored', () => {
        const out = queueEntries({ specs: [file('small', 10), file('big', 900), file('mid', 400)], stats: {} });
        expect(out.map((e) => e.spec)).toEqual(['big', 'mid', 'small']);
        expect(out.every((e) => e.estMs === undefined)).toBe(true);
    });

    // The risk-first order of the design stays: a spec red on the previous push, then one that covers the diff, come before a longer spec.
    it('puts specs red before, then specs covering the diff, ahead of longer ones', () => {
        const out = queueEntries({
            specs: [file('long'), file('covers'), file('redBefore'), file('plain')],
            stats: { long: { p50Ms: 100_000 }, covers: { p50Ms: 5_000 }, redBefore: { p50Ms: 1_000 }, plain: { p50Ms: 50_000 } },
            failedBefore: ['redBefore'],
            diffCoverage: { covers: 2 },
        });
        expect(out.map((e) => e.spec)).toEqual(['redBefore', 'covers', 'long', 'plain']);
        expect(out.map((e) => e.priority)).toEqual([0, 1, 2, 2]);
    });

    // Equal weights never depend on the order the specs arrive in.
    it('breaks a tie by path, whatever the input order', () => {
        const stats = { a: { p50Ms: 1_000 }, b: { p50Ms: 1_000 } };
        expect(queueEntries({ specs: [file('b'), file('a')], stats }).map((e) => e.spec)).toEqual(['a', 'b']);
    });
});

describe('batchSize', () => {
    // A long spec (past the target on its own) is pulled alone: the next one would wait for it.
    it('takes a spec at or over the target alone', () => {
        expect(batchSize([{ estMs: QUEUE_BATCH_TARGET_MS }, { estMs: 1_000 }])).toBe(1);
    });

    // Short specs ride together until their estimates add up to the target, so one runner start serves them all.
    it('takes short specs until their estimates add up to the target', () => {
        const third = Math.ceil(QUEUE_BATCH_TARGET_MS / 3);
        expect(batchSize([{ estMs: third }, { estMs: third }, { estMs: third }, { estMs: third }])).toBe(3);
    });

    // However short they are, a pull never holds more than the maximum.
    it('never takes more than the maximum', () => {
        expect(batchSize(Array.from({ length: 20 }, () => ({ estMs: 1 })))).toBe(QUEUE_BATCH_MAX_SPECS);
    });

    // A spec with no estimate counts as the whole target, so with nothing known every pull is one spec.
    it('takes one spec at a time when nothing is estimated', () => {
        expect(batchSize([{}, {}, {}])).toBe(1);
    });

    // An empty queue gives an empty pull.
    it('takes nothing from an empty queue', () => {
        expect(batchSize([])).toBe(0);
    });
});

describe('lost claims', () => {
    // A spec whose shard was lost once goes back to the queue; one already handed out the maximum times is abandoned.
    it('re-queues while attempts are left and abandons after the last', () => {
        expect(afterLostClaim(1)).toBe('queued');
        expect(afterLostClaim(QUEUE_MAX_ATTEMPTS)).toBe('abandoned');
    });

    // A lease is over at its expiry instant, not before.
    it('says a lease expired at its expiry and not before', () => {
        expect(leaseExpired(1_000, 999)).toBe(false);
        expect(leaseExpired(1_000, 1_000)).toBe(true);
    });
});

describe('the spec cap of a pull', () => {
    // The recipe caps a spec, not a batch: a pull of three may run three times the cap, never forever. No cap, no bound.
    it('gives each spec of a batch the recipe cap and no bound without one', () => {
        expect(batchCapMs(3, 120_000)).toBe(360_000);
        expect(batchCapMs(0, 120_000)).toBe(120_000);
        expect(batchCapMs(3, undefined)).toBeUndefined();
        expect(batchCapMs(3, 0)).toBeUndefined();
    });

    // The runner takes the specs in order: the first it never reported is the one that held the shard, the rest never started.
    it('names the first unreported spec as stuck and gives back the ones after it', () => {
        expect(splitAtCap(['a', 'b', 'c', 'd'], new Set(['a']), { ordered: true })).toEqual({ stuck: ['b'], giveBack: ['c', 'd'] });
        expect(splitAtCap(['a', 'b'], new Set(['a', 'b']), { ordered: true })).toEqual({ stuck: [], giveBack: [] });
    });

    // A runner that runs specs in parallel names no culprit: every unreported spec goes back to the queue.
    it('gives every unreported spec back and names none stuck when the runner does not take them in order', () => {
        expect(splitAtCap(['a', 'b', 'c'], new Set(['a']), { ordered: false })).toEqual({ stuck: [], giveBack: ['b', 'c'] });
    });
});

describe('pullDueMs', () => {
    it("lets an idle shard run a pull too after the runner's start and half its stored time", () => {
        expect(pullDueMs([16_000], 10_000)).toBe(18_000);
        expect(pullDueMs([60_000, 20_000], 10_000)).toBe(50_000);
    });

    it('allows a start nobody measured 15 s', () => {
        expect(pullDueMs([10_000])).toBe(20_000);
    });

    it('has no due time for a spec nothing is stored for', () => {
        expect(pullDueMs([16_000, undefined])).toBeUndefined();
    });
});

describe('pullSize', () => {
    it("splits a shard's share in two pulls while a later pull's start is unmeasured or cheap", () => {
        // 13 min of specs over 5 shards (dev 2026-12-11, suite d1dbe86a): 160 s each, taken in pulls of 80 s, so a sibling that ends
        // early takes what a slow shard has not started.
        expect(pullSize({ totalMs: 800_000, shards: 5, specCount: 26 })).toEqual({ targetMs: 80_000, maxSpecs: 8 });
        expect(pullSize({ totalMs: 800_000, shards: 5, specCount: 26, pullStartMs: 15_000 })).toEqual({ targetMs: 80_000, maxSpecs: 8 });
        expect(pullSize({ totalMs: 90 * 60_000, shards: 10, specCount: 240 })).toEqual({ targetMs: 4.5 * 60_000, maxSpecs: 12 });
    });
    it("takes the share in one pull when a later pull's start costs more than a quarter of it", () => {
        // Cypress under gVisor once took 1 to 3 minutes to start: a 160 s share is not worth a second start of 60 s.
        expect(pullSize({ totalMs: 800_000, shards: 5, specCount: 26, pullStartMs: 60_000 })).toEqual({ targetMs: 180_000, maxSpecs: 8 });
        expect(pullSize({ totalMs: 90 * 60_000, shards: 10, specCount: 120, pullStartMs: 150_000 })).toEqual({ targetMs: 9 * 60_000, maxSpecs: 12 });
    });
    it('never splits a share under two minimum pulls', () => {
        expect(pullSize({ totalMs: 5 * 100_000, shards: 5, specCount: 10 })).toEqual({ targetMs: QUEUE_BATCH_TARGET_MS, maxSpecs: QUEUE_BATCH_MAX_SPECS });
        expect(pullSize({ totalMs: 5 * QUEUE_MIN_PULL_MS * 2, shards: 5, specCount: 10 })).toEqual({ targetMs: QUEUE_MIN_PULL_MS, maxSpecs: QUEUE_BATCH_MAX_SPECS });
    });
    it('keeps the defaults with nothing stored', () => {
        expect(pullSize({ totalMs: undefined, shards: 4, specCount: 10 })).toEqual({ targetMs: QUEUE_BATCH_TARGET_MS, maxSpecs: QUEUE_BATCH_MAX_SPECS });
    });
});

it('fits hosts to the ordered pulls and recomputes the split when the share grows', () => {
    const entries = Array.from({ length: 12 }, () => ({ estMs: 60_000 }));
    expect(queuePlan(entries, 8, 720_000)).toEqual({ shards: 6, pull: { targetMs: 60_000, maxSpecs: 8 } });
    expect(queuePlan(entries, 8, 720_000, 180_000)).toEqual({ shards: 4, pull: { targetMs: 180_000, maxSpecs: 8 } });
});

it.each([NaN, Infinity, -Infinity])('uses a single host for invalid demand %s', (wanted) => {
    expect(queuePlan([{ estMs: 60_000 }, { estMs: 60_000 }], wanted, 120_000).shards).toBe(1);
});

describe('the recipe batch (suite.batch) over the engine sizes', () => {
    const entries = Array.from({ length: 12 }, () => ({ estMs: 60_000 }));
    it('changes nothing when the recipe names no batch', () => {
        expect(queuePlan(entries, 8, 720_000, undefined, undefined)).toEqual(queuePlan(entries, 8, 720_000));
        expect(queuePlan(entries, 8, 720_000, undefined, {})).toEqual(queuePlan(entries, 8, 720_000));
    });
    it('one spec per command feeds every asked host', () => {
        expect(queuePlan(entries, 8, 720_000, undefined, { maxSpecs: 1 })).toEqual({ shards: 8, pull: { targetMs: 180_000, maxSpecs: 1, unknownMs: 0 } });
    });
    it('a larger target fills fewer hosts, since the plan counts the batches it can hand out', () => {
        expect(queuePlan(entries, 8, 720_000, undefined, { targetMs: 240_000 })).toEqual({ shards: 3, pull: { targetMs: 240_000, maxSpecs: 8 } });
    });
    it('replaces only what it names', () => {
        expect(queuePlan(entries, 8, 720_000, undefined, { maxSpecs: 2 }).pull).toEqual({ targetMs: 60_000, maxSpecs: 2, unknownMs: 0 });
    });
    it('a named count holds with nothing measured; without one an unmeasured spec still goes alone', () => {
        const unknown = [{}, {}, {}, {}];
        expect(batchSize(unknown, { targetMs: 180_000, maxSpecs: 3, unknownMs: 0 })).toBe(3);
        expect(batchSize(unknown, { targetMs: 180_000, maxSpecs: 3 })).toBe(1);
    });
});
