import { featureLogFields } from './cell-hub';

describe('featureLogFields', () => {
    // QA, 2026-12-10: `cell.hello` joined every feature into one field, which the logger cuts at 512 characters, so the
    // newest features (hubSource, linkSource) never showed.
    it('keeps every feature name whole across fields that each fit the log string cap', () => {
        const features = Array.from({ length: 60 }, (_, i) => `feature${String(i).padStart(2, '0')}LongName`);
        const fields = featureLogFields([...features, 'hubSource', 'linkSource']);

        expect(fields.featureCount).toBe(62);
        const pieces = Object.entries(fields).filter(([k]) => k.startsWith('features')).map(([, v]) => String(v));
        expect(pieces.length).toBeGreaterThan(1);
        for (const piece of pieces) expect(piece.length).toBeLessThanOrEqual(512);
        expect(pieces.join(',').split(',')).toEqual([...features, 'hubSource', 'linkSource']);
    });

    it('a short list stays one field, and no features is a count of zero', () => {
        expect(featureLogFields(['a', 'b'])).toEqual({ featureCount: 2, features: 'a,b' });
        expect(featureLogFields([])).toEqual({ featureCount: 0 });
    });
});
