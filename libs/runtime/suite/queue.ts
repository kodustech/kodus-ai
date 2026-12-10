import { estimateDurations, type SpecStats, type SuiteSpecFile } from './balance';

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
 * always taken, so a long spec goes alone), at most `maxSpecs`. An entry with no estimate counts as the whole target. The store
 * applies the same rule in SQL; this is its reference.
 */
export function batchSize(next: ReadonlyArray<{ estMs?: number }>, o: { targetMs?: number; maxSpecs?: number } = {}): number {
    const target = o.targetMs ?? QUEUE_BATCH_TARGET_MS;
    const max = o.maxSpecs ?? QUEUE_BATCH_MAX_SPECS;
    let before = 0;
    let n = 0;
    for (const e of next) {
        if (n >= max || (n > 0 && before >= target)) break;
        before += e.estMs ?? target;
        n++;
    }
    return n;
}

/**
 * How much a shard's pull takes in a run of `shards` shards: its share of the estimated work (`totalMs / shards`) and of the specs,
 * never less than the defaults. Every pull starts the runner again, and that start costs as much as minutes of specs (Cypress
 * under gVisor, 1 to 3 minutes, dev 2026-12-09): pulls of a fixed 3 minutes made a shard pay it two or three times and ran
 * the first pass at twice its plan. A shard takes its share in one pull; what a late or slow sibling leaves is taken in later pulls.
 */
export function pullSize(i: { totalMs: number | undefined; shards: number; specCount: number }): { targetMs: number; maxSpecs: number } {
    const n = Math.max(1, Math.floor(i.shards));
    return {
        targetMs: i.totalMs === undefined ? QUEUE_BATCH_TARGET_MS : Math.max(QUEUE_BATCH_TARGET_MS, Math.ceil(i.totalMs / n)),
        maxSpecs: Math.max(QUEUE_BATCH_MAX_SPECS, Math.ceil(i.specCount / n)),
    };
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
