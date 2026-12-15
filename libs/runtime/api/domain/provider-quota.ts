import { classifyLLMError, LlmErrorCategory } from '@libs/llm/error-classifier';

// A model provider that has run out of quota, told apart from a rate limit that passes in seconds. The planner and the
// other routes that call the organization's model read the provider's failure through this and answer a quota with its own
// non-retryable 429, so a Run does not wait minutes for a limit that resets in days.

/** A reset further away than this is a quota to answer, not a limit to wait out; the worker's retry window is 5 minutes. */
export const PROVIDER_QUOTA_MIN_RESET_MS = 10 * 60_000;

/** The `error.type` / `error.code` values a provider uses for a spent plan or balance (`budget_exceeded` and "Budget has been exceeded" are LiteLLM's key budget, which libs/llm's classifier does not know). */
const QUOTA_CODES: ReadonlySet<string> = new Set(['usage_limit_reached', 'insufficient_quota', 'quota_exceeded', 'billing_hard_limit_reached', 'budget_exceeded']);

/** Last resort when the body is not structured: the provider's own sentence says the limit is reached. */
const QUOTA_SENTENCE = /usage limit (?:has been )?reached|insufficient[_ ]quota|budget has been exceeded/i;

/** A reset further out than this is not a time a provider means; it is read as no reset. */
export const PROVIDER_QUOTA_MAX_RESET_MS = 400 * 24 * 60 * 60_000;

/**
 * Google words a per-minute limit and a spent quota alike ("You exceeded your current quota"): the quota id, or the
 * period in the text, tells them apart. A per-minute window clears by itself. Mirrors looksLikePerMinuteLimit in
 * libs/llm/error-classifier.ts (not exported; the retry-in-seconds rule lives there and is reached through classifyLLMError).
 */
const PER_DAY = /per[\s_-]?day/i;
const PER_MINUTE = /per[\s_-]?minute/i;
const namesPerMinuteWindow = (text: string): boolean => PER_MINUTE.test(text) && !PER_DAY.test(text);

/**
 * What says the quota is spent, not merely passed: a period (daily, monthly), a balance, a credit, a cap. The bare word
 * "quota" is not enough, and neither is Google's boilerplate "check your plan and billing details", which its
 * per-minute 429 carries too.
 */
const SPENT_SIGNAL = /per[\s_-]?day|daily|monthly|per[\s_-]?month|credit|balance|recharge|spending (?:limit|cap)|usage limits?|budget|insufficient|billing_hard_limit/i;
const spentSignal = (text: string): boolean => SPENT_SIGNAL.test(text.replace(/please check your plan and billing details/gi, ' '));

export interface ProviderQuotaExhaustion {
    /** ISO time the quota comes back, when the provider said. */
    resetsAt?: string;
}

interface ProviderFailure {
    status?: number;
    body?: string;
    message?: string;
}

const MAX_DEPTH = 5;

/** The HTTP status, response body and message of a failure: an error, its cause and last attempt, or a runner's trace detail. */
function failureOf(err: unknown, depth = 0, found: ProviderFailure = {}): ProviderFailure {
    if (!err || typeof err !== 'object' || depth > MAX_DEPTH) return found;
    const e = err as Record<string, unknown>;
    const status = typeof e.statusCode === 'number' ? e.statusCode : typeof e.status === 'number' ? e.status : undefined;
    if (found.status === undefined && status !== undefined) found.status = status;
    if (found.body === undefined && typeof e.responseBody === 'string') found.body = e.responseBody;
    if (found.message === undefined && typeof e.message === 'string') found.message = e.message;
    failureOf(e.lastError, depth + 1, found);
    failureOf(e.cause, depth + 1, found);
    return found;
}

const parsed = (body: string | undefined): Record<string, unknown> | undefined => {
    let doc: unknown;
    if (body) {
        try {
            doc = JSON.parse(body);
        } catch {
            // Not JSON: the provider's sentence is read instead (QUOTA_SENTENCE).
            doc = undefined;
        }
    }
    return doc && typeof doc === 'object' ? (doc as Record<string, unknown>) : undefined;
};

const text_ = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);
const positive = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : undefined);

/** Epoch ms the provider said the quota returns, from `resets_at` (epoch seconds) or `resets_in_seconds`; none when it is not a usable time. */
function resetMs(error: Record<string, unknown> | undefined, now: Date): number | undefined {
    const at = positive(error?.resets_at);
    const inSeconds = positive(error?.resets_in_seconds);
    const ms = at !== undefined ? (at > 1e12 ? at : at * 1000) : inSeconds !== undefined ? now.getTime() + inSeconds * 1000 : undefined;
    // A huge finite number is an invalid Date (toISOString throws): a reset past any sane horizon is no reset.
    return ms !== undefined && Number.isFinite(new Date(ms).getTime()) && ms - now.getTime() <= PROVIDER_QUOTA_MAX_RESET_MS ? ms : undefined;
}

/**
 * Whether a model failure is the provider's quota being spent, and when it comes back. Read from the structured body first
 * (`error.type` or `error.code`, `resets_at`, `resets_in_seconds`); then the provider's wording, through the LLM layer's
 * classifier (Anthropic usage cap, Gemini daily quota, a credit balance answered as 400 or 402), which needs a spent-balance
 * or period signal. A 429 that names no reset, or one within PROVIDER_QUOTA_MIN_RESET_MS, is a transient rate limit: undefined.
 */
export function providerQuotaExhaustion(err: unknown, now: Date = new Date()): ProviderQuotaExhaustion | undefined {
    const { status, body, message } = failureOf(err);
    // Only a rate-limit or payment answer; a 5xx or an auth refusal is another failure.
    if (status !== undefined && status !== 429 && status !== 402 && status !== 400) return undefined;
    const doc = parsed(body);
    const error = doc?.error && typeof doc.error === 'object' ? (doc.error as Record<string, unknown>) : doc;
    const text = `${body ?? ''} ${message ?? ''}`;
    const perMinute = namesPerMinuteWindow(text);
    const named = [text_(error?.type), text_(error?.code)].some((c) => c !== undefined && QUOTA_CODES.has(c.toLowerCase())) && !perMinute;
    const reset = resetMs(error, now);
    const far = reset !== undefined && reset - now.getTime() > PROVIDER_QUOTA_MIN_RESET_MS;
    const sentence = !doc && QUOTA_SENTENCE.test(text) && !perMinute;
    const worded = !perMinute && spentSignal(text) && classifyLLMError(err).category === LlmErrorCategory.QUOTA_EXCEEDED;
    const at = (): ProviderQuotaExhaustion => (reset !== undefined ? { resetsAt: new Date(reset).toISOString() } : {});
    // A quota the provider names or words, whose reset is not close; or any 429 whose reset is far away.
    if ((named || sentence || worded) && (reset === undefined || far)) return at();
    if (far && status === 429) return at();
    return undefined;
}
