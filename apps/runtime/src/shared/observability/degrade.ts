import type { DegradeFeature } from '@libs/runtime/contracts/enums';
import { scrubText } from '@libs/runtime/telemetry/telemetry-guard';

import { isCancellation } from '../errors';

// A failure the control plane survives on purpose (best-effort work: a release
// that the reaper redoes, a progress note, a cache lookup) must still be seen.
// degrade() counts it (runtime.degraded{feature}) and logs one line. It changes
// no verdict and no control flow: observability only (docs/runtime/degrade.md).
//
//   degrade(feature, error, scope?)        sync, never throws, returns nothing
//   settled(p, feature, scope?, fallback?)         main-path await: every failure is
//                                                  counted, a cancellation is rethrown
//   settledCleanup(p, feature, scope?, fallback?)  finally/cleanup await: everything is
//                                                  counted and swallowed, cancellation
//                                                  too, so the cleanup that follows runs
//   observed(p)                            a never-rejecting view of a promise whose failure
//                                          another consumer handles (the one allowlisted join)

export interface DegradeLog {
    write(level: 'warn', msg: string, fields?: Record<string, unknown>): void;
}
export interface DegradeMetrics {
    recordDegraded(feature: string): void;
    recordDegradeSinkFailed(): void;
}
export interface DegradeScope {
    runId?: string;
    claimId?: string;
}

let sinks: { log: DegradeLog; metrics: DegradeMetrics } | undefined;

/** Wire the log and the metrics. Called by the worker and the hub at bootstrap; specs inject doubles. */
export function configureDegrade(next: { log: DegradeLog; metrics: DegradeMetrics } | undefined): void {
    sinks = next;
    if (next) replayUnconfigured(next);
    else unconfigured.clear();
}

// Degrades that happened before any sink was wired are tallied per feature (bounded by the
// DegradeFeature enum) and replayed when configureDegrade runs, so none is lost.
const unconfigured = new Map<string, number>();

/** Degrades seen while nothing was configured and not yet replayed. */
export const unconfiguredDegrades = (): number => [...unconfigured.values()].reduce((a, b) => a + b, 0);

function replayUnconfigured(s: { log: DegradeLog; metrics: DegradeMetrics }): void {
    if (!unconfigured.size) return;
    const pending = [...unconfigured];
    unconfigured.clear();
    for (const [feature, count] of pending) {
        try {
            for (let i = 0; i < count; i += 1) s.metrics.recordDegraded(feature);
            s.log.write('warn', 'runtime.degraded.before_configure', { feature, count });
        } catch {
            lostReports += 1;
        }
    }
}

/**
 * Production fails here, at startup, when nothing configured degrade. The
 * unconfigured default is a silent no-op for unit tests only.
 */
export function assertDegradeConfigured(): void {
    if (!sinks) throw new Error(`degrade is not configured: call configureDegrade({ log, metrics }) at bootstrap (${unconfiguredDegrades()} degrades already seen)`);
}

const MAX_REASON = 200;

const errorClass = (error: unknown): string => {
    const name = (error as { name?: unknown } | null)?.name;
    const ctor = (error as { constructor?: { name?: unknown } } | null)?.constructor?.name;
    const label = typeof name === 'string' && name ? name : typeof ctor === 'string' && ctor ? ctor : typeof error;
    return label.slice(0, 64);
};

const messageOf = (error: unknown): string => {
    try {
        return scrubText(error instanceof Error ? error.message : typeof error === 'string' ? error : '').text;
    } catch {
        return '';
    }
};

/** `ErrorClass: scrubbed message`, at most 200 characters. */
export function degradeReason(error: unknown): string {
    const message = messageOf(error);
    const head = errorClass(error);
    return (message ? `${head}: ${message}` : head).slice(0, MAX_REASON);
}

export function degrade(feature: DegradeFeature, error: unknown, scope?: DegradeScope): void {
    let sinkFailed = false;
    const s = sinks;
    if (!s) {
        unconfigured.set(feature, (unconfigured.get(feature) ?? 0) + 1);
        return;
    }
    try {
        s.metrics.recordDegraded(feature);
    } catch {
        sinkFailed = true;
    }
    try {
        s.log.write('warn', 'runtime.degraded', {
            feature,
            reason: degradeReason(error),
            ...(scope?.runId ? { runId: scope.runId } : {}),
            ...(scope?.claimId ? { claimId: scope.claimId } : {}),
        });
    } catch {
        sinkFailed = true;
    }
    if (!sinkFailed) return;
    // The reporter itself failed: counted once on its own counter, never recursing into degrade.
    try {
        s.metrics.recordDegradeSinkFailed();
    } catch {
        // Nothing is left to report to: the process must not fail for a diagnostic.
        lostReports += 1;
    }
}

let lostReports = 0;
/** Reports lost because even the fallback counter threw (a test and a debugger read this; production never fails on it). */
export const lostDegradeReports = (): number => lostReports;

export function settled<T>(p: PromiseLike<T>, feature: DegradeFeature, scope: DegradeScope | undefined, fallback: T): Promise<T>;
export function settled<T>(p: PromiseLike<T>, feature: DegradeFeature, scope?: DegradeScope): Promise<T | undefined>;
export async function settled<T>(p: PromiseLike<T>, feature: DegradeFeature, scope?: DegradeScope, fallback?: T): Promise<T | undefined> {
    try {
        return await p;
    } catch (error) {
        if (isCancellation(error)) throw error;
        degrade(feature, error, scope);
        return fallback;
    }
}

export function settledCleanup<T>(p: PromiseLike<T>, feature: DegradeFeature, scope: DegradeScope | undefined, fallback: T): Promise<T>;
export function settledCleanup<T>(p: PromiseLike<T>, feature: DegradeFeature, scope?: DegradeScope): Promise<T | undefined>;
export async function settledCleanup<T>(p: PromiseLike<T>, feature: DegradeFeature, scope?: DegradeScope, fallback?: T): Promise<T | undefined> {
    try {
        return await p;
    } catch (error) {
        degrade(feature, error, scope);
        return fallback;
    }
}

/**
 * A view of a promise whose failure is delivered somewhere else: it never
 * rejects, and it marks `p` handled at once so a rejection is not "unhandled"
 * while the code runs on. For a promise created now and awaited (or taken) by
 * another consumer that handles its failure. Anything whose failure nobody else
 * sees goes through degrade/settled instead. The one allowlisted pattern for
 * that join: observed-sites.spec.ts names every use with its creation site and
 * the consumer that handles the rejection.
 */
export function observed<T>(p: Promise<T>): Promise<T | undefined> {
    return p.then((value): T | undefined => value, deliveredElsewhere);
}

/** The rejection reaches the consumer of `p`; this join only waits for the promise to end. */
function deliveredElsewhere(): undefined {
    return undefined;
}
