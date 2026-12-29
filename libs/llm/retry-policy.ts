/**
 * App-level retry policy for ONE-SHOT LLM calls (the structured-review path) —
 * the single source of truth for "which failures are worth one more try, and how
 * long to wait first".
 *
 * Scope boundary: there are two retry layers, not one drifting concern —
 *   - the agentic loop retries a STEP (agent-loop-call: the AI SDK's 2/4/8 s
 *     backoff on retryable errors);
 *   - a one-shot call owns a SINGLE app-level re-issue here, because it needs the
 *     `LlmErrorCategory` taxonomy + the BYOK limiter's cooldown awareness (D-00c).
 * Both wait the window a per-minute 429 names the same way
 * (rate-limit-window.ts), with the budget defined below. Keeping the
 * classification + the backoff curve here means a new caller inherits the same
 * policy for free.
 *
 * Backoff adds JITTER (the opencode lesson): the old re-issue fired IMMEDIATELY,
 * so N parallel review shards hitting the same transient-failing provider all
 * re-fired in lockstep — a thundering herd. Full-jitter backoff spreads them.
 */
import { classifyLLMError, LlmErrorCategory } from './error-classifier';

/**
 * The ONE category an app-level re-issue fires on. A RATE_LIMIT (429) is
 * DELIBERATELY excluded — it backs off through the slot's limiter cooldown
 * instead of an instant same-model re-fire; AUTH/QUOTA/CONTEXT_OVERFLOW are
 * terminal (no re-issue helps).
 */
export const RETRYABLE_CATEGORY = LlmErrorCategory.TRANSIENT;

/** True when a one-shot call should re-issue once for this error. */
export function isRetryableForReissue(
    err: unknown,
    provider?: string,
): boolean {
    return classifyLLMError(err, provider).category === RETRYABLE_CATEGORY;
}

export const RETRY_BASE_DELAY_MS = 500;
export const RETRY_MAX_DELAY_MS = 10_000;

/** Wait before the one same-model re-issue of a 429: long enough for a
 *  per-minute window to move, short enough not to stall the review. */
export const RATE_LIMIT_RETRY_DELAY_MS = 4_000;

/** How long a call keeps re-issuing while each 429 names a per-minute
 *  window and the limit answers no one, in named windows (#2130 QA of
 *  #2792): a limit that never frees reaches the fallback in about three
 *  minutes. While the limit answers other requests the call waits its turn,
 *  up to RATE_LIMIT_WINDOW_TOTAL_MS. */
export const RATE_LIMIT_WINDOW_BUDGET_MS = 180_000;

/** The most re-issues in a row in which the limit answers no one, for short
 *  windows ("retry in 0.00s" over and over). */
export const RATE_LIMIT_WINDOW_MAX_REISSUES = 8;

/** The most named windows one call waits in all, however busy the queue. */
export const RATE_LIMIT_WINDOW_TOTAL_MS = 15 * 60 * 1000;

/** Added at random to a named window, so the calls one limit held back do not
 *  all re-send in the same millisecond. */
export const RATE_LIMIT_WINDOW_SPREAD_MS = 1_000;

/**
 * Exponential backoff with FULL jitter, capped. `attempt` is 1-based. The delay
 * is a uniform random in `[0.5, 1] × min(cap, base·2^(attempt-1))` — enough
 * spread to break lockstep re-fires without adding meaningful latency to a single
 * call. `Math.random` is fine here (app code, not a workflow script).
 */
export function jitteredBackoffMs(
    attempt: number,
    base: number = RETRY_BASE_DELAY_MS,
    cap: number = RETRY_MAX_DELAY_MS,
): number {
    const exp = Math.min(cap, base * 2 ** Math.max(0, attempt - 1));
    return Math.round(exp * (0.5 + Math.random() * 0.5));
}

/** Waits `ms`. With a signal, an abort rejects at once with the same error
 *  the AI SDK's own retry delay throws, so it reads as an abort downstream. */
export const sleep = (ms: number, signal?: AbortSignal): Promise<void> => {
    if (!signal) return new Promise((resolve) => setTimeout(resolve, ms));
    const aborted = () => new DOMException('Delay was aborted', 'AbortError');
    if (signal.aborted) return Promise.reject(aborted());
    return new Promise((resolve, reject) => {
        const onAbort = () => {
            clearTimeout(timer);
            reject(aborted());
        };
        const timer = setTimeout(() => {
            signal.removeEventListener('abort', onAbort);
            resolve();
        }, ms);
        signal.addEventListener('abort', onAbort, { once: true });
    });
};
