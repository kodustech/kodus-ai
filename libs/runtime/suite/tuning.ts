import { shardCount, shardTargetMs, TARGET_SHARD_MS } from './balance';

// Measured tuning hints for a suite (docs/runtime/e2e-suites.md section 6.4): what the stored durations say a recipe could change,
// with the numbers that say so. Structured only: the product writes the sentences. A hint is never applied by itself; the recipe
// stays the customer's, and with no hint the automatic sizes are already the best the measurements allow.

/** Fewer measured specs than this and nothing is suggested: a first run's numbers are not a basis for a change. */
export const TUNING_MIN_SPECS = 5;
/** A spec cap is suggested only for a suite whose longest spec takes at least this long. */
export const TUNING_SPEC_CAP_MIN_MS = 60_000;
/** The suggested spec cap: this many times the longest measured spec, rounded up to the minute. */
export const TUNING_SPEC_CAP_FACTOR = 3;
/** A host start (claim plus the shard's own start) past this share of a shard's target makes more hosts a poor trade. */
export const TUNING_START_SHARE = 0.5;
/** A batch whose runner start costs more than this share of its work is too small. */
export const TUNING_PULL_START_SHARE = 0.25;

export interface SuiteTuningInput {
    /** Measured spec rows (the `:` keys apart). */
    specs: number;
    /** Their stored wall times, summed. */
    totalMs: number;
    longestMs: number;
    /** `:shard-start`, `:shard-claim`, `:pull-start` p50s when stored. */
    shardStartMs?: number;
    claimMs?: number;
    pullStartMs?: number;
    /** What the recipe sets, and whether its tuning keys are honored (a committed or submitted recipe). */
    recipe: {
        honored: boolean;
        shards?: number;
        shardTimeoutSeconds?: number;
        specTimeoutSeconds?: number;
        batchSpecs?: number;
    };
}

export type SuiteTuningHint =
    /** `suite.shards` holds the suite below the hosts its measured work needs: `atCeilingMinutes` against `atSuggestedMinutes`. */
    | { kind: 'shards_ceiling'; shards: number; suggestedShards: number; atCeilingMinutes: number; atSuggestedMinutes: number }
    /** No `timeout.spec`: one hung spec holds its host up to the shard's cap. */
    | { kind: 'spec_cap'; longestSeconds: number; suggestedSeconds: number }
    /** A host spends most of a shard's target starting: more hosts mostly buy more starts; a faster boot (template, cache) helps. */
    | { kind: 'host_start'; startSeconds: number; targetSeconds: number }
    /** `batch.specs` makes each command's runner start a large share of its work. */
    | { kind: 'batch_start'; batchSpecs: number; pullStartSeconds: number; suggestedSpecs: number }
    /** The longest spec does not fit the shard's cap. */
    | { kind: 'shard_cap'; longestSeconds: number; shardTimeoutSeconds: number; suggestedSeconds: number };

const DEFAULT_SHARD_TIMEOUT_MS = 25 * 60_000;
const MAX_TIMEOUT_SECONDS = 7200;
const SHARDS_LIMIT = 24;
const BATCH_SPECS_LIMIT = 50;
const minutes = (ms: number) => Math.max(1, Math.round(ms / 60_000));
const upToMinute = (seconds: number) => Math.ceil(seconds / 60) * 60;

/** The hints the measurements support, most useful first. Empty when too little is measured or nothing would help. */
export function suiteTuningHints(i: SuiteTuningInput): SuiteTuningHint[] {
    if (i.specs < TUNING_MIN_SPECS || i.totalMs <= 0) return [];
    const out: SuiteTuningHint[] = [];
    const shardTimeoutMs = (i.recipe.shardTimeoutSeconds ?? DEFAULT_SHARD_TIMEOUT_MS / 1000) * 1000;
    const targetMs = shardTargetMs({ shardTimeoutMs });
    const fixedMs = Math.max(0, i.shardStartMs ?? 0) + Math.max(0, i.claimMs ?? 0);
    const wallAt = (shards: number) => fixedMs + Math.max(i.longestMs, i.totalMs / shards);

    if (i.recipe.honored && i.recipe.shards !== undefined) {
        const auto = shardCount({
            totalMs: i.totalMs,
            maxShards: SHARDS_LIMIT,
            headroom: SHARDS_LIMIT,
            specCount: i.specs,
            targetShardMs: targetMs,
            ...(i.shardStartMs !== undefined ? { startMs: i.shardStartMs } : {}),
            ...(i.claimMs !== undefined ? { claimMs: i.claimMs } : {}),
            longestMs: i.longestMs,
        });
        // Only when the change is worth a host: at least a minute and a tenth of the wall time saved.
        const now = wallAt(i.recipe.shards);
        const then = wallAt(auto);
        if (auto > i.recipe.shards && now - then >= Math.max(60_000, now * 0.1)) {
            out.push({ kind: 'shards_ceiling', shards: i.recipe.shards, suggestedShards: auto, atCeilingMinutes: minutes(now), atSuggestedMinutes: minutes(then) });
        }
    }

    if (i.longestMs > shardTimeoutMs * 0.8) {
        const suggested = Math.min(MAX_TIMEOUT_SECONDS, upToMinute((i.longestMs * 1.5 + fixedMs) / 1000));
        if (suggested * 1000 > shardTimeoutMs) out.push({ kind: 'shard_cap', longestSeconds: Math.round(i.longestMs / 1000), shardTimeoutSeconds: Math.round(shardTimeoutMs / 1000), suggestedSeconds: suggested });
    }

    if (i.recipe.specTimeoutSeconds === undefined && i.longestMs >= TUNING_SPEC_CAP_MIN_MS) {
        const suggested = Math.min(MAX_TIMEOUT_SECONDS, Math.max(120, upToMinute((i.longestMs * TUNING_SPEC_CAP_FACTOR) / 1000)));
        if (suggested * 1000 < shardTimeoutMs) out.push({ kind: 'spec_cap', longestSeconds: Math.round(i.longestMs / 1000), suggestedSeconds: suggested });
    }

    if (i.recipe.honored && i.recipe.batchSpecs !== undefined && i.pullStartMs !== undefined && i.pullStartMs > 0) {
        const avg = i.totalMs / i.specs;
        const work = avg * i.recipe.batchSpecs;
        if (i.pullStartMs > work * TUNING_PULL_START_SHARE) {
            const suggestedSpecs = Math.min(BATCH_SPECS_LIMIT, Math.ceil(i.pullStartMs / (avg * TUNING_PULL_START_SHARE)));
            if (suggestedSpecs > i.recipe.batchSpecs) out.push({ kind: 'batch_start', batchSpecs: i.recipe.batchSpecs, pullStartSeconds: Math.round(i.pullStartMs / 1000), suggestedSpecs });
        }
    }

    if (fixedMs > Math.min(targetMs, TARGET_SHARD_MS) * TUNING_START_SHARE) {
        out.push({ kind: 'host_start', startSeconds: Math.round(fixedMs / 1000), targetSeconds: Math.round(targetMs / 1000) });
    }
    return out;
}
