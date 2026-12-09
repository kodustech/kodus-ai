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
 * Section 6: the wall time one shard is planned to take, from its claim ready to its last result. A shard's host comes ready
 * from a spare and takes the PR image the build shared, but before its first spec reports the runner starts (Cypress verifies,
 * opens the browser, the app warms up: 1 to 3 minutes under gVisor, measured on dev 2026-12-09). That start is paid once per
 * shard, so it is planned once per shard (`SHARD_START_KEY`), never spread over the specs: the specs of a shard get what is
 * left of this target after it, at least `MIN_SPEC_BUDGET_MS`. Capped by RUNTIME_SUITE_MAX_HOSTS and the pool's hosts.
 */
export const TARGET_SHARD_MS = 5 * 60_000;
/** The least spec work a shard is planned for, whatever its start costs: a start longer than the target still runs some specs. */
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
}

/**
 * N = clamp(ceil(total / budget), 1, suite.shards, headroom), and never more than the specs. A shard's fixed cost is its claim and its
 * runner's start; its specs get what the target leaves after it, and never less than the fixed cost itself, so the fixed cost is at most
 * half of a shard's machine time: one more shard costs a whole fixed cost and saves less wall time than that (dev 2026-12-09: a 6.5 min
 * PR build per shard planned 20 shards for 53 min of specs, 636 machine-minutes for a 30 min run).
 */
export function shardCount(i: ShardCountInput): number {
    const ceiling = Math.max(1, Math.min(i.maxShards, i.headroom, Math.max(1, i.specCount)));
    if (i.totalMs === undefined) return ceiling;
    const fixed = Math.max(0, i.startMs ?? 0) + Math.max(0, i.claimMs ?? 0);
    const budget = Math.max(MIN_SPEC_BUDGET_MS, (i.targetShardMs ?? TARGET_SHARD_MS) - fixed, fixed);
    const wanted = Math.ceil(i.totalMs / budget);
    return Math.max(1, Math.min(wanted, ceiling));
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
