/**
 * Waiting out the window a per-minute 429 names, the same way on every call
 * (#2130).
 *
 * A per-minute limit says how long to wait ("Please retry in 17.32s", a
 * RetryInfo, a `retry-after` header). When several calls share one limit,
 * the limit admits some of them after the window and tells the rest when the
 * next slot frees, so a call can meet several 429s in a row and still be
 * admitted later. Three things here keep such a call from giving up early:
 *
 *  - `retryThroughNamedWindows`: re-issues a request after each named window
 *    while the windows add up to at most 180 s (eight re-issues at most). Both
 *    doors use it, the one-shot call around each request it sends and the
 *    agent loop around each step's request.
 *  - `RateLimitPausedClock`: a caller's own time budget (the Kody Rule
 *    evidence check gives each candidate 90 s) does not run while a call it
 *    made waits a window the provider named, so the wait is not cut short.
 *  - `reportRateLimitOnlyIfFinal`: a 429 the call recovered from does not
 *    count toward the org's "your model returned N errors" notification; the
 *    last one counts when the call gives up on it.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

import {
    classifyLLMError,
    markRetriesExhausted,
    providerRetryDelayMs,
} from './error-classifier';
import {
    RATE_LIMIT_WINDOW_BUDGET_MS,
    RATE_LIMIT_WINDOW_MAX_REISSUES,
    RATE_LIMIT_WINDOW_SPREAD_MS,
    RATE_LIMIT_WINDOW_TOTAL_MS,
    sleep,
} from './retry-policy';

// ── Clocks that stop while a call waits a named window ──────────────────

interface WindowWaitObserver {
    waitStarted(): void;
    waitEnded(): void;
}

const observers = new AsyncLocalStorage<readonly WindowWaitObserver[]>();

/** Waits a rate-limit window. Every `RateLimitPausedClock` the calling code
 *  runs under stops for the length of the wait. */
export async function waitRateLimitWindow(
    ms: number,
    signal?: AbortSignal,
    /** The 429 being waited out. An abort during the wait carries it as its
     *  cause: the call ends on that 429, so its held report is filed. */
    after?: unknown,
): Promise<void> {
    const watching = observers.getStore() ?? [];
    for (const clock of watching) clock.waitStarted();
    try {
        await sleep(ms, signal);
    } catch (aborted) {
        if (
            after !== undefined &&
            aborted &&
            typeof aborted === 'object' &&
            (aborted as { cause?: unknown }).cause === undefined
        ) {
            Object.defineProperty(aborted, 'cause', {
                value: after,
                configurable: true,
            });
        }
        throw aborted;
    } finally {
        for (const clock of watching) clock.waitEnded();
    }
}

/**
 * Time that does not run while a call made under it waits a rate-limit
 * window. A budget measured on it bounds the work, not the provider's
 * queue: "90 s per candidate" stays 90 s of asking and reading, however long
 * a shared per-minute limit holds the requests back (#2130 QA of #2803:
 * "Delay was aborted" on the Kody Rule evidence check).
 *
 * Overlapping waits stop it once; it runs again when the last one ends.
 */
export class RateLimitPausedClock implements WindowWaitObserver {
    private waits = 0;
    private pausedTotal = 0;
    private pausedAt: number | undefined;

    /** Milliseconds on this clock: wall time minus the time spent waiting. */
    now(): number {
        const wall = Date.now();
        const pausing = this.pausedAt === undefined ? 0 : wall - this.pausedAt;
        return wall - this.pausedTotal - pausing;
    }

    /** Runs `fn` so the rate-limit waits inside it stop this clock. */
    run<T>(fn: () => T): T {
        return observers.run([...(observers.getStore() ?? []), this], fn);
    }

    /** An AbortSignal that aborts, as `AbortSignal.timeout` does, once `ms`
     *  have passed on this clock. Each wake-up re-reads the clock, so one
     *  that lands during a wait (or right after it) arms again for the time
     *  still left: it never fires early, and never later than due. */
    timeoutSignal(ms: number): AbortSignal {
        const controller = new AbortController();
        const dueAt = this.now() + Math.max(0, ms);
        const arm = () => {
            const left = dueAt - this.now();
            if (left <= 0) {
                controller.abort(
                    new DOMException(
                        'The operation was aborted due to timeout',
                        'TimeoutError',
                    ),
                );
                return;
            }
            // Only a guard: it must not keep a worker (or Jest) alive alone.
            setTimeout(arm, left).unref?.();
        };
        arm();
        return controller.signal;
    }

    waitStarted(): void {
        if (this.waits++ === 0) this.pausedAt = Date.now();
    }

    waitEnded(): void {
        if (--this.waits > 0) return;
        this.pausedTotal += Date.now() - (this.pausedAt ?? Date.now());
        this.pausedAt = undefined;
    }
}

// ── Reports held until the call is over ─────────────────────────────────

interface HeldReport {
    err: unknown;
    report: () => void;
}

const heldReports = new AsyncLocalStorage<{ last?: HeldReport }>();

/**
 * Holds the report of a rate-limit error until the call that met it is
 * over. False when no call is holding reports (the error is reported at
 * once, as before).
 */
export function holdRateLimitReport(err: unknown, report: () => void): boolean {
    return rateLimitReportHolder()(err, report);
}

/**
 * `holdRateLimitReport` for the call running now, read before its request
 * waits in a queue. The BYOK limiter starts a queued request from whichever
 * call frees the slot, so a scope read there is that other call's: the
 * report went to it, and the call that gave up on the 429 filed nothing.
 */
export function rateLimitReportHolder(): (
    err: unknown,
    report: () => void,
) => boolean {
    const scope = heldReports.getStore();
    return (err, report) => {
        if (!scope) return false;
        scope.last = { err, report };
        return true;
    };
}

/** True when `err` is `target`, or ends with it (a retry's last attempt, a
 *  cause). */
function endsWith(err: unknown, target: unknown, depth = 0): boolean {
    if (err === target) return true;
    if (!err || typeof err !== 'object' || depth > 6) return false;
    const { errors, cause } = err as { errors?: unknown; cause?: unknown };
    if (Array.isArray(errors) && errors.length > 0) {
        if (endsWith(errors[errors.length - 1], target, depth + 1)) return true;
    }
    return cause !== undefined && endsWith(cause, target, depth + 1);
}

/**
 * Runs `fn` holding the rate-limit reports of the requests it makes. If it
 * answers, the 429s it recovered from are dropped. If it fails on a 429, that
 * last one is reported (or handed to the call around this one, which decides
 * the same way).
 */
export async function reportRateLimitOnlyIfFinal<T>(
    fn: () => Promise<T>,
    // Only the outer model cascade knows whether the fallback queue expired
    // without its own report. A recovered call still drops all held errors.
    unreportedQueueTimeout?: () => boolean,
): Promise<T> {
    const scope: { last?: HeldReport } = {};
    try {
        return await heldReports.run(scope, fn);
    } catch (err) {
        const held = scope.last;
        if (held) {
            const matches = endsWith(err, held.err);
            if (!matches && !unreportedQueueTimeout?.()) throw err;
            // Carry the terminal failure through any enclosing retry scope.
            if (!holdRateLimitReport(matches ? held.err : err, held.report)) {
                try {
                    held.report();
                } catch {
                    // A reporter failure never masks the call's own error.
                }
            }
        }
        throw err;
    }
}

// ── The re-issue loop ───────────────────────────────────────────────────

export interface NamedWindowOptions {
    /** Aborts a wait (the agent loop's signal). */
    signal?: AbortSignal;
    /** Provider hint for the classifier. */
    provider?: string;
    /** Asked before each wait; false hands the 429 on now, marked exhausted
     *  (a one-shot call in a slot's cooldown, when a fallback can serve). */
    mayWait?: () => boolean;
    /** Shared by every request of one call, so its windows add up to the
     *  budget together, whichever request met them. */
    budget?: WindowBudget;
}

// ── Whether the limit is admitting anyone ───────────────────────────────

/** When a request on each limit (org, provider, endpoint, model) was last
 *  answered, in this process. */
const lastAnsweredAt = new Map<string, number>();
const ANSWERED_KEEP_MS = 30 * 60 * 1000;

/** The limit a slot's requests share: the org's key for one provider,
 *  endpoint and model (Google counts tokens per model per project). Undefined
 *  without a slot (the managed model). No key material. */
export function rateLimitKey(
    slot:
        | {
              provider?: string;
              baseURL?: string;
              model?: string;
              credentialId?: string;
          }
        | undefined,
    organizationId: string | undefined,
): string | undefined {
    if (!slot?.provider) return undefined;
    return [
        organizationId ?? '',
        slot.provider,
        slot.baseURL ?? '',
        slot.model ?? '',
        // Two keys are two limits: a primary and a fallback on the same
        // provider, endpoint and model must not read as one queue.
        ...(slot.credentialId ? [slot.credentialId] : []),
    ].join('|');
}

/** Notes that the limit answered a request (the BYOK wrapper, on success). */
export function noteAnswered(key: string | undefined): void {
    if (!key) return;
    const now = Date.now();
    lastAnsweredAt.set(key, now);
    if (lastAnsweredAt.size > 1_000) {
        for (const [k, at] of lastAnsweredAt) {
            if (now - at > ANSWERED_KEEP_MS) lastAnsweredAt.delete(k);
        }
    }
}

const answeredAt = (key: string | undefined): number =>
    (key && lastAnsweredAt.get(key)) || 0;

/** What one call has spent of its window budget. */
export interface WindowBudget {
    /** Re-issues and named windows since the limit last answered anyone. */
    reissues: number;
    waitedMs: number;
    /** Every named window this call waited. */
    totalWaitedMs: number;
    /** The most named windows this call waits in all. */
    totalMs: number;
    /** The limit this call's requests share, when known. */
    key?: string;
    /** The last answer on that limit this call has seen. */
    answeredAt: number;
}

/**
 * A call's window budget. `totalMs` caps the windows it waits in all, however
 * busy the queue: 15 minutes by default. A call that cannot be cancelled, or
 * that has a fallback to move to, passes the 180 s budget instead, so an
 * abandoned review stops re-sending and the failover is not held back.
 */
export const newWindowBudget = (
    key?: string,
    totalMs: number = RATE_LIMIT_WINDOW_TOTAL_MS,
): WindowBudget => ({
    reissues: 0,
    waitedMs: 0,
    totalWaitedMs: 0,
    totalMs,
    key,
    answeredAt: answeredAt(key),
});

/**
 * Runs `attempt`, and runs it again after each 429 that names a window. Calls
 * that one limit held back wait their named windows plus up to a second of
 * random spread, so they do not all re-send in the same millisecond.
 *
 * When it stops: after 180 s of windows or eight re-issues in which the limit
 * answered no request at all (a limit that never frees reaches the fallback in
 * about three minutes), or after 15 minutes of windows in all. While the
 * limit answers other requests, the queue is moving and the call waits its
 * turn: counting this call's own 429s alone, one call of a review sharing a
 * limit of 3 per 20 s met nine in a row while the others were answered, and
 * gave up (#2130).
 *
 * What it throws: any error that is not a 429 at once, unchanged; a 429 that
 * names no window, unchanged (the caller's own policy decides); a 429 whose
 * window budget is spent, or that `mayWait` refused, marked exhausted, so the
 * model failover moves the call to the org's fallback.
 */
export function retryThroughNamedWindows<T>(
    attempt: () => Promise<T>,
    options: NamedWindowOptions = {},
): Promise<T> {
    const budget = options.budget ?? newWindowBudget();
    return reportRateLimitOnlyIfFinal(async () => {
        for (;;) {
            try {
                return await attempt();
            } catch (err) {
                // Undefined for anything but a 429 naming a window.
                const window = providerRetryDelayMs(
                    err,
                    classifyLLMError(err, options.provider).category,
                );
                if (window === undefined) throw err;
                const answered = answeredAt(budget.key);
                if (answered > budget.answeredAt) {
                    // The limit answered someone since: it is a queue.
                    budget.answeredAt = answered;
                    budget.reissues = 0;
                    budget.waitedMs = 0;
                }
                if (
                    budget.reissues >= RATE_LIMIT_WINDOW_MAX_REISSUES ||
                    budget.waitedMs + window > RATE_LIMIT_WINDOW_BUDGET_MS ||
                    budget.totalWaitedMs + window > budget.totalMs ||
                    options.mayWait?.() === false
                ) {
                    throw markRetriesExhausted(err);
                }
                budget.reissues++;
                budget.waitedMs += window;
                budget.totalWaitedMs += window;
                await waitRateLimitWindow(
                    window +
                        Math.round(Math.random() * RATE_LIMIT_WINDOW_SPREAD_MS),
                    options.signal,
                    err,
                );
            }
        }
    });
}
