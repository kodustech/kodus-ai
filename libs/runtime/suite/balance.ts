// Spec distribution (docs/runtime/e2e-suites.md section 6): longest-processing-
// time-first onto N bins by stored durations, with the fallbacks of the design.
// Pure; the engine calls it with the spec list at the PR sha and the stats store.

export interface SuiteSpecFile {
    path: string;
    sizeBytes: number;
}

/** What `runtime_suite_spec_stats` says about a spec; only the median is read here. */
export interface SpecStat {
    p50Ms: number;
}
export type SpecStats = Readonly<Record<string, SpecStat>>;

export interface SpecBin {
    specs: string[];
    /** Milliseconds on a duration basis, bytes on a size basis. */
    weight: number;
}

export interface BalancedPlan {
    basis: 'duration' | 'size';
    bins: SpecBin[];
}

/**
 * Section 6: the wall time one shard is planned to take, from asking for its host to its last result: its claim (the PR build
 * on the shard's host and the app's boot, `SHARD_CLAIM_KEY`), the runner's start (Cypress verifies, opens the browser, the app
 * warms up: 1 to 3 minutes under gVisor, `SHARD_START_KEY`), then its specs. The claim and the start are paid once per shard,
 * so they are planned once per shard, never spread over the specs. Time comes first: the target is what a customer's own CI
 * takes for a whole suite (11 to 17.5 min on 3 runners for a 74-spec Cypress suite, dev 2026-12-09), less the re-runs after the
 * first pass; the fewest shards that meet it are the cheapest. Capped by RUNTIME_SUITE_MAX_HOSTS and the pool's hosts.
 */
export const TARGET_SHARD_MS = 10 * 60_000;
/** The least spec work the target must leave a shard after its fixed cost; less, and no shard count meets the target. */
export const MIN_SPEC_BUDGET_MS = 60_000;
/**
 * The row of `runtime_suite_spec_stats` that holds an environment's measured shard start (claim ready to the runner's first
 * spec), averaged like a spec. No spec path has this shape (a path never starts with `:`).
 */
export const SHARD_START_KEY = ':shard-start';
/**
 * The row that holds an environment's measured claim time: from a shard asking for its claim to the claim ready (the PR build on
 * the shard's host, or the pull of the shared PR image, and the app's boot). Like the start, a shard pays it once.
 */
export const SHARD_CLAIM_KEY = ':shard-claim';
/**
 * The row that holds an environment's measured start of a later pull: from a shard taking its second or later pull to that pull's
 * first results, less what they reported. The app is up by then, so it is the runner's own start; `pullSize` splits a share only
 * when it is cheap.
 */
export const PULL_START_KEY = ':pull-start';

const byPath = (a: { path: string }, b: { path: string }) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);

function knownAverage(specs: readonly SuiteSpecFile[], stats: SpecStats): number | undefined {
    const known = specs.map((s) => stats[s.path]?.p50Ms).filter((n): n is number => typeof n === 'number');
    return known.length === 0 ? undefined : known.reduce((a, b) => a + b, 0) / known.length;
}

/** The estimated time of each spec: its stored median, else the average of the known ones; undefined with none known. */
export function estimateDurations(specs: readonly SuiteSpecFile[], stats: SpecStats): Map<string, number> | undefined {
    const avg = knownAverage(specs, stats);
    if (avg === undefined) return undefined;
    return new Map(specs.map((s) => [s.path, stats[s.path]?.p50Ms ?? avg]));
}

export function estimateTotalMs(specs: readonly SuiteSpecFile[], stats: SpecStats): number | undefined {
    const d = estimateDurations(specs, stats);
    if (!d) return undefined;
    return Math.round([...d.values()].reduce((a, b) => a + b, 0));
}

export function balanceSpecs(specs: readonly SuiteSpecFile[], stats: SpecStats, binCount: number): BalancedPlan {
    const n = Math.max(1, Math.floor(binCount));
    const bins: SpecBin[] = Array.from({ length: n }, () => ({ specs: [], weight: 0 }));
    const durations = estimateDurations(specs, stats);

    if (durations) {
        const ordered = [...specs].sort((a, b) => durations.get(b.path)! - durations.get(a.path)! || byPath(a, b));
        for (const s of ordered) {
            let lightest = 0;
            for (let i = 1; i < n; i++) if (bins[i].weight < bins[lightest].weight) lightest = i;
            bins[lightest].specs.push(s.path);
            bins[lightest].weight += durations.get(s.path)!;
        }
        return { basis: 'duration', bins };
    }

    // No duration yet (the first run): by file size, dealt round-robin in sorted order.
    const ordered = [...specs].sort((a, b) => b.sizeBytes - a.sizeBytes || byPath(a, b));
    ordered.forEach((s, i) => {
        const bin = bins[i % n];
        bin.specs.push(s.path);
        bin.weight += s.sizeBytes;
    });
    return { basis: 'size', bins };
}

export interface ShardCountInput {
    /** Estimated work, from `estimateTotalMs`; undefined when no duration is stored. */
    totalMs: number | undefined;
    /** `suite.shards`, a ceiling. */
    maxShards: number;
    /** How many hosts the pool can start now. */
    headroom: number;
    specCount: number;
    targetShardMs?: number;
    /** The stored shard start (`SHARD_START_KEY`), paid once per shard before its specs; absent: not measured yet (0). */
    startMs?: number;
    /** The stored claim time (`SHARD_CLAIM_KEY`), paid once per shard before its runner starts; absent: not measured yet (0). */
    claimMs?: number;
    /** The longest spec's estimate: no shard ends before it, so a shard given less work than it only adds a host. Absent: not used. */
    longestMs?: number;
    /**
     * The least work one pull of the dynamic queue takes (`pullSize`). Past total / pullMs shards, the first pulls empty the queue
     * and the shards after them boot a host for nothing (dev 2026-12-11: 12 min of specs, 9 shards planned, pulls of 3 min; 3 hosts
     * never ran a spec, a third of the run's cost). Absent: no queue, or pulls not sized yet.
     */
    pullMs?: number;
}

/**
 * The fewest shards whose wall time meets the target: N = clamp(ceil(total / (target - fixed)), 1, suite.shards, headroom), never
 * more than the specs, where fixed is a shard's claim and runner start. A fixed cost that leaves less than `MIN_SPEC_BUDGET_MS` of
 * the target takes every host it may: no count meets the target, and fewer shards only make the run slower (dev 2026-12-09: a
 * plan that weighed the 8 min PR build as cost first ran 7 shards, a 13.4 min first pass where 20 shards took 8 min), but never
 * more than total / longest spec: no shard ends before its longest spec, so more shards than that cost more and end no sooner.
 * With the dynamic queue, never more than total / pullMs either: the shards past it find the queue empty.
 */
export function shardCount(i: ShardCountInput): number {
    const ceiling0 = Math.max(1, Math.min(i.maxShards, i.headroom, Math.max(1, i.specCount)));
    if (i.totalMs === undefined) return ceiling0;
    const ceiling = i.pullMs !== undefined && i.pullMs > 0 ? Math.max(1, Math.min(ceiling0, Math.ceil(i.totalMs / i.pullMs))) : ceiling0;
    const fixed = Math.max(0, i.startMs ?? 0) + Math.max(0, i.claimMs ?? 0);
    const room = (i.targetShardMs ?? TARGET_SHARD_MS) - fixed;
    const longest = Math.max(0, i.longestMs ?? 0);
    // The run's wall is at least the fixed cost and its longest spec: past total / longest shards, another host only pays the
    // fixed cost again (dev 2026-12-09: 26 specs of 19.7 min, the longest 2.8, a 10.7 min fixed cost; 20 shards planned where 8 end as soon).
    if (room < MIN_SPEC_BUDGET_MS) return longest > 0 ? Math.max(1, Math.min(Math.ceil(i.totalMs / longest), ceiling)) : ceiling;
    return Math.max(1, Math.min(Math.ceil(i.totalMs / Math.max(room, longest)), ceiling));
}

/**
 * What a shard spent before its first spec: from its claim ready (`startedAt`) to its first read results (`firstResultAt`), less
 * the durations those results reported. Undefined when the shard reported nothing.
 */
export function shardStartMs(i: { startedAt: number; firstResultAt?: number; firstDurationsMs: readonly number[] }): number | undefined {
    if (i.firstResultAt === undefined) return undefined;
    const ran = i.firstDurationsMs.reduce((a, b) => a + b, 0);
    return Math.max(0, Math.round(i.firstResultAt - i.startedAt - ran));
}

/**
 * What a spec costs in a shard beyond its own `durationMs`, after the shard's start: the runner's per-spec start and the
 * gaps between results. `wallMs` runs from the shard's first results to its last, `durationsMs` are the specs that reported
 * after the first read (the start is `shardStartMs`, never shared among the specs).
 */
export function perSpecOverheadMs(i: { wallMs: number; durationsMs: readonly number[] }): number {
    if (i.durationsMs.length === 0) return 0;
    const sum = i.durationsMs.reduce((a, b) => a + b, 0);
    return Math.max(0, Math.round((i.wallMs - sum) / i.durationsMs.length));
}

/** The wall time one shard is planned to take: the target, cut to 80% of the shard's cap and of the time left to the suite's deadline, so a plan never promises a shard more than it may use. */
export function shardTargetMs(i: { shardTimeoutMs: number; timeLeftMs?: number }): number {
    const room = Math.min(i.shardTimeoutMs, i.timeLeftMs ?? Infinity);
    return Math.max(1, Math.min(TARGET_SHARD_MS, Math.floor(room * 0.8)));
}
