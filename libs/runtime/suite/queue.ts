import { estimateDurations, type SpecStats, type SuiteSpecFile } from './balance';
import { type SuiteBatchOverride, withBatchOverride } from './runners';

// The dynamic spec queue's pure rules (docs/runtime/e2e-suites.md section 6, "Dynamic queue"): what goes into a suite run's
// queue and in which order, how much a shard takes at once, and what happens to a claim that is not finished in time. The
// store (`PgSuiteQueue`) and the engine apply them; nothing here reads a clock or a database.

/** A claim is a lease: a shard that does not renew it within this time is taken to be dead and its specs go back to the queue. */
export const QUEUE_LEASE_MS = 3 * 60_000;
/** A spec is handed out at most this many times (the first claim and one more after a lost shard); past it the spec is `infra` for the fresh host. */
export const QUEUE_MAX_ATTEMPTS = 2;
/** A shard takes about this much estimated work per pull: a short spec rides with others (one runner start for all), a long one goes alone. */
export const QUEUE_BATCH_TARGET_MS = 180_000;
/** Never more specs than this in one pull, whatever their estimates. */
export const QUEUE_BATCH_MAX_SPECS = 8;
/** How often an idle shard looks at the queue again (a peer's lease may have lapsed). */
export const QUEUE_IDLE_POLL_MS = 5_000;

export interface QueueEntry {
    spec: string;
    /** 0: red on the previous push; 1: covers the diff; 2: the rest (the risk-first order of 6.1, now the queue's). */
    priority: 0 | 1 | 2;
    /** The order key inside a priority, larger first: the estimated ms, else the file size in bytes. */
    weight: number;
    /** The estimated ms, absent with no stored duration at all: such a spec is pulled alone. */
    estMs?: number;
}

/**
 * The queue of a run, in the order it is handed out: risk first (red before, then covering the diff), then longest first by the
 * stored duration (the longest-processing-time rule, now applied while the run goes instead of once up front), the file size
 * when nothing is stored, the path last so the order never depends on how the specs arrive.
 */
export function queueEntries(i: { specs: readonly SuiteSpecFile[]; stats: SpecStats; failedBefore?: readonly string[]; diffCoverage?: Readonly<Record<string, number>> }): QueueEntry[] {
    const durations = estimateDurations(i.specs, i.stats);
    const failed = new Set(i.failedBefore ?? []);
    return i.specs
        .map((s): QueueEntry => {
            const estMs = durations ? Math.round(durations.get(s.path)!) : undefined;
            return { spec: s.path, priority: failed.has(s.path) ? 0 : (i.diffCoverage?.[s.path] ?? 0) > 0 ? 1 : 2, weight: estMs ?? s.sizeBytes, ...(estMs !== undefined ? { estMs } : {}) };
        })
        .sort((a, b) => a.priority - b.priority || b.weight - a.weight || (a.spec < b.spec ? -1 : a.spec > b.spec ? 1 : 0));
}

/**
 * How many of the next entries one pull takes: from the head of the queue until their estimates add up to `targetMs` (the first is
 * always taken, so a long spec goes alone), at most `maxSpecs`. An entry with no estimate counts as `unknownMs`, by default the whole
 * target (a run with nothing measured pulls one spec at a time); a recipe that names `suite.batch.specs` counts it as 0, so its count
 * holds from the first run. The store applies the same rule in SQL; this is its reference.
 */
export function batchSize(next: ReadonlyArray<{ estMs?: number }>, o: { targetMs?: number; maxSpecs?: number; unknownMs?: number } = {}): number {
    const target = o.targetMs ?? QUEUE_BATCH_TARGET_MS;
    const max = o.maxSpecs ?? QUEUE_BATCH_MAX_SPECS;
    const unknown = o.unknownMs ?? target;
    let before = 0;
    let n = 0;
    for (const e of next) {
        if (n >= max || (n > 0 && before >= target)) break;
        before += e.estMs ?? unknown;
        n++;
    }
    return n;
}

/** The least estimated work one pull takes when a shard splits its share: below it the runner's start outweighs the balance. */
export const QUEUE_MIN_PULL_MS = 60_000;

/**
 * How much a shard's pull takes in a run of `shards` shards: its share of the estimated work (`totalMs / shards`) and of the specs,
 * in two pulls when a later pull's start is cheap. The first pull's start holds the app's boot (the suite command waits for it), a
 * later one only the runner's: Cypress under runc started in about 10 s once the app was up (dev 2026-12-11), where a shard's start
 * was 140 s. One pull per shard handed every shard its whole share at once, so a shard on a slow host ran its specs at twice their
 * estimate while its siblings sat idle for minutes (dev 2026-12-11, suite d1dbe86a: 372 s of specs against 191 s planned). Split
 * in two, a sibling that ends early takes what the slow one has not started. The runner's start in a later pull is measured
 * (`PULL_START_KEY`): a pull whose start costs more than a quarter of its share is not worth splitting (Cypress under gVisor once took
 * 1 to 3 minutes, dev 2026-12-09), nor a share already under twice `QUEUE_MIN_PULL_MS`. Never less than the defaults with one pull.
 */
export function pullSize(i: { totalMs: number | undefined; shards: number; specCount: number; pullStartMs?: number }): { targetMs: number; maxSpecs: number } {
    const n = Math.max(1, Math.floor(i.shards));
    if (i.totalMs === undefined) return { targetMs: QUEUE_BATCH_TARGET_MS, maxSpecs: Math.max(QUEUE_BATCH_MAX_SPECS, Math.ceil(i.specCount / n)) };
    const share = Math.ceil(i.totalMs / n);
    const split = share >= 2 * QUEUE_MIN_PULL_MS && (i.pullStartMs === undefined || i.pullStartMs * 4 <= share);
    if (!split) return { targetMs: Math.max(QUEUE_BATCH_TARGET_MS, share), maxSpecs: Math.max(QUEUE_BATCH_MAX_SPECS, Math.ceil(i.specCount / n)) };
    return { targetMs: Math.max(QUEUE_MIN_PULL_MS, Math.ceil(share / 2)), maxSpecs: Math.max(QUEUE_BATCH_MAX_SPECS, Math.ceil(i.specCount / (2 * n))) };
}

/** The least estimated work a pull takes at the end of the queue, about what a runner's start costs: below it the starts outweigh the balance. */
export const QUEUE_TAIL_PULL_MS = 15_000;

/**
 * The work a pull may take when `restMs` of it is still queued for `shards` shards: at most its fair part of what is left, so the last
 * specs are shared instead of handed to whichever shard asks first. With a fixed 60 s, one shard took the last six specs of a run and
 * ran 85 s after its siblings had found the queue empty (dev 2026-12-22). The store applies the same rule in SQL; this is its reference.
 */
export function tailTargetMs(targetMs: number, restMs: number, shards: number): number {
    return Math.min(targetMs, Math.max(QUEUE_TAIL_PULL_MS, Math.ceil(restMs / Math.max(1, shards))));
}

/** How many hosts that ran out of specs stay to run the last pulls a second time, the one kept for lost work included. */
export const QUEUE_TAIL_HELPERS = 3;

/**
 * How long a pull may run before an idle shard runs it too: the runner's start (`startMs`, measured: `SHARD_START_KEY` for a
 * shard's first pull, `PULL_START_KEY` for a later one; `QUEUE_TAIL_PULL_MS` when it never was) and half its specs' stored times. Undefined with a spec nothing is stored for.
 * Half, because each spec takes the first result: a second run costs only the idle host's minutes, while one starved host holds the whole
 * run. At twice the times plus 90 s, the help came after the damage, and 15 of 109 runs ended 45 to 280 s after their other hosts (dev 2026-12-23).
 */
export function pullDueMs(estimates: ReadonlyArray<number | undefined>, startMs: number = QUEUE_TAIL_PULL_MS): number | undefined {
    let sum = 0;
    for (const ms of estimates) {
        if (ms === undefined) return undefined;
        sum += ms;
    }
    return startMs + Math.ceil(sum / 2);
}

/** What a claim that was not finished becomes: back in the queue while it has attempts left, else abandoned (the engine reports it `infra`). */
export function afterLostClaim(attempts: number, maxAttempts: number = QUEUE_MAX_ATTEMPTS): 'queued' | 'abandoned' {
    return attempts < maxAttempts ? 'queued' : 'abandoned';
}

/** Whether a claim's lease has run out at `now` (epoch ms). */
export const leaseExpired = (leaseExpiresAt: number, now: number): boolean => leaseExpiresAt <= now;

/**
 * The most a pull may run when the recipe caps a spec (`timeout.spec`): that cap for each spec of the batch. Undefined without a
 * cap, and the pull then runs until the shard's own cap or the suite's deadline, as before.
 */
export function batchCapMs(specCount: number, specTimeoutMs: number | undefined): number | undefined {
    return specTimeoutMs === undefined || specTimeoutMs <= 0 ? undefined : Math.max(1, specCount) * specTimeoutMs;
}

/**
 * A batch that ran out of its cap: the runner takes its specs in order, so the first one it never reported is the one that
 * held the shard (`stuck`, recorded `not_run`), and the specs after it never started (`giveBack`, returned to the queue for the
 * other shards). A runner that does not take them in order (`ordered: false`) names no culprit: every unreported spec goes back
 * and none is stuck; each spec spends its attempt (`release`), so one that hangs again ends at `QUEUE_MAX_ATTEMPTS`.
 */
export function splitAtCap(batchInOrder: readonly string[], reported: ReadonlySet<string>, o: { ordered: boolean }): { stuck: string[]; giveBack: string[] } {
    const left = batchInOrder.filter((s) => !reported.has(s));
    if (!o.ordered) return { stuck: [], giveBack: left };
    return left.length === 0 ? { stuck: [], giveBack: [] } : { stuck: [left[0]], giveBack: left.slice(1) };
}

// A smaller plan can change whether a share splits. Try the largest plan first,
// counting the same ordered batches the store would hand to its first hosts.
// The recipe's `suite.batch` (`batch`) replaces the sizes it names in every plan tried, so the
// shard count is the one its batches can feed.
export function queuePlan(entries: readonly Pick<QueueEntry, 'estMs'>[], wanted: number, totalMs: number | undefined, pullStartMs?: number, batch?: SuiteBatchOverride) {
    const limit = Number.isFinite(wanted) ? Math.min(entries.length, Math.floor(wanted)) : 1;
    for (let shards = Math.max(1, limit); ; shards--) {
        const pull = withBatchOverride(pullSize({ totalMs, shards, specCount: entries.length, ...(pullStartMs !== undefined ? { pullStartMs } : {}) }), batch);
        let offset = 0;
        let batches = 0;
        while (offset < entries.length && batches < shards) {
            offset += batchSize(entries.slice(offset, offset + pull.maxSpecs), pull);
            batches++;
        }
        if (batches === shards || shards === 1) return { shards, pull };
    }
}
