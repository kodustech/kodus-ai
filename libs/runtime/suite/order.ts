import type { BalancedPlan } from './balance';
import type { SpecResult } from './types';

// Risk-first order and fail fast (docs/runtime/e2e-suites.md section 6.1). The
// balance decides which shard a spec goes to; this only orders inside a shard,
// so the specs most likely to be red run first, and stops the first pass early
// when the first batch says the build or environment is broken.

export interface OrderContext {
    /** Specs red on the previous push (after classification, minus pre_existing). */
    failedBefore: readonly string[];
    /** Per spec, how many changed files it covers (`Selection.diffCoverage`). */
    diffCoverage: Readonly<Record<string, number>>;
    /** Estimated milliseconds per spec; a spec with none sorts as the shortest. */
    durations: Readonly<Record<string, number>>;
}

/**
 * failedBefore first, then the specs that cover the diff (more changed files
 * first), then the rest by duration, longest first. Within a group: coverage,
 * then duration, then path. Returns exactly the specs it was given.
 */
export function orderBin(specs: readonly string[], ctx: OrderContext): string[] {
    const failed = new Set(ctx.failedBefore);
    const cover = (s: string) => ctx.diffCoverage[s] ?? 0;
    const dur = (s: string) => ctx.durations[s] ?? 0;
    const group = (s: string) => (failed.has(s) ? 0 : cover(s) > 0 ? 1 : 2);
    return [...specs].sort((a, b) => group(a) - group(b) || (group(a) < 2 ? cover(b) - cover(a) : 0) || dur(b) - dur(a) || (a < b ? -1 : a > b ? 1 : 0));
}

/** The bins of a balanced plan, each ordered; which spec is in which bin is not touched. */
export function orderBins(plan: BalancedPlan, ctx: OrderContext): string[][] {
    return plan.bins.map((b) => orderBin(b.specs, ctx));
}

/** The first batch of a run: at least 5 specs, 10% of the suite, never more than the suite. */
export const FAIL_FAST_MIN_BATCH = 5;
export const FAIL_FAST_BATCH_SHARE = 0.1;
export const FAIL_FAST_RATIO = 0.25;

export interface FailFastInput {
    allSpecs: readonly string[];
    /** Finished specs in the order they finished, across shards. */
    /**
     * The ratio stop reads evidence against the PR only: present when a main baseline was found (and the recipe leaves fail fast on), with
     * the specs that failed on main, which are not counted. Absent: the ratio stop does not fire (the environment stop still does).
     */
    ratio?: { failingOnMain: ReadonlySet<string> };
    finished: ReadonlyArray<{ spec: string; failed: boolean; /** Not judged: an environment failure. It is neither a failure nor a pass for the batch. */ ignored?: boolean; /** The spec failed only because a local service did not answer. Always ignored by the batch; counted by the environment stop. */ environment?: boolean }>;
}

const LOOPBACK_FAILED_REQUEST = /failed trying to load:\s*https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\]|::1)(?::\d+)?/;
/** Cypress's other spelling of a request to a service that does not answer: it waited and got nothing (`cy.request()` timed out waiting ... URL: http://127.0.0.1:...). */
const LOOPBACK_TIMED_OUT = /`cy\.request\(\)` timed out waiting[\s\S]*?URL:\s*https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\]|::1)(?::\d+)?/;
const NO_ANSWER = /\b(?:ECONNRESET|ECONNREFUSED|ETIMEDOUT|socket hang up)\b|without a response/;

/**
 * A spec red only because a request to a service on this host (127.0.0.1) got no answer: reset, refused, timed out
 * (`cy.request()` waited and got nothing) or "failed without a response". That is a service still cold or gone, not the build: fail fast does not count it
 * (the incident of Run 107549ae, where two such specs and one real failure cut a 74-spec suite after 8).
 */
export function isEnvironmentFailure(r: SpecResult): boolean {
    const failed = r.tests.filter((t) => t.status === 'failed');
    if (r.status !== 'failed' || failed.length === 0) return false;
    return failed.every((t) => {
        const error = [...t.attempts].reverse().find((a) => a.status === 'failed')?.error ?? '';
        return (LOOPBACK_FAILED_REQUEST.test(error) && NO_ANSWER.test(error)) || LOOPBACK_TIMED_OUT.test(error);
    });
}

export interface FailFastDecision {
    stop: boolean;
    /** The specs that never ran when the first pass stopped; empty when it goes on. */
    notRun: string[];
    /** Why it stopped when the cause is the environment, not the tests. */
    cause?: 'environment_down';
}

/** The environment stop looks at no fewer than this many finished specs, and at more than this share of them. */
export const ENV_DOWN_MIN_FINISHED = 10;
export const ENV_DOWN_RATIO = 0.5;

/**
 * When more than 25% of the first batch failed, stop the first pass and mark
 * the remaining specs `not_run`: the classifier then sees a mass failure
 * (`planReruns` with `specsRun` = the finished count) instead of paying the
 * full wall time. Decided as soon as the failures already exceed the share of
 * the whole batch, since later results cannot lower it. A finished spec marked
 * `ignored`, or one that already failed on main, is neither a failure nor a pass for the batch, but it did run, so it
 * is not `not_run`.
 */
export function failFast(i: FailFastInput): FailFastDecision {
    const total = i.allSpecs.length;
    const batch = Math.min(total, Math.max(FAIL_FAST_MIN_BATCH, Math.ceil(total * FAIL_FAST_BATCH_SHARE)));
    if (batch === 0) return { stop: false, notRun: [] };
    const done = new Set(i.finished.map((r) => r.spec));
    // A PR that really breaks the app fails every spec on a dead local service: nothing is judged, so this second stop ends the pass.
    if (i.finished.length >= ENV_DOWN_MIN_FINISHED && i.finished.filter((r) => r.environment).length / i.finished.length > ENV_DOWN_RATIO) {
        return { stop: true, notRun: i.allSpecs.filter((s) => !done.has(s)), cause: 'environment_down' };
    }
    // The batch is the first specs judged, in finish order: the ignored ones (environment noise, warm-up) are not in it.
    if (!i.ratio) return { stop: false, notRun: [] };
    const failingOnMain = i.ratio.failingOnMain;
    const failed = i.finished.filter((r) => !r.ignored && !failingOnMain.has(r.spec)).slice(0, batch).filter((r) => r.failed).length;
    if (failed / batch <= FAIL_FAST_RATIO) return { stop: false, notRun: [] };
    return { stop: true, notRun: i.allSpecs.filter((s) => !done.has(s)) };
}
