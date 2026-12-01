// A model provider that has run out of quota, told apart from a rate limit that passes in seconds. The planner and the
// other routes that call the organization's model read the provider's failure through this and answer a quota with its own
// non-retryable 429, so a Run does not wait minutes for a limit that resets in days.

/** A reset further away than this is a quota to answer, not a limit to wait out; the worker's retry window is 5 minutes. */
export const PROVIDER_QUOTA_MIN_RESET_MS = 10 * 60_000;

/** The `error.type` / `error.code` values a provider uses for a spent plan or balance. */
const QUOTA_CODES: ReadonlySet<string> = new Set(['usage_limit_reached', 'insufficient_quota', 'quota_exceeded', 'billing_hard_limit_reached']);

/** Last resort when the body is not structured: the provider's own sentence says the limit is reached. */
const QUOTA_SENTENCE = /usage limit (?:has been )?reached|exceeded your current quota|insufficient[_ ]quota/i;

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

const text = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);
const positive = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : undefined);

/** Epoch ms the provider said the quota returns, from `resets_at` (epoch seconds) or `resets_in_seconds`. */
function resetMs(error: Record<string, unknown> | undefined, now: Date): number | undefined {
    const at = positive(error?.resets_at);
    if (at !== undefined) return at > 1e12 ? at : at * 1000;
    const inSeconds = positive(error?.resets_in_seconds);
    return inSeconds !== undefined ? now.getTime() + inSeconds * 1000 : undefined;
}

/**
 * Whether a model failure is the provider's quota being spent, and when it comes back. Read from the structured body first
 * (`error.type` or `error.code`, `resets_at`, `resets_in_seconds`); the provider's sentence only when there is no body to
 * read. A 429 that names no reset, or one within PROVIDER_QUOTA_MIN_RESET_MS, is a transient rate limit: undefined.
 */
export function providerQuotaExhaustion(err: unknown, now: Date = new Date()): ProviderQuotaExhaustion | undefined {
    const { status, body, message } = failureOf(err);
    // Only a rate-limit answer; a 5xx or an auth refusal is another failure.
    if (status !== undefined && status !== 429 && status !== 402) return undefined;
    const doc = parsed(body);
    const error = doc?.error && typeof doc.error === 'object' ? (doc.error as Record<string, unknown>) : doc;
    const named = [text(error?.type), text(error?.code)].some((c) => c !== undefined && QUOTA_CODES.has(c.toLowerCase()));
    const reset = resetMs(error, now);
    const far = reset !== undefined && reset - now.getTime() > PROVIDER_QUOTA_MIN_RESET_MS;
    const sentence = !doc && QUOTA_SENTENCE.test(`${body ?? ''} ${message ?? ''}`);
    // A quota the provider names, whose reset is not close; or any 429 whose reset is far away.
    if (named && (reset === undefined || far)) return reset !== undefined ? { resetsAt: new Date(reset).toISOString() } : {};
    if (far && status === 429) return { resetsAt: new Date(reset).toISOString() };
    if (sentence && status === 429) return {};
    return undefined;
}
