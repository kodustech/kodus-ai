import type { MachineSize } from '@libs/runtime/contracts/machine-size';
import { candidatePools } from '@libs/runtime/placement/candidate-pools';

import type { HostPoolReader } from '../../shared/persistence/host-pools';
import type { PgSuiteDemand, SuiteShardHost } from '../../shared/persistence/suite-demand';
import type { SuiteHostDemand } from './suite-engine';

/**
 * The engine's host demand (`SuiteHostDemand`) over `PgSuiteDemand` for one suite run: the pool a demand row names is the
 * perRun pool placement chooses for a claim of the suite's shards (the first candidate, as the cell directory reads it), so
 * the host the fleet starts is the one the claim is reserved on. The environment's size goes with it: without it the demand
 * would land on the default shape's pool while the claim, which asks the size, is reserved on its own shape's pool. No perRun pool admits the org: nothing is written and every
 * asked shard reads `failed`, because a host that cannot come is not waited for.
 */
export class PlacementSuiteDemand implements SuiteHostDemand {
    private readonly retired = new Set<number>();
    private noPool: number[] | undefined;

    constructor(
        private readonly demand: Pick<PgSuiteDemand, 'request' | 'status' | 'end' | 'endShard' | 'orgLoad'>,
        private readonly pools: Pick<HostPoolReader, 'list'>,
        /** `size`: the environment's machine size (its setup's), so the demand lands on the pool of the shape the shard's claim is placed on. */
        private readonly scope: { organizationId: string; suiteRunId: string; size?: MachineSize },
    ) {}

    async request(d: { organizationId: string; environmentId: string; suiteRunId: string; shards: readonly number[] }): Promise<void> {
        const placement = candidatePools(await this.pools.list(), { organizationId: d.organizationId, consumer: 'suite', suiteRunId: d.suiteRunId, shard: d.shards[0] ?? 0, ...this.sized() });
        const first = placement?.pools[0];
        if (!first || !placement.perRun.includes(first)) {
            this.noPool = [...new Set([...(this.noPool ?? []), ...d.shards])].sort((a, b) => a - b);
            return;
        }
        const shards = d.shards.filter((shard) => !this.retired.has(shard));
        await this.demand.request({ poolId: first, ...d, shards });
        // A refresh in flight can renew a shard while it is being retired.
        for (const shard of shards) if (this.retired.has(shard)) await this.endShard(shard);
    }

    /** The account ceiling of the pool the shards' demand goes to (`maxHosts` on its status); undefined: none known, 0, or no such pool. */
    async maxHosts(): Promise<number | undefined> {
        return (await this.shardPool())?.maxHosts || undefined;
    }

    /**
     * The hosts this suite run may plan for so its org does not drain the pool (fleet fair share, reconcile.ts `fairOrder`): the
     * pool's ceiling split between this org and every other org with open demand on it, less what this org already asks for
     * there outside this run; at least one. Alone on the pool, the org gets all of it. Undefined: no ceiling known.
     */
    async fairShare(): Promise<number | undefined> {
        const pool = await this.shardPool();
        if (!pool?.maxHosts) return undefined;
        const load = await this.demand.orgLoad(pool.poolId, this.scope.organizationId, this.scope.suiteRunId);
        return Math.max(1, Math.floor(pool.maxHosts / (load.otherOrgs + 1)) - load.ownElsewhere);
    }

    /** The size the shards' claims ask (suite-service reads it from the setup), as placement takes it. */
    private sized(): { size?: { memoryMb: number; cpus: number } } {
        return this.scope.size ? { size: { memoryMb: this.scope.size.memoryMb, cpus: this.scope.size.cpus } } : {};
    }

    /** The perRun pool a claim of this run's shards goes to (placement's first candidate); none: undefined. */
    private async shardPool() {
        const pools = await this.pools.list();
        const placement = candidatePools(pools, { organizationId: this.scope.organizationId, consumer: 'suite', suiteRunId: this.scope.suiteRunId, shard: 0, ...this.sized() });
        const first = placement?.pools[0];
        if (!first || !placement.perRun.includes(first)) return undefined;
        return pools.find((p) => p.poolId === first);
    }

    async status(): Promise<SuiteShardHost[]> {
        if (this.noPool) return this.noPool.map((shard) => ({ shard, state: 'failed' as const, failure: 'no_pool' }));
        return this.demand.status(this.scope.organizationId, this.scope.suiteRunId);
    }

    async endShard(shard: number): Promise<void> {
        this.retired.add(shard);
        await this.demand.endShard(this.scope.organizationId, this.scope.suiteRunId, shard);
    }

    async end(): Promise<void> {
        await this.demand.end(this.scope.organizationId, this.scope.suiteRunId);
    }
}

/**
 * Main's commits as the classifier counts drift in them (docs/runtime/e2e-suites.md 8.2), head first. The worker holds no Git
 * history: the product counts the commits between the merge base and main with the platform's compare API and sends the count
 * (`mainBehind`, cut at 21), and the history is made of it, main, then that many commits the worker cannot name, then the merge
 * base, so the drift and the age of a baseline are the real ones. Without a count, a merge base that is not main's head is put one
 * commit behind: a drift of at least one, never claimed zero.
 */
export function mainHistoryOf(r: { mainSha: string; mergeBase?: string; mainBehind?: number }): string[] {
    if (!r.mergeBase || r.mergeBase === r.mainSha) return [r.mainSha];
    const behind = Math.max(1, r.mainBehind ?? 1);
    // The commits between are placeholders: no baseline is ever recorded at one, so a lookup walks past them.
    return [r.mainSha, ...Array.from({ length: behind - 1 }, (_, i) => `~main-${i + 1}`), r.mergeBase];
}
