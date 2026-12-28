import type { PoolView } from '@libs/runtime/placement/candidate-pools';

import type { SuiteShardHost } from '../../shared/persistence/suite-demand';
import { mainHistoryOf, PlacementSuiteDemand } from './suite-adapters';

const pool = (over: Partial<PoolView>): PoolView => ({ poolId: 'agent37-1', scope: 'kodus', provider: 'agent37', lifecycle: 'perRun', weight: 1, labels: {}, cordoned: false, scalable: true, ...over });

function world(pools: PoolView[], status: SuiteShardHost[] = [], load = { otherOrgs: 0, ownElsewhere: 0 }, size?: { memoryMb: number; cpus: number }) {
    const requests: Array<Record<string, unknown>> = [];
    const ended: string[] = [];
    const loads: unknown[][] = [];
    const demand = {
        request: async (d: Record<string, unknown>) => void requests.push(d),
        status: async () => status,
        endShard: async (org: string, run: string, shard: number) => void ended.push([org, run, shard].join('/')),
        end: async (_org: string, run: string) => void ended.push(run),
        orgLoad: async (...a: unknown[]) => {
            loads.push(a);
            return load;
        },
    };
    const adapter = new PlacementSuiteDemand(demand as never, { list: async () => pools }, { organizationId: 'org-a', suiteRunId: 'run-1', ...(size ? { size } : {}) });
    return { adapter, requests, ended, loads, demand };
}
const ask = { organizationId: 'org-a', environmentId: 'env-1', suiteRunId: 'run-1', shards: [0, 1] };

describe('the host demand of a suite run', () => {
    it('writes one demand per shard on the perRun pool placement would choose, the pool a claim of its shard goes to', async () => {
        const w = world([pool({ poolId: 'static-1', provider: 'static', lifecycle: 'pooled' }), pool({ poolId: 'agent37-1' })]);
        await w.adapter.request(ask);
        expect(w.requests).toEqual([{ poolId: 'agent37-1', organizationId: 'org-a', environmentId: 'env-1', suiteRunId: 'run-1', shards: [0, 1] }]);
    });

    // Behavior: the demand went to the default shape's pool (S) while the shard's claim, which asks the environment's size,
    // was reserved on its own shape's pool (M): the fleet made a host nobody used and the claim waited for another.
    it("writes the demand on the pool of the environment's shape, the one the shard's sized claim is reserved on", async () => {
        const shapes = [pool({ poolId: 'a37-s', serves: 'small', weight: 9 }), pool({ poolId: 'a37-m', serves: 'medium', maxHosts: 4 })];
        const w = world(shapes, [], { otherOrgs: 0, ownElsewhere: 0 }, { memoryMb: 16_384, cpus: 4 });
        await w.adapter.request(ask);
        expect(w.requests).toEqual([expect.objectContaining({ poolId: 'a37-m' })]);
        expect(await w.adapter.maxHosts()).toBe(4);
        // With no size (a record from before sizes): the default shape, as placement reads it.
        const unsized = world(shapes);
        await unsized.adapter.request(ask);
        expect(unsized.requests).toEqual([expect.objectContaining({ poolId: 'a37-s' })]);
    });

    it('ends a shard again if it retired during a refresh and omits it from subsequent refreshes', async () => {
        const w = world([pool({})]);
        const request = w.demand.request;
        w.demand.request = async (d) => {
            await w.adapter.endShard(0);
            await request(d);
        };
        await w.adapter.request(ask);
        w.demand.request = request;
        await w.adapter.request(ask);
        expect(w.ended).toEqual(['org-a/run-1/0', 'org-a/run-1/0']);
        expect(w.requests[1].shards).toEqual([1]);
    });

    it('reads the shard states the fleet and the cells report, and ends the run demand', async () => {
        const w = world([pool({})], [{ shard: 0, state: 'ready' }, { shard: 1, state: 'starting' }]);
        await w.adapter.request(ask);
        expect(await w.adapter.status()).toEqual([{ shard: 0, state: 'ready' }, { shard: 1, state: 'starting' }]);
        await w.adapter.end();
        expect(w.ended).toEqual(['run-1']);
    });

    it("reads the account ceiling of the pool its shards go to, and none when no perRun pool takes them", async () => {
        expect(await world([pool({ maxHosts: 1 })]).adapter.maxHosts()).toBe(1);
        expect(await world([pool({})]).adapter.maxHosts()).toBeUndefined();
        expect(await world([pool({ scope: 'org:org-b', maxHosts: 1 })]).adapter.maxHosts()).toBeUndefined();
    });

    it("gives a suite its org's fair share of the pool: the ceiling split between the orgs with demand on it, less what the org holds elsewhere", async () => {
        // Alone: the whole pool.
        expect(await world([pool({ maxHosts: 32 })]).adapter.fairShare()).toBe(32);
        // Another org asks the pool too: half.
        const two = world([pool({ maxHosts: 32 })], [], { otherOrgs: 1, ownElsewhere: 0 });
        expect(await two.adapter.fairShare()).toBe(16);
        expect(two.loads).toEqual([['agent37-1', 'org-a', 'run-1']]);
        // The org's other suite already holds 12 of its 16.
        expect(await world([pool({ maxHosts: 32 })], [], { otherOrgs: 1, ownElsewhere: 12 }).adapter.fairShare()).toBe(4);
        // Never below one host: a suite always runs, if slower.
        expect(await world([pool({ maxHosts: 32 })], [], { otherOrgs: 0, ownElsewhere: 40 }).adapter.fairShare()).toBe(1);
        expect(await world([pool({ maxHosts: 2 })], [], { otherOrgs: 5, ownElsewhere: 0 }).adapter.fairShare()).toBe(1);
    });

    it('has no fair share to give when the pool has no known ceiling or no perRun pool takes the shards', async () => {
        expect(await world([pool({})]).adapter.fairShare()).toBeUndefined();
        expect(await world([pool({ scope: 'org:org-b', maxHosts: 4 })]).adapter.fairShare()).toBeUndefined();
    });

    it('with no perRun pool for this org every asked shard is failed at once, so the engine does not wait ten minutes for a host that cannot come', async () => {
        const w = world([pool({ scope: 'org:org-b' }), pool({ poolId: 'static-1', provider: 'static', lifecycle: 'pooled' })]);
        await w.adapter.request(ask);
        expect(w.requests).toEqual([]);
        expect(await w.adapter.status()).toEqual([
            { shard: 0, state: 'failed', failure: 'no_pool' },
            { shard: 1, state: 'failed', failure: 'no_pool' },
        ]);
    });
});

describe('the history of main a suite run counts drift in', () => {
    const A = 'a'.repeat(40);
    const B = 'b'.repeat(40);
    it('is main alone when the merge base is main: no drift', () => {
        expect(mainHistoryOf({ mainSha: A, mergeBase: A })).toEqual([A]);
    });
    it('puts the merge base one commit behind main when they differ: the drift is at least one, never claimed zero', () => {
        expect(mainHistoryOf({ mainSha: A, mergeBase: B })).toEqual([A, B]);
    });
    it('with the product\'s count, puts the merge base exactly that many commits behind main, so the drift and the age of a baseline are real', () => {
        const h = mainHistoryOf({ mainSha: A, mergeBase: B, mainBehind: 4 });
        expect(h).toHaveLength(5);
        expect(h[0]).toBe(A);
        expect(h.indexOf(B)).toBe(4);
        // The commits between are placeholders the worker cannot name, never shas a baseline could be found at.
        expect(h.slice(1, 4).every((x) => !/^[0-9a-f]{40}$/.test(x))).toBe(true);
    });
    it('a count of zero with a merge base that is main is no drift; a count of zero with another merge base is still at least one', () => {
        expect(mainHistoryOf({ mainSha: A, mergeBase: A, mainBehind: 0 })).toEqual([A]);
        expect(mainHistoryOf({ mainSha: A, mergeBase: B, mainBehind: 0 })).toEqual([A, B]);
    });
    it('is main alone for a baseline, which has no merge base', () => {
        expect(mainHistoryOf({ mainSha: A })).toEqual([A]);
    });
});
