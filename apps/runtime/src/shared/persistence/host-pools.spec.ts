import { poolViewOf } from './host-pools';

const row = (lifecycle: string, perRun: unknown) => ({ pool_id: 'p', scope: 'kodus', provider: 'agent37', lifecycle, weight: 0, cordoned_at: null, spec: { perRun }, status: { scalable: true } });

describe('poolViewOf', () => {
    // Behavior: the size is the VM. A perRun agent37 pool serves the preset of its class's shape, and only a perRun one.
    it('carries the preset a perRun agent37 pool serves, from its class shape, and none for any other pool', () => {
        const shaped = (lifecycle: string, hostClass: unknown) => poolViewOf({ ...row(lifecycle, undefined), spec: { hostClass } }).serves;
        expect(shaped('perRun', { provider: 'agent37', agent37: { size: '4x8' } })).toBe('small');
        expect(shaped('perRun', { provider: 'agent37', agent37: { size: '4x16' } })).toBe('medium');
        expect(shaped('perRun', { provider: 'agent37', agent37: { size: '4x32' } })).toBe('large');
        expect(shaped('perRun', { provider: 'agent37', agent37: { size: '8x64' } })).toBe('xlarge');
        expect(shaped('perRun', { provider: 'agent37', agent37: { size: '2x4' } })).toBeUndefined();
        expect(shaped('perRun', { provider: 'fake', fake: { memoryMb: 16_384 } })).toBeUndefined();
        expect(shaped('pooled', { provider: 'agent37', agent37: { size: '4x32' } })).toBeUndefined();
        expect(shaped('perRun', undefined)).toBeUndefined();
    });

    // Behavior: the suite and placement read the account ceiling the fleet wrote; a null (no limit) or a junk value is no ceiling.
    it('carries the account ceiling the fleet wrote, 0 included, and none for null or junk', () => {
        const withMax = (maxHosts: unknown) => poolViewOf({ ...row('perRun', undefined), status: { scalable: true, maxHosts } }).maxHosts;
        expect(withMax(1)).toBe(1);
        expect(withMax(null)).toBeUndefined();
        // An account that holds no host of the class: kept, so placement and the API's offer run nothing there.
        expect(withMax(0)).toBe(0);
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
