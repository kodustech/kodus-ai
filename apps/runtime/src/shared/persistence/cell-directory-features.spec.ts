import { CELL_CAPACITY_SQL, RESERVE_CELL_SQL, requiredFeaturesParam, reserveCellFor } from './cell-directory';

// A claim whose repository the hub serves (repoSource, from a source ticket) needs a cell that named hubSource in its
// hello: reserveCell's requiredFeatures. Only such a cell is reserved; when none is connected the answer is
// feature_unavailable, never an older cell that would refuse the claim at the hub.

/** A directory with `withFeature` cells naming the features asked, out of `eligible` connected ones, each with a free slot. */
function pool(eligible: number, withFeature: number) {
    const reserveParams: unknown[][] = [];
    const capacityParams: unknown[][] = [];
    const db = {
        query: async (sql: string, params: unknown[] = []) => {
            if (sql === RESERVE_CELL_SQL) {
                reserveParams.push(params);
                const asked = params[12];
                return { rows: (asked === null ? eligible : withFeature) > 0 ? [{ cell_id: 'cell-1' }] : [] };
            }
            if (sql === CELL_CAPACITY_SQL) {
                capacityParams.push(params);
                const featured = params[8] === null ? eligible : withFeature;
                return { rows: [{ eligible, featured, isolating: featured, granting: featured, free: featured, free_own: 0, shared_open: 0 }] };
            }
            return { rows: [] };
        },
    };
    return { db, reserveParams, capacityParams };
}

describe('reserveCell requiredFeatures', () => {
    it('filters cells on the features they named in the hello', () => {
        expect(RESERVE_CELL_SQL).toContain('features @> $13::text[]');
        expect(CELL_CAPACITY_SQL).toContain('features @> $9::text[]');
    });

    it('passes the features to the reservation and refuses feature_unavailable when no connected cell named them', async () => {
        const none = pool(2, 0);
        expect(await reserveCellFor(none.db as never, 'org-1', { requiredFeatures: ['hubSource'] })).toEqual({ refused: 'feature_unavailable', features: ['hubSource'] });
        expect(none.reserveParams[0][12]).toEqual(['hubSource']);
        expect(none.capacityParams[0][8]).toEqual(['hubSource']);
        const some = pool(2, 1);
        expect(await reserveCellFor(some.db as never, 'org-1', { requiredFeatures: ['hubSource'] })).toEqual({ row: { cell_id: 'cell-1' } });
    });

    it('asks nothing of a cell when no feature is required', async () => {
        const p = pool(1, 0);
        expect(await reserveCellFor(p.db as never, 'org-1', {})).toEqual({ row: { cell_id: 'cell-1' } });
        expect(p.reserveParams[0][12]).toBeNull();
        expect(await reserveCellFor(p.db as never, 'org-1', { requiredFeatures: [] })).toEqual({ row: { cell_id: 'cell-1' } });
    });

    it('takes only names of the closed feature set, deduplicated', () => {
        expect(requiredFeaturesParam(undefined)).toBeNull();
        expect(requiredFeaturesParam(['workspace', 'hubSource', 'hubSource'])).toEqual(['hubSource', 'workspace']);
        expect(() => requiredFeaturesParam(['hubSource', 'notAFeature'])).toThrow('unknown cell feature(s) required: notAFeature');
    });
});
