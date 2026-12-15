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

    // Behavior: a pool the controller marked not scalable only for a reason that ends by itself stays a placement candidate.
    it('marks a pool recovering only while it is unscalable for breaker_open or rate_budget', () => {
        const of = (status: unknown) => poolViewOf({ ...row('perRun', undefined), status });
        expect(of({ scalable: false, reason: 'breaker_open' }).recovering).toBe(true);
        expect(of({ scalable: false, reason: 'rate_budget' }).recovering).toBe(true);
        for (const reason of ['base_missing', 'invalid_spec', 'provider_not_configured', 'lifecycle_not_built', 'class_unavailable', undefined]) expect(of({ scalable: false, reason }).recovering).toBeUndefined();
        // A reason left over from an earlier pass (the status is merged) means nothing once the pool is scalable.
        expect(of({ scalable: true, reason: 'breaker_open' }).recovering).toBeUndefined();
        expect(poolViewOf({ ...row('pooled', undefined), provider: 'static', status: { scalable: false, reason: 'breaker_open' } }).recovering).toBeUndefined();
    });
});
