import { suiteTuningHints, type SuiteTuningInput } from './tuning';

const MIN = 60_000;
// 40 specs of 45 s measured wall time each (30 min of work), the longest 2 min, a host that starts in 1 min.
const measured = (over: Partial<SuiteTuningInput> = {}, recipe: Partial<SuiteTuningInput['recipe']> = {}): SuiteTuningInput => ({
    specs: 40,
    totalMs: 30 * MIN,
    longestMs: 2 * MIN,
    shardStartMs: 40_000,
    claimMs: 20_000,
    ...over,
    recipe: { honored: true, specTimeoutSeconds: 600, ...recipe },
});

describe('suiteTuningHints', () => {
    it('suggests nothing before enough is measured', () => {
        expect(suiteTuningHints(measured({ specs: 4 }))).toEqual([]);
        expect(suiteTuningHints(measured({ totalMs: 0 }))).toEqual([]);
    });

    it('suggests nothing for an automatic recipe whose measurements are healthy', () => {
        expect(suiteTuningHints(measured())).toEqual([]);
    });

    it('names a shard ceiling that holds the suite below what its measured work needs, with both wall times', () => {
        const [hint] = suiteTuningHints(measured({}, { shards: 2 }));
        expect(hint).toMatchObject({ kind: 'shards_ceiling', shards: 2, atCeilingMinutes: 16 });
        expect(hint.kind === 'shards_ceiling' && hint.suggestedShards).toBeGreaterThan(2);
        expect(hint.kind === 'shards_ceiling' && hint.atSuggestedMinutes).toBeLessThan(16);
    });

    it('never names the shard ceiling of a generated recipe (the engine ignores it) or one that already fits', () => {
        expect(suiteTuningHints(measured({}, { shards: 2, honored: false }))).toEqual([]);
        expect(suiteTuningHints(measured({}, { shards: 12 }))).toEqual([]);
    });

    it('suggests a spec cap of three times the longest spec, rounded up to the minute, when the recipe sets none', () => {
        expect(suiteTuningHints(measured({ longestMs: 130_000 }, { specTimeoutSeconds: undefined }))).toEqual([{ kind: 'spec_cap', longestSeconds: 130, suggestedSeconds: 420 }]);
        // Short specs need no cap: the shard's own cap is enough.
        expect(suiteTuningHints(measured({ longestMs: 30_000 }, { specTimeoutSeconds: undefined }))).toEqual([]);
    });

    it('says a host start that takes most of a shard makes more hosts a poor trade', () => {
        expect(suiteTuningHints(measured({ shardStartMs: 4 * MIN, claimMs: 2 * MIN }))).toContainEqual({ kind: 'host_start', startSeconds: 360, targetSeconds: 600 });
    });

    it('says a batch is too small when the runner start outweighs a quarter of its work', () => {
        const hints = suiteTuningHints(measured({ pullStartMs: 50_000 }, { batchSpecs: 1 }));
        // 45 s a spec: 50 s of start needs ceil(50 / (45 * 0.25)) = 5 specs a command.
        expect(hints).toContainEqual({ kind: 'batch_start', batchSpecs: 1, pullStartSeconds: 50, suggestedSpecs: 5 });
        expect(suiteTuningHints(measured({ pullStartMs: 50_000 }, { batchSpecs: 8 })).some((h) => h.kind === 'batch_start')).toBe(false);
    });

    it('says when the longest spec does not fit the shard cap', () => {
        expect(suiteTuningHints(measured({ longestMs: 24 * MIN }, { shardTimeoutSeconds: 1500 }))).toContainEqual({ kind: 'shard_cap', longestSeconds: 1440, shardTimeoutSeconds: 1500, suggestedSeconds: 2220 });
    });
});
