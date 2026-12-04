import { poolViewOf } from './host-pools';

const row = (lifecycle: string, perRun: unknown) => ({ pool_id: 'p', scope: 'kodus', provider: 'agent37', lifecycle, weight: 0, cordoned_at: null, spec: { perRun }, status: { scalable: true } });

describe('poolViewOf', () => {
    // Behavior: placement reads perRun.ownHostPerSide from the pool row, only on a perRun pool and only when it is exactly true.
    it('carries ownHostPerSide of a perRun pool, and nothing else of it', () => {
        expect(poolViewOf(row('perRun', { ownHostPerSide: true })).ownHostPerSide).toBe(true);
        expect(poolViewOf(row('perRun', { ownHostPerSide: false })).ownHostPerSide).toBeUndefined();
        expect(poolViewOf(row('perRun', { ownHostPerSide: 'yes' })).ownHostPerSide).toBeUndefined();
        expect(poolViewOf(row('perRun', undefined)).ownHostPerSide).toBeUndefined();
        expect(poolViewOf(row('pooled', { ownHostPerSide: true })).ownHostPerSide).toBeUndefined();
    });

    // Behavior: the suite reads the account ceiling the fleet wrote; a null (no limit) or a junk value is no ceiling.
    it('carries the account ceiling the fleet wrote, and none for null or junk', () => {
        const withMax = (maxHosts: unknown) => poolViewOf({ ...row('perRun', undefined), status: { scalable: true, maxHosts } }).maxHosts;
        expect(withMax(1)).toBe(1);
        expect(withMax(null)).toBeUndefined();
        expect(withMax(0)).toBeUndefined();
        expect(withMax('2')).toBeUndefined();
    });
});
