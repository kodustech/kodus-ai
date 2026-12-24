// The hosts a suite run gets (docs/runtime/e2e-suites.md section 5): the run asks for one per shard, never more than
// the pool can start now, and spreads its specs over the hosts it really got instead of waiting for a missing one.
// Pure: the fleet and the engine call it.

import { balanceSpecs, type SpecStats, type SuiteSpecFile } from './balance';

/** How many hosts to ask for: one per shard, at most what the pool can start now, at least one. */
export function hostsToAsk(shards: number, headroom: number): number {
    return Math.max(1, Math.min(Math.floor(shards), Math.floor(headroom)));
}

export interface ShardSpecs {
    shard: number;
    specs: string[];
}

/**
 * Every spec onto the shards that have a host (`hostShards`, their indexes), balanced by the stored durations.
 * The shards without a host get none; with every host there it is the plan the balance made. No host: nothing.
 */
export function spreadOnto(specs: readonly SuiteSpecFile[], stats: SpecStats, hostShards: readonly number[]): ShardSpecs[] {
    const shards = [...new Set(hostShards)].sort((a, b) => a - b);
    if (shards.length === 0) return [];
    const plan = balanceSpecs(specs, stats, shards.length);
    return plan.bins.map((bin, i) => ({ shard: shards[i], specs: bin.specs }));
}

/**
 * The shards whose host looks broken rather than its specs: every spec it reported failed, at least `SICK_HOST_MIN_SPECS` of them,
 * all with one error signature (dev 2026-12-09: a host whose emulator never served failed its 4 specs with `emulator function
 * "store-api" is not serving`, while the same specs passed elsewhere). A re-run on that host only repeats the host, so the PR
 * re-run of its specs goes to another shard's host, which holds the same PR build. Nothing is classified from this: a spec red
 * on a healthy host is red as before.
 */
export const SICK_HOST_MIN_SPECS = 2;
export function sickShards(results: ReadonlyArray<{ shard: number; status: string; errorSignature?: string }>): Set<number> {
    const byShard = new Map<number, Array<{ status: string; errorSignature?: string }>>();
    for (const r of results) byShard.set(r.shard, [...(byShard.get(r.shard) ?? []), r]);
    const sick = new Set<number>();
    for (const [shard, rs] of byShard) {
        if (rs.length < SICK_HOST_MIN_SPECS || rs.some((r) => r.status !== 'failed' || !r.errorSignature)) continue;
        if (new Set(rs.map((r) => r.errorSignature)).size === 1) sick.add(shard);
    }
    return sick;
}
