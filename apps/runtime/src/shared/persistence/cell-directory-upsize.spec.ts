import { logUpsized, reserveCellFor } from './cell-directory';

// The rollout rule (docs/runtime/knobs.md "The machine size and the VM shape"): a claim placed on a larger shape than its
// own is said, so the cost of the bigger VM is seen; a claim nothing as large runs is refused before anything is reserved.
describe('placement on a larger shape', () => {
    it('says an upsize with the presets and the pool, and nothing for a placement on its own shape', () => {
        const lines: Array<[string, Record<string, unknown>]> = [];
        const log = (msg: string, fields: Record<string, unknown>) => void lines.push([msg, fields]);
        logUpsized(log, { pools: ['a37-l'], upsized: { from: 'small', to: 'large' } }, { organizationId: 'org-a', runId: 'r-1' });
        logUpsized(log, { pools: ['a37-s'] }, { organizationId: 'org-a', runId: 'r-2' });
        logUpsized(undefined, { pools: ['a37-l'], upsized: { from: 'small', to: 'large' } }, {});
        expect(lines).toEqual([['placement.size_upsized', { organizationId: 'org-a', runId: 'r-1', asked: 'small', runsOn: 'large', poolId: 'a37-l' }]]);
    });

    it('refuses size_unavailable a claim nothing as large runs, sized or not, before any query', async () => {
        const db = { query: jest.fn(async () => ({ rows: [] })) };
        const placement = { pools: [], perRun: [], sizeUnserved: true };
        expect(await reserveCellFor(db, 'org-a', { consumer: 'runtime', runId: 'r-1', placement, size: { memoryMb: 65_536, cpus: 8 } })).toEqual({ refused: 'size_unavailable', size: { memoryMb: 65_536, cpus: 8 }, largest: null });
        // No size named (a record from before sizes) is the default preset S.
        expect(await reserveCellFor(db, 'org-a', { consumer: 'runtime', runId: 'r-1', placement })).toEqual({ refused: 'size_unavailable', size: { memoryMb: 8_192, cpus: 4 }, largest: null });
        expect(db.query).not.toHaveBeenCalled();
    });
});
