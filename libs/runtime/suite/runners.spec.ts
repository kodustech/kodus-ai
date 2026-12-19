import { RUNNER_CAPABILITIES, runnerCapabilities, withBatchOverride } from './runners';

describe('runner capabilities', () => {
    it('keeps the behaviors the engine had by runner name', () => {
        expect(runnerCapabilities('cypress')).toEqual({ specsSeparator: ',', runsInOrder: true, resultsAtSpecEnd: true, shortBatches: true });
        expect(runnerCapabilities('playwright')).toMatchObject({ specsSeparator: ' ', runsInOrder: false, resultsAtSpecEnd: false, shortBatches: false });
    });
    it('gives a custom runner the conservative answers: no order, no culprit at the cap, no short batches', () => {
        expect(RUNNER_CAPABILITIES.custom).toEqual({ specsSeparator: ' ', runsInOrder: false, resultsAtSpecEnd: false, shortBatches: false });
    });
});

describe('withBatchOverride', () => {
    const auto = { targetMs: 180_000, maxSpecs: 8 };
    it('is the engine size with no batch', () => {
        expect(withBatchOverride(auto, undefined)).toBe(auto);
        expect(withBatchOverride(auto, {})).toEqual(auto);
    });
    it('replaces only the sizes the recipe names', () => {
        expect(withBatchOverride(auto, { maxSpecs: 1 })).toEqual({ targetMs: 180_000, maxSpecs: 1, unknownMs: 0 });
        expect(withBatchOverride(auto, { targetMs: 60_000 })).toEqual({ targetMs: 60_000, maxSpecs: 8 });
        expect(withBatchOverride(auto, { maxSpecs: 20, targetMs: 600_000 })).toEqual({ targetMs: 600_000, maxSpecs: 20, unknownMs: 0 });
    });
});
