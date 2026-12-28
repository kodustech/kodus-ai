import { CELL_CAPACITY_SQL, RESERVE_CELL_SQL, RUN_PAIR_HEADROOM, reserveCellFor, sharedCapFor } from './cell-directory';

// dev 2026-12-08, PR #3: a `@kody proof` started a suite and a Run together; the shards filled the org's shared cap (8), the
// Run's base held its claim and its PR side waited in `capacity` until the Run timed out. A shard leaves room for a Run's pair.

/** A pool whose cells are all full for this reservation, and whose org already holds `open` claims on shared cells. */
function fullPool(open: number) {
    const caps: unknown[] = [];
    const pool = {
        query: async (sql: string, params: unknown[] = []) => {
            if (sql === RESERVE_CELL_SQL) {
                caps.push(params[4]);
                const cap = params[4] as number | null;
                return { rows: cap === null || open < cap ? [{ cell_id: 'cell-1' }] : [] };
            }
            if (sql === CELL_CAPACITY_SQL) return { rows: [{ eligible: 1, isolating: 1, granting: 1, free: 1, free_own: 0, shared_open: open }] };
            return { rows: [] };
        },
    };
    return { pool, caps };
}

describe('the org shared cap leaves room for a Run pair beside a suite', () => {
    it('reserves a suite shard under the cap less the pair, any other consumer under the whole cap', () => {
        expect(RUN_PAIR_HEADROOM).toBe(2);
        expect(sharedCapFor('suite', 8)).toBe(6);
        expect(sharedCapFor('runtime', 8)).toBe(8);
        expect(sharedCapFor(undefined, 8)).toBe(8);
        expect(sharedCapFor('suite', null)).toBeNull();
        // A cap smaller than the pair still lets a suite run one shard at a time.
        expect(sharedCapFor('suite', 2)).toBe(1);
    });

    it("refuses a shard org_capacity once the org's claims would leave less than a pair free, while a Run's PR side still gets its slot", async () => {
        // Six claims open (five shards and a Run's base): the next shard waits, the Run's PR side is reserved.
        const shard = fullPool(6);
        expect(await reserveCellFor(shard.pool as never, 'org-1', { consumer: 'suite', sharedClaimCap: 8 })).toMatchObject({ refused: 'org_capacity', cap: 6, open: 6 });
        const pr = fullPool(6);
        expect(await reserveCellFor(pr.pool as never, 'org-1', { consumer: 'runtime', side: 'pr', sharedClaimCap: 8 })).toEqual({ row: { cell_id: 'cell-1' } });
        expect(pr.caps).toEqual([8]);
        // Under the suite's share a shard is reserved as before.
        expect(await reserveCellFor(fullPool(5).pool as never, 'org-1', { consumer: 'suite', sharedClaimCap: 8 })).toEqual({ row: { cell_id: 'cell-1' } });
    });
});
