import { KodusRouteUnavailable } from './providers/kodus/route-error';
import { extractProviderMessage } from './review-error-diagnostics';
import { AgentContextWindowTooSmallError } from './errors';
import { isRoutingRefusal } from './routing-refusal';
import {
    ALLOWED_PRIVATE_HOSTS_ENV,
    isMetadataAddress,
} from './gateway-address-guard';
import { environment } from '@libs/ee/configs/environment';

/**
 * Canonical categories for LLM/provider errors surfaced when calling a model.
 *
 * Why canonical instead of raw provider errors: callers (pipeline stages,
 * UI dashboards, end-of-run messages) need to react to error meaning, not
 * provider-specific strings. The 4 BYOK provider families return errors in
 * different shapes — this enum is the agnostic contract.
 *
 * Terminal categories (AUTH_INVALID / QUOTA_EXCEEDED / MODEL_NOT_FOUND)
 * mean the review cannot succeed without user action — caller may short-
 * circuit remaining stages. TRANSIENT/RATE_LIMIT means "retry-worthy".
 */
export enum LlmErrorCategory {
    AUTH_INVALID = 'AUTH_INVALID',
    QUOTA_EXCEEDED = 'QUOTA_EXCEEDED',
    RATE_LIMIT = 'RATE_LIMIT',
    MODEL_NOT_FOUND = 'MODEL_NOT_FOUND',
    /**
     * The model exists but the account/project isn't entitled to it — most
     * commonly a Google Vertex Anthropic/Gemini model that hasn't been
     * enabled in the project's Model Garden. Distinct from MODEL_NOT_FOUND
     * because the fix is "enable/grant access", not "fix the model name".
     */
    MODEL_ACCESS_DENIED = 'MODEL_ACCESS_DENIED',
    CONTEXT_OVERFLOW = 'CONTEXT_OVERFLOW',
    TRANSIENT = 'TRANSIENT',
    /**
     * A 400/422 that no other category explains: the provider refused the
     * request as built for this model (a parameter it does not accept on that
     * endpoint, a field it does not know). The cause can be the configuration
     * or the request we built, so its message blames neither and quotes the
     * provider. Like UNKNOWN, it is never cascaded to a fallback model.
     */
    REQUEST_REJECTED = 'REQUEST_REJECTED',
    /**
     * The self-hosted env model cannot be built (`API_LLM_PROVIDER` set but not
     * runnable). Attached at the throw site only, so the reason reaches the PR
     * comment whole instead of being cut like an unclassified message. Never
     * cascaded to a fallback model.
     */
    CONFIG_INVALID = 'CONFIG_INVALID',
    GATEWAY_UNAVAILABLE = 'GATEWAY_UNAVAILABLE',
    UNKNOWN = 'UNKNOWN',
}

export interface ClassifiedErrorInfo {
    category: LlmErrorCategory;
    provider?: string;
    rawMessage: string;
    httpStatus?: number;
    /** Short, human-readable message safe to surface to the end user. */
    friendlyMessage: string;
    /**
     * The provider's OWN sentence, already redacted and capped for a public
     * comment. Carried separately from `friendlyMessage` because the two answer
     * different questions — ours says what to do, theirs says what happened —
     * and dropping theirs is what left a failed review with nothing to act on.
     */
    providerMessage?: string;
    /**
     * Set when a MODEL_NOT_FOUND is a routing refusal: the model exists, but
     * the aggregator's allowed/pinned providers serve no upstream for it.
     * Decided here, on the full error text, so every surface that words the
     * failure (the PR comment, the dashboard banner) agrees.
     */
    routingRefusal?: boolean;
}

const CLASSIFICATION_KEY = Symbol('reviewErrorClassification');

/**
 * Attach classification metadata to an Error so downstream catch blocks
 * (e.g. a pipeline stage iterating `result.failures`) can read it without
 * re-classifying. The property is non-enumerable so it doesn't leak into
 * JSON.stringify or span recordings.
 */
export function attachClassification<T extends object>(
    err: T,
    info: ClassifiedErrorInfo,
): T {
    try {
        Object.defineProperty(err, CLASSIFICATION_KEY, {
            value: info,
            enumerable: false,
            writable: false,
            configurable: true,
        });
    } catch {
        // Frozen errors — silently ignore; getClassification will reclassify if needed.
    }
    return err;
}

export function getClassification(
    err: unknown,
): ClassifiedErrorInfo | undefined {
    if (!err || typeof err !== 'object') return undefined;
    return (err as Record<symbol, ClassifiedErrorInfo | undefined>)[
        CLASSIFICATION_KEY
    ];
}

/**
 * Classify a raw provider error into the canonical category.
 *
 * Order matters: HTTP status code first (most reliable across providers),
 * then known error-code/message substrings as fallback.
 *
 * Pure function — does not mutate the input.
 */
export function classifyLLMError(
    err: unknown,
    provider?: string,
): ClassifiedErrorInfo {
    // Classified where it was thrown (e.g. CONFIG_INVALID): that knows more
    // than any status or wording match below.
    const attached = getClassification(err);
    if (attached) return attached;
    if (
        err instanceof KodusRouteUnavailable ||
        (err instanceof Error && err.name === 'KodusRouteUnavailable')
    ) {
        return {
            provider: 'kodus',
            category: LlmErrorCategory.GATEWAY_UNAVAILABLE,
            rawMessage: err.message,
            friendlyMessage:
                'The selected Kodus route is temporarily unavailable.',
        };
    }
    // `err.message` is typed string but at runtime can be null (malformed
    // Error-like objects) — guard so the `rawMessage.toLowerCase()` fallback
    // never throws "Cannot read properties of null (reading 'toLowerCase')".
    const rawMessage =
        (err instanceof Error ? err.message : String(err ?? 'unknown')) ??
        'unknown';
    // Match against the FULL error text, not just `message`. Vercel AI SDK's
    // APICallError sets `message` to a terse "Not Found" while the actionable
    // detail (e.g. Vertex's "your project does not have access to it") lives
    // in the upstream `responseBody`/`data`. Classifying on `message` alone
    // misses it and mislabels access-denied as a plain model-not-found.
    const lower =
        extractErrorText(err).toLowerCase() || rawMessage.toLowerCase();
    const httpStatus = extractHttpStatus(err);

    // Read from the error's structure, never its text: a validation or parse
    // error carries the model's own output, which can quote "ENOTFOUND".
    const connect =
        httpStatus === undefined ? connectFailureOf(err) : undefined;
    // A configuration the call refused to send (a Bedrock region that is no
    // region name): the org's to fix, said in its own words.
    const configRefusal = byokConfigRefusal(err);
    let category =
        configRefusal || refusedByAddressGuard(err, httpStatus === undefined)
            ? LlmErrorCategory.CONFIG_INVALID
            : matchByHttpStatus(httpStatus, lower);
    if (category === LlmErrorCategory.UNKNOWN) {
        category = matchByMessage(lower, httpStatus, !!connect);
    }
    // Anthropic's monthly spend cap is a 429 `rate_limit_error` with no
    // `retry-after` and `details.error_code: enforced_spend_limit_reached`.
    // A structurally named cap is a spent quota, not a throttle that clears.
    if (providerErrorCodeOf(err) === 'enforced_spend_limit_reached') {
        category = LlmErrorCategory.QUOTA_EXCEEDED;
    }
    // A gateway that refuses to route a valid model (allowed providers, a
    // region pin) answers 400 or 404 as it likes; the body is the same
    // finding either way, and the fix is the routing, not the request.
    if (isRoutingRefusal(lower) && category === LlmErrorCategory.UNKNOWN) {
        category = LlmErrorCategory.MODEL_NOT_FOUND;
    }
    // Last, so a 400 that says "context length", "invalid api key" or "quota"
    // keeps the category its wording names.
    if (
        category === LlmErrorCategory.UNKNOWN &&
        (httpStatus === 400 || httpStatus === 422)
    ) {
        category = LlmErrorCategory.REQUEST_REJECTED;
    }
    const providerMessage = extractProviderMessage(err);

    return {
        category,
        provider,
        rawMessage,
        httpStatus,
        // Context-overflow gets a richer, actionable message when the
        // underlying error is one of our typed adaptive-fit errors —
        // we have the exact numbers (model, window, measured overhead)
        // and can hand the admin concrete next steps. For raw provider
        // 400s without a typed error, the generic fallback applies.
        friendlyMessage:
            category === LlmErrorCategory.CONTEXT_OVERFLOW
                ? buildContextOverflowMessage(err, provider)
                : category === LlmErrorCategory.REQUEST_REJECTED &&
                    providerMessage
                  ? `The provider${provider ? ` (${provider})` : ''} refused the request for this model: ${providerMessage}`
                  : configRefusal
                    ? configRefusal
                    : category === LlmErrorCategory.TRANSIENT && connect
                      ? `Couldn't connect to the provider${provider ? ` (${provider})` : ''}: ${connect}. If it keeps failing, check the base URL.`
                      : buildFriendlyMessage(category, provider, lower) +
                        (category === LlmErrorCategory.CONFIG_INVALID
                            ? selfHostedAllowanceHint(err)
                            : ''),
        providerMessage,
        ...(category === LlmErrorCategory.MODEL_NOT_FOUND &&
        isRoutingRefusal(lower)
            ? { routingRefusal: true }
            : {}),
    };
}

/**
 * True for an aborted / hard-timed-out call. `classifyLLMError` folds AbortError
 * AND `[HARD-TIMEOUT]`/timeout/aborted text into TRANSIENT, but those must NOT be
 * treated as retry-worthy the way a genuine 5xx/network blip is: re-issuing a
 * slow / already-cancelled call just burns the whole timeout budget again (the
 * failure mode is latency, not fidelity). Both the one-shot D-00c re-issue and
 * the runtime model-failover carve these back out of "transient" with this gate.
 * Pure — safe in any catch block.
 */
export function isAbortOrHardTimeout(err: unknown): boolean {
    if (!err) return false;
    const name = (err as { name?: string }).name;
    if (name === 'AbortError' || name === 'TimeoutError') return true;
    const text = err instanceof Error ? err.message : String(err ?? '');
    if (/\[HARD-TIMEOUT\]|aborted|timed?\s*out|timeout/i.test(text)) {
        return true;
    }
    // A connect timeout can carry no word for it: Node's dual-stack connect
    // throws an `AggregateError` with an empty message and code `ETIMEDOUT`,
    // which the AI SDK wraps as "Cannot connect to API: ". Only the final
    // failure counts: a RetryError's earlier attempts are history, and a
    // timeout there must not keep a later 503 from failing over.
    return errorTree(err, 0, [], { attempts: false }).some((e) => {
        const code = String((e as { code?: unknown }).code ?? '');
        return code === 'ETIMEDOUT' || code === 'UND_ERR_CONNECT_TIMEOUT';
    });
}

/** The SDK's connect failure whose cause is a connect timeout, as text: what
 *  the agent runner keeps (name + message) of undici's ConnectTimeoutError
 *  or the kernel's `connect ETIMEDOUT`. */
const CONNECT_TIMEOUT_IN_TEXT =
    /cannot connect to api: (?:connect timeout error\b|connect etimedout\b)/i;

/** One error that is a connect timeout: undici's own, or the socket's
 *  ETIMEDOUT on connect. A dual-stack connect's parts are each one of these:
 *  `errorTree` reads an AggregateError's members. */
function isConnectTimeoutError(e: object): boolean {
    const { code, syscall } = e as { code?: unknown; syscall?: unknown };
    return (
        code === 'UND_ERR_CONNECT_TIMEOUT' ||
        (code === 'ETIMEDOUT' && syscall === 'connect')
    );
}

/**
 * True when the call's final failure is a connect timeout: the provider's
 * endpoint never accepted the connection. Unlike a headers, body or hard
 * timeout, nothing was waiting on the model, so trying the fallback costs the
 * connect timeout (10 s in undici), not a call's budget (#1844). Only the final
 * attempt counts, as in `isAbortOrHardTimeout`.
 * Pure — safe in any catch block.
 */
export function isConnectTimeout(err: unknown): boolean {
    if (!err) return false;
    if ((err as { name?: string }).name === 'AbortError') return false;
    if (
        errorTree(err, 0, [], { attempts: false }).some(isConnectTimeoutError)
    ) {
        return true;
    }
    const { message } = err as { message?: unknown };
    return CONNECT_TIMEOUT_IN_TEXT.test(
        typeof message === 'string' ? message : String(err),
    );
}

const RETRIES_EXHAUSTED = Symbol.for('kodus.llm.retriesExhausted');

/**
 * True when the executor already spent ALL of its same-model retries on this
 * error — the AI SDK's `RetryError` with `reason: 'maxRetriesExceeded'`.
 *
 * This is a fact the error CARRIES, not a reading of the vendor's prose, and
 * that is the point. Classifying a 429 as rate-limit-vs-billing by matching
 * English phrases means every vendor that words "you are out of money"
 * differently is a fresh outage: Z.AI writes "Insufficient balance … Please
 * recharge", which said neither quota nor credit, so a spent account was read
 * as a rate limit and the org's configured fallback never ran while its
 * reviews failed.
 *
 * Exhaustion answers the same question without the vocabulary. Exponential
 * backoff is precisely the remedy for a real rate limit; if four spaced
 * attempts did not clear it, the rate-limit reading is already disproven by
 * evidence — it is a closed door, not a queue to wait out.
 *
 * `errorNotRetryable` is deliberately NOT exhaustion: the SDK declined to
 * retry at all, so nothing about the failure has been tested by repetition.
 *
 * One-shot calls pin the SDK's retry to 0 and own their retry instead
 * (structured-review-call), so they mark the error with `markRetriesExhausted`
 * when that retry is spent or the slot's cooldown forbids it.
 * Pure — safe in any catch block.
 */
export function retriesWereExhausted(err: unknown): boolean {
    if (!err || typeof err !== 'object') return false;
    if ((err as Record<symbol, unknown>)[RETRIES_EXHAUSTED] === true) {
        return true;
    }
    const e = err as { name?: string; reason?: string };
    return e.name === 'AI_RetryError' && e.reason === 'maxRetriesExceeded';
}

/** Flags an error whose app-level retry was spent, so `retriesWereExhausted`
 *  reads it the same as the SDK's own `maxRetriesExceeded`. */
export function markRetriesExhausted<E>(err: E): E {
    if (err && typeof err === 'object') {
        try {
            Object.defineProperty(err, RETRIES_EXHAUSTED, {
                value: true,
                enumerable: false,
                writable: false,
                configurable: true,
            });
        } catch {
            // Frozen errors — leave unmarked; the call fails as it did before.
        }
    }
    return err;
}

/**
 * Returns true for categories where retrying without user intervention is
 * pointless: the user must fix billing/auth/config first.
 */
export function isTerminalCategory(category: LlmErrorCategory): boolean {
    return (
        category === LlmErrorCategory.AUTH_INVALID ||
        category === LlmErrorCategory.QUOTA_EXCEEDED ||
        category === LlmErrorCategory.MODEL_NOT_FOUND ||
        category === LlmErrorCategory.MODEL_ACCESS_DENIED ||
        category === LlmErrorCategory.CONFIG_INVALID
    );
}

/**
 * Log level for an LLM/provider failure. A TERMINAL category (suspended key,
 * out of credit, bad model name, access denied) is a USER config/billing
 * problem, not a Kodus server fault — one root cause fans out to many sub-calls
 * (issue-analysis, suggestion-validation, summary…), each of which used to
 * re-log it at `error`, inflating the error rate for something the user must
 * fix on the provider. Those log at `warn`; a genuine/unknown failure stays
 * `error`. Pure — safe to call in any catch block.
 */
export function llmErrorLogLevel(err: unknown): 'warn' | 'error' {
    // The configured window cannot hold the fixed prompt: the user's model
    // choice, not a Kodus fault. A provider's own overflow stays `error`.
    if (err instanceof AgentContextWindowTooSmallError) return 'warn';
    return isTerminalCategory(classifyLLMError(err).category)
        ? 'warn'
        : 'error';
}

/**
 * Build the searchable text for classification from all the places providers
 * stash detail: `message`, the raw HTTP body (`responseBody`/`data`), and the
 * `cause` chain. The Vercel AI SDK in particular puts the upstream JSON error
 * body in `responseBody` while leaving `message` as a generic status phrase.
 */
export function extractErrorText(err: unknown, depth = 0): string {
    if (!err || depth > 3) return '';
    if (typeof err === 'string') return err;
    if (typeof err !== 'object') return String(err);
    const e = err as Record<string, unknown>;
    const parts: string[] = [];
    if (typeof e.message === 'string') parts.push(e.message);
    if (typeof e.responseBody === 'string') parts.push(e.responseBody);
    if (typeof e.body === 'string') parts.push(e.body);
    if (typeof e.data === 'string') parts.push(e.data);
    else if (e.data && typeof e.data === 'object') {
        try {
            parts.push(JSON.stringify(e.data));
        } catch {
            /* ignore non-serializable */
        }
    }
    if (e.cause && e.cause !== err) {
        parts.push(extractErrorText(e.cause, depth + 1));
    }
    // The AI SDK's RetryError carries no body of its own: the provider's answer
    // is on the last attempt.
    if (e.lastError && e.lastError !== err) {
        parts.push(extractErrorText(e.lastError, depth + 1));
    }
    return parts.join(' ');
}

export function extractHttpStatus(err: unknown, depth = 0): number | undefined {
    if (!err || typeof err !== 'object' || depth > 3) return undefined;
    const e = err as {
        status?: number;
        statusCode?: number;
        response?: { status?: number };
        cause?: { status?: number; statusCode?: number };
        lastError?: unknown;
    };
    return (
        e.status ??
        e.statusCode ??
        e.response?.status ??
        e.cause?.status ??
        e.cause?.statusCode ??
        // RetryError: the status is on the attempt that ended the retries.
        (e.lastError !== err
            ? extractHttpStatus(e.lastError, depth + 1)
            : undefined)
    );
}

/** The AI SDK's provider-body error code: `error.details.error_code` in the
 *  decoded response or `details.error_code` on a structured error. */
function errorCodeFromBody(body: unknown): string | undefined {
    if (!body || typeof body !== 'object') return undefined;
    const envelope = body as { error?: unknown; details?: unknown };
    const nested =
        envelope.error && typeof envelope.error === 'object'
            ? (envelope.error as { details?: unknown }).details
            : undefined;
    const details = nested ?? envelope.details;
    if (!details || typeof details !== 'object') return undefined;
    const code = (details as { error_code?: unknown }).error_code;
    return typeof code === 'string' ? code : undefined;
}

/** Read the provider's structured error code through the error tree, including
 *  the AI SDK's `responseBody` / `data` envelopes. Never read wording. */
function providerErrorCodeOf(err: unknown): string | undefined {
    // Only the attempt that ended the retries, plus its causes: an earlier
    // RetryError attempt may carry a code the final answer never repeated.
    for (const node of errorTree(err, 0, [], { attempts: false })) {
        const direct = errorCodeFromBody(node);
        if (direct) return direct;

        const { data, responseBody } = node as {
            data?: unknown;
            responseBody?: unknown;
        };
        for (const value of [data, responseBody]) {
            if (typeof value === 'string') {
                try {
                    const code = errorCodeFromBody(JSON.parse(value));
                    if (code) return code;
                } catch {
                    // Not JSON: another field may still carry the envelope.
                }
            } else {
                const code = errorCodeFromBody(value);
                if (code) return code;
            }
        }
    }
    return undefined;
}

function matchByHttpStatus(
    status: number | undefined,
    lowerMessage: string,
): LlmErrorCategory {
    if (status === undefined) return LlmErrorCategory.UNKNOWN;
    // OpenRouter answers a key that spent its monthly cap with a 403: the key
    // is fine, and "check the key" sent the customer the wrong way. A 403 is
    // an auth refusal first, so only wording that names a limit or a cap
    // counts, not the 429 vocabulary ("billing", "credit"), which an auth
    // refusal can carry when its body echoes the request.
    if (status === 403 && namesASpentCap(lowerMessage)) {
        return LlmErrorCategory.QUOTA_EXCEEDED;
    }
    if (status === 401 || status === 403) {
        return LlmErrorCategory.AUTH_INVALID;
    }
    if (status === 402) {
        return LlmErrorCategory.QUOTA_EXCEEDED;
    }
    if (status === 429) {
        // 429 is ambiguous: rate limit OR billing quota. Disambiguate via message.
        return looksLikeQuota(lowerMessage)
            ? LlmErrorCategory.QUOTA_EXCEEDED
            : LlmErrorCategory.RATE_LIMIT;
    }
    if (status === 404) {
        // Vertex returns 404 when the project isn't entitled to a publisher
        // model ("...was not found or your project does not have access to
        // it"). That's an enablement problem (Model Garden), not a bad model
        // name — classify it distinctly so the user gets the right fix.
        if (looksLikeModelAccessDenied(lowerMessage)) {
            return LlmErrorCategory.MODEL_ACCESS_DENIED;
        }
        // Most other provider 404s on the inference endpoint are model-not-found.
        return LlmErrorCategory.MODEL_NOT_FOUND;
    }
    // 499 is the gateway status for a request its upstream dropped (nginx,
    // LiteLLM and Codex-account proxies use it): the same call can succeed.
    if ((status >= 500 && status < 600) || status === 499) {
        // An account-pool proxy (CLIProxyAPI) answers 503 "auth_unavailable"
        // when none of its accounts can serve. It names the last upstream
        // refusal: a permission error stays until the proxy's auth is fixed,
        // while an overloaded upstream does pass.
        if (
            lowerMessage.includes('auth_unavailable') &&
            lowerMessage.includes('permission_error')
        ) {
            return LlmErrorCategory.AUTH_INVALID;
        }
        return LlmErrorCategory.TRANSIENT;
    }
    return LlmErrorCategory.UNKNOWN;
}

/**
 * THE quota vocabulary. There used to be two: this one (quota/credit/billing/
 * payment) decided the ambiguous 429, while `matchByMessage` carried a much
 * richer list. Any wording only the richer list knew about was therefore read
 * as RATE_LIMIT on a 429 -- retry-worthy -- instead of the terminal
 * QUOTA_EXCEEDED, so we retried accounts that could only be fixed by paying.
 *
 * Z.AI/GLM is how it surfaced: "Insufficient balance or no resource package.
 * Please recharge." says neither quota nor credit, and four GLM scopes in
 * production were being retried against a spent balance.
 *
 * Anthropic is the second shape: an organization's spend cap says "You have
 * reached your specified API usage limits", which names neither quota nor
 * billing either, so a cap that only clears next month was read as an unknown
 * failure -- and UNKNOWN is deliberately never cascaded.
 *
 * One list, both callers. That is also why the asymmetry above applies to
 * every entry, not just this one: whatever a false match resolves to here is
 * what the 429 branch will resolve to as well, so a new entry is pinned in
 * BOTH directions -- the wording it must catch, and the neighbouring
 * temporary wording it must leave on RATE_LIMIT.
 */
/**
 * Words in a link are not the provider's words: Fireworks' rate-limit 429 links
 * ".../guides/quotas_usage/rate-limits" and read as a spent quota, and a link to
 * ".../limits#tokens-per-minute" is not a per-minute window. Bounded to URL
 * characters: in minified JSON a link runs straight into
 * `","code":"insufficient_quota"`, which must survive.
 */
function withoutLinks(text: string): string {
    return text.replace(/https?:\/\/[^\s"'<>\\)\]}]+/g, ' ');
}

function looksLikeQuota(message: string): boolean {
    const lower = withoutLinks(message);
    // A per-minute quota is a rate limit that clears on its own, not a spent
    // balance. Google words both as "You exceeded your current quota"; only the
    // quota id in the error body ("...InputTokensPerModelPerMinute...") tells a
    // per-minute token limit from a daily or billing one.
    if (looksLikePerMinuteLimit(lower)) {
        return false;
    }
    return lower.includes('quota') || namesSpentBalance(lower);
}

/**
 * The spent-balance and spent-cap vocabulary, without the bare word "quota"
 * (Google words a per-minute limit as "You exceeded your current quota").
 */
function namesSpentBalance(lower: string): boolean {
    return (
        lower.includes('credit') ||
        lower.includes('billing') ||
        lower.includes('payment') ||
        // "balance"/"recharge": Z.AI, GLM and other OpenAI-compatible vendors
        // word a spent prepaid balance this way.
        lower.includes('insufficient balance') ||
        lower.includes('recharge') ||
        // Account-level billing suspension, usually as prose without a
        // billing-shaped status code.
        lower.includes('suspended') ||
        lower.includes('spending limit') ||
        // Anthropic's organization spend cap (#2110), matched on its observed
        // wording rather than a bare "usage limit". The wording is narrow
        // because this list also decides the ambiguous 429, and the two
        // misreadings do not cost the same:
        //   - a false QUOTA_EXCEEDED is the expensive direction. It is a
        //     terminal category, so it arms no slot cooldown (byok-model-
        //     wrapper) and cascades to the fallback on every sub-call, with
        //     copy that sends a funded customer to chase billing.
        //   - a false RATE_LIMIT only costs a cooldown. A delay.
        // So on ambiguity, resolve toward RATE_LIMIT: if this phrase ever has
        // to be loosened, loosen it toward RATE_LIMIT, never away from it. The
        // failure mode of matching the exact phrase is exactly that delay --
        // if Anthropic rewords the cap, we wait instead of mislabelling.
        lower.includes('specified api usage limits') ||
        // Z.AI's weekly/monthly cap (code 1310, #2104), matched on its exact
        // wording for the same reason. Its short-window sibling ("Usage limit
        // reached for 5 hour") reopens within hours and stays a rate limit.
        lower.includes('weekly/monthly limit exhausted') ||
        // OpenCode Go's plan cap ("usage limit reached (weekly, resets in
        // 1d 22h)") and its free tier ("Free usage limit reached ... subscribe
        // to OpenCode Go to keep going"): neither reopens in minutes.
        /usage limit reached \((weekly|monthly)/.test(lower) ||
        lower.includes('free usage limit reached') ||
        // OpenRouter's per-key spend cap: "Key limit exceeded (monthly
        // limit) ... $10.02 of $10.00 used; resets 2026-12-01".
        lower.includes('key limit exceeded') ||
        // Google AI Studio's project cap, a 429: "Your project has exceeded
        // its monthly spending cap". 4,593 kody-rules shards were retried
        // against it in one day (Nov 2026).
        lower.includes('monthly spending cap') ||
        // A subscription account's weekly allowance: "you (<user>) have
        // reached your weekly usage limit". It reopens in days, not minutes.
        lower.includes('reached your weekly usage limit') ||
        lower.includes('failure to pay') ||
        lower.includes('past invoices') ||
        lower.includes('past due')
    );
}

/** Socket codes of a connection that never got an answer: refused, no DNS,
 *  no route. */
const UNREACHABLE_CODES = new Set([
    'ECONNREFUSED',
    'ENOTFOUND',
    'EAI_AGAIN',
    'EHOSTUNREACH',
    'ENETUNREACH',
]);

/** The AI SDK's own wording for a fetch that never got an answer, alone
 *  (`maxRetries: 0`) or as the last attempt of its retries:
 *  "Failed after 4 attempts. Last error: AI_APICallError: Cannot connect to
 *  API: getaddrinfo ENOTFOUND api.x.cm". Read only on errors the SDK named. */
const SDK_CONNECT_FAILURE =
    /^(?:failed after \d+ attempts\. last error: (?:ai_apicallerror: )?)?cannot connect to api\b/i;

/** "<CODE> <host or address[:port]>" in a socket message; the host stops at
 *  the first character a hostname or address cannot hold. */
const UNREACHABLE_IN_TEXT =
    /\b(ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH)\s+([A-Za-z0-9.:[\]-]+)/;

/** The errors an error is made of: itself, its `cause`, the AI SDK's
 *  `RetryError` attempts, an `AggregateError`'s members (dual-stack connect). */
function errorTree(
    err: unknown,
    depth = 0,
    out: object[] = [],
    opts: { attempts?: boolean } = {},
): object[] {
    if (!err || typeof err !== 'object' || depth > 4 || out.includes(err)) {
        return out;
    }
    out.push(err);
    const e = err as {
        name?: unknown;
        cause?: unknown;
        lastError?: unknown;
        errors?: unknown;
    };
    errorTree(e.cause, depth + 1, out, opts);
    errorTree(e.lastError, depth + 1, out, opts);
    // A RetryError's `errors` are its attempts; an AggregateError's are one
    // failure's parts (a dual-stack connect), read always.
    const attempts = e.name === 'AI_RetryError';
    if (Array.isArray(e.errors) && (!attempts || opts.attempts !== false)) {
        for (const member of e.errors) errorTree(member, depth + 1, out, opts);
    }
    return out;
}

/**
 * Why a call never reached the provider, read from the error's structure: a
 * socket code (`ENOTFOUND`, `ECONNREFUSED`…) on the error or its causes, or the
 * AI SDK's own connect failure (`APICallError` "Cannot connect to API"). The
 * text of a validation or parse error is the model's output and is never read.
 * Returns the deepest cause's message (`getaddrinfo ENOTFOUND api.x.cm`), or
 * the code, for the message the user sees; undefined when it was reached.
 */
function connectFailureOf(err: unknown): string | undefined {
    const timedOut = connectTimeoutOf(err);
    if (timedOut) return timedOut;
    const tree = errorTree(err, 0, [], { attempts: false });
    // The deepest error carrying the code: the socket's own, not a wrapper.
    const coded = tree.findLast((e) =>
        UNREACHABLE_CODES.has(String((e as { code?: unknown }).code ?? '')),
    ) as { code?: string; message?: string } | undefined;
    const sdkConnect = tree.find((e) => {
        const { name, message } = e as { name?: string; message?: string };
        return (
            (name === 'AI_APICallError' || name === 'AI_RetryError') &&
            SDK_CONNECT_FAILURE.test(String(message ?? ''))
        );
    }) as { message?: string } | undefined;
    if (!coded && !sdkConnect) return undefined;
    // Published in a public comment: only the code and the host the org
    // configured, never a raw message (it can carry a URL with a key in it).
    if (!coded) {
        // The agent runner keeps only name + message: the SDK put the socket's
        // own message after its prefix, so the code and host are read there.
        const named = UNREACHABLE_IN_TEXT.exec(String(sdkConnect?.message));
        return named
            ? `${named[1]} ${named[2]}`.slice(0, 200)
            : 'the connection failed';
    }
    const { hostname, address, port } = coded as {
        hostname?: unknown;
        address?: unknown;
        port?: unknown;
    };
    const where =
        typeof hostname === 'string'
            ? hostname
            : typeof address === 'string'
              ? `${address}${typeof port === 'number' ? `:${port}` : ''}`
              : '';
    return `${coded.code}${where ? ` ${where}` : ''}`.slice(0, 200);
}

/** undici's ConnectTimeoutError message: the address(es) it dialled and its
 *  own timeout. */
const UNDICI_CONNECT_TIMEOUT =
    /attempted address(?:es)?: ([A-Za-z0-9.:[\], -]+?), timeout: (\d+)ms/;
/** The kernel's: `connect ETIMEDOUT 10.0.0.9:443`. */
const SOCKET_CONNECT_TIMEOUT = /connect ETIMEDOUT ([A-Za-z0-9.:[\]-]+)/;

/**
 * "the connection to 10.0.0.9:443 timed out after 10 s", for a connect timeout
 * (`isConnectTimeout`); undefined otherwise. Only the address and the
 * timeout are published, never a raw message.
 */
function connectTimeoutOf(err: unknown): string | undefined {
    if (!isConnectTimeout(err)) return undefined;
    const tree = errorTree(err, 0, [], { attempts: false });
    const texts = tree.map((e) => String((e as { message?: unknown }).message));
    const undici = texts
        .map((t) => UNDICI_CONNECT_TIMEOUT.exec(t))
        .find((m) => m);
    if (undici) {
        const seconds = Math.round(Number(undici[2]) / 1000);
        return `the connection to ${undici[1].slice(0, 120)} timed out after ${seconds} s`;
    }
    const socket = tree.find(
        (e) =>
            (e as { syscall?: unknown }).syscall === 'connect' &&
            typeof (e as { address?: unknown }).address === 'string',
    ) as { address: string; port?: unknown } | undefined;
    const where = socket
        ? `${socket.address}${typeof socket.port === 'number' ? `:${socket.port}` : ''}`
        : texts.map((t) => SOCKET_CONNECT_TIMEOUT.exec(t)?.[1]).find(Boolean);
    return where
        ? `the connection to ${where.slice(0, 120)} timed out`
        : 'the connection timed out';
}

/** "key limit exceeded", "usage limit reached", "spending cap": a named cap. */
function namesASpentCap(lower: string): boolean {
    return /\b(?:key|usage|spend(?:ing)?|credit|monthly|weekly|daily|quota)[-\s](?:limit|cap)s?\b/.test(
        lower,
    );
}

/**
 * True for a quota the provider resets every minute: Google's
 * "...PerModelPerMinute..." quota ids or "per minute" prose, or, when only the
 * message reached us (#2130), a retry delay of a minute or less. A per-minute
 * quota clears within the minute; a daily one asks for hours, and a spent
 * billing quota gives no delay. A daily quota in the same text is never a
 * per-minute limit.
 */
function looksLikePerMinuteLimit(text: string): boolean {
    const lower = withoutLinks(text);
    if (/per[\s_-]?day/.test(lower)) {
        return false;
    }
    if (/per[\s_-]?minute/.test(lower)) {
        return true;
    }
    // A short delay does not make a spent balance a rate limit: "Insufficient
    // balance … Please retry in 10s" is still a balance to top up. Google's
    // "please check your plan and billing details" is boilerplate on its
    // per-minute 429 too (#2130), so it says nothing about the balance.
    if (
        namesSpentBalance(
            lower.replace(/please check your plan and billing details/g, ' '),
        )
    ) {
        return false;
    }
    const delay = retryDelaySecondsIn(lower);
    return delay !== undefined && delay <= PER_MINUTE_RETRY_MAX_SECONDS;
}

/** The longest retry delay a per-minute quota asks for. */
const PER_MINUTE_RETRY_MAX_SECONDS = 60;

/** "retry in 17.32s", "retry in 0m30s", "retry in 1m30s", "retry in 2
 *  minutes", "retry in 594.65ms": the delay, in seconds (#2130 read only the
 *  "Ns" form; the sub-second "ms" form named no delay, #2803 review). */
function retryDelaySecondsIn(text: string): number | undefined {
    const millis = /retry in (\d+(?:\.\d+)?)\s*ms\b/i.exec(text);
    if (millis) return Number(millis[1]) / 1000;
    const m =
        /retry in (?:(\d+(?:\.\d+)?)\s*m(?:in(?:ute)?s?)?(?![a-z])\s*)?(?:(\d+(?:\.\d+)?)\s*s(?:ec(?:ond)?s?)?\b)?/i.exec(
            text,
        );
    if (!m || (m[1] === undefined && m[2] === undefined)) return undefined;
    return Number(m[1] ?? 0) * 60 + Number(m[2] ?? 0);
}

/** Google's structured delay: `error.details[]` RetryInfo `retryDelay: "17s"`. */
function googleRetryInfoSeconds(body: string): number | undefined {
    try {
        const details = (JSON.parse(body) as { error?: { details?: unknown } })
            ?.error?.details;
        if (!Array.isArray(details)) return undefined;
        const info = details.find((d) =>
            String((d as Record<string, unknown>)?.['@type'] ?? '').endsWith(
                'google.rpc.RetryInfo',
            ),
        ) as { retryDelay?: unknown } | undefined;
        const m = /^(\d+(?:\.\d+)?)s$/.exec(String(info?.retryDelay ?? ''));
        return m ? Number(m[1]) : undefined;
    } catch {
        return undefined;
    }
}

/** The delay a `retry-after-ms` or `retry-after` header names (seconds or
 *  an HTTP date), in seconds. */
function retryHeaderSeconds(headers: unknown): number | undefined {
    if (!headers || typeof headers !== 'object') return undefined;
    const read = (name: string): string | undefined => {
        const value = (headers as Record<string, unknown>)[name];
        return typeof value === 'string' && value.trim() ? value : undefined;
    };
    const ms = read('retry-after-ms');
    if (ms !== undefined) {
        const n = Number(ms);
        if (Number.isFinite(n) && n >= 0) return n / 1000;
    }
    const after = read('retry-after');
    if (after === undefined) return undefined;
    const seconds = Number(after);
    if (Number.isFinite(seconds)) return seconds >= 0 ? seconds : undefined;
    const at = Date.parse(after);
    return Number.isNaN(at) ? undefined : Math.max(0, (at - Date.now()) / 1000);
}

/**
 * The wait a rate-limited provider asked for, in ms, when it is a per-minute
 * window (at most 60 s): Google's RetryInfo, "retry in N s" in the body or
 * the message, or a `retry-after` header, whichever names the longest.
 * Undefined for anything that is not a RATE_LIMIT, or a delay past a minute
 * (a daily cap). The retries wait this instead of a fixed
 * backoff that gave up inside the window (#2130).
 * Pure — safe in any catch block.
 */
export function providerRetryDelayMs(
    err: unknown,
    category: LlmErrorCategory = classifyLLMError(err).category,
): number | undefined {
    if (category !== LlmErrorCategory.RATE_LIMIT) return undefined;
    // The longest delay named anywhere: Google rounds RetryInfo down to whole
    // seconds ("17s" for "retry in 17.32s"), so a wait on it re-sent while
    // the window was still closed (#2803 review). A zero gives way to any
    // other delay named; named alone ("retry in 0.00s", a slot freeing within
    // milliseconds), the window is open now, not unnamed.
    let seconds: number | undefined;
    const take = (n: number | undefined) => {
        if (
            n !== undefined &&
            n >= 0 &&
            (seconds === undefined || n > seconds)
        ) {
            seconds = n;
        }
    };
    for (const e of errorTree(err, 0, [], { attempts: false })) {
        const { responseBody, message, responseHeaders } = e as {
            responseBody?: unknown;
            message?: unknown;
            responseHeaders?: unknown;
        };
        // OpenAI and Anthropic name the window only in a header; a one-shot
        // call waited its fixed 2-4 s inside it (#2130 QA of #2792).
        take(retryHeaderSeconds(responseHeaders));
        if (typeof responseBody === 'string') {
            take(googleRetryInfoSeconds(responseBody));
            take(retryDelaySecondsIn(responseBody));
        }
        if (typeof message === 'string') {
            take(retryDelaySecondsIn(message));
        }
    }
    if (seconds === undefined || seconds > PER_MINUTE_RETRY_MAX_SECONDS) {
        return undefined;
    }
    return Math.ceil(seconds * 1000);
}

/**
 * Detects the "model exists but you're not entitled to it" shape. Vertex is
 * the main source: "Publisher Model `...` was not found or your project does
 * not have access to it." (the model must be enabled in Model Garden first).
 */
function looksLikeModelAccessDenied(lower: string): boolean {
    return (
        lower.includes('does not have access') ||
        lower.includes("doesn't have access") ||
        (lower.includes('publisher model') && lower.includes('not found')) ||
        lower.includes('not been allowlisted') ||
        lower.includes('enable the model')
    );
}

/** The message of a `EBYOK_CONFIG_INVALID` error on `err` or its causes. */
function byokConfigRefusal(err: unknown): string | undefined {
    for (let e = err as any, depth = 0; e && depth < 6; e = e.cause, depth++) {
        if (
            e?.code === 'EBYOK_CONFIG_INVALID' &&
            typeof e.message === 'string'
        ) {
            return e.message;
        }
    }
    return undefined;
}

/**
 * On a self-hosted install a gateway on the operator's network is the usual
 * setup, and "point it at a public endpoint" is no fix there: the operator's
 * allowance is (#2381). Never offered for the metadata service, which no
 * allowance opens: its address is on the refusal, or in its sentence when the
 * org typed it.
 */
function selfHostedAllowanceHint(err: unknown): string {
    if (environment.API_CLOUD_MODE === true) return '';
    const addresses: string[] = [];
    const walk = (e: unknown, depth: number) => {
        if (!e || typeof e !== 'object' || depth > 5) return;
        const node = e as Record<string, unknown>;
        if (typeof node.address === 'string') addresses.push(node.address);
        const named =
            /resolves to a private or reserved address \(([^)]+)\)/.exec(
                String(node.message ?? ''),
            );
        if (named) addresses.push(named[1]);
        walk(node.cause, depth + 1);
        walk(node.lastError, depth + 1);
        if (Array.isArray(node.errors)) {
            node.errors.forEach((m) => walk(m, depth + 1));
        }
    };
    walk(err, 0);
    if (addresses.some((a) => isMetadataAddress(a))) return '';
    return ` On a self-hosted install, the operator can allow a gateway on its own network with ${ALLOWED_PRIVATE_HOSTS_ENV} (host[:port], IP or range); a host named there may use http.`;
}

/**
 * The gateway address check refused to connect (gateway-address-guard.ts): the
 * base URL is the org's to fix, and retrying or cascading to another model would
 * not change where it points. Read from the error itself, never from a body: the
 * refusal carries its code (`EBYOK_GATEWAY_ADDRESS`) on the cause fetch wraps it
 * in ("fetch failed", which reads as transient), and a cause rebuilt across
 * realms keeps at least its own sentence. The code and the name are read
 * whatever else the error carries; the sentence only with no HTTP status, since
 * a provider that answered was reached and its words are not the guard's.
 */
function refusedByAddressGuard(err: unknown, readSentence: boolean): boolean {
    const seen = new Set<object>();
    const walk = (e: unknown, depth: number): boolean => {
        if (!e || typeof e !== 'object' || depth > 5 || seen.has(e)) {
            return false;
        }
        seen.add(e);
        const node = e as {
            code?: unknown;
            name?: unknown;
            message?: unknown;
            cause?: unknown;
            lastError?: unknown;
            errors?: unknown;
        };
        if (
            node.code === 'EBYOK_GATEWAY_ADDRESS' ||
            node.name === 'GatewayAddressRefusedError' ||
            (readSentence &&
                /\bhost "[^"]*" resolves to a private or reserved address\b.*the call was not sent/.test(
                    String(node.message ?? ''),
                ))
        ) {
            return true;
        }
        return (
            walk(node.cause, depth + 1) ||
            walk(node.lastError, depth + 1) ||
            (Array.isArray(node.errors) &&
                node.errors.some((m) => walk(m, depth + 1)))
        );
    };
    return walk(err, 0);
}

function matchByMessage(
    lower: string,
    httpStatus?: number,
    unreachableEndpoint = false,
): LlmErrorCategory {
    // Same vocabulary the 429 branch uses -- see looksLikeQuota.
    if (looksLikeQuota(lower)) {
        return LlmErrorCategory.QUOTA_EXCEEDED;
    }
    if (
        lower.includes('invalid_api_key') ||
        lower.includes('invalid api key') ||
        // Google answers a wrong or expired key with HTTP 400, not 401.
        lower.includes('api_key_invalid') ||
        lower.includes('api key not valid') ||
        lower.includes('api key expired') ||
        lower.includes('incorrect api key') ||
        lower.includes('unauthorized') ||
        lower.includes('authentication failed') ||
        lower.includes('permission_denied')
    ) {
        return LlmErrorCategory.AUTH_INVALID;
    }
    if (
        lower.includes('rate_limit') ||
        lower.includes('rate limit') ||
        lower.includes('too many requests') ||
        looksLikePerMinuteLimit(lower)
    ) {
        return LlmErrorCategory.RATE_LIMIT;
    }
    if (looksLikeModelAccessDenied(lower)) {
        return LlmErrorCategory.MODEL_ACCESS_DENIED;
    }
    if (
        lower.includes('model_not_found') ||
        lower.includes('model not found') ||
        lower.includes('no such model') ||
        lower.includes('does not exist') ||
        // An OpenAI-compatible gateway that does not serve this model over the
        // chat-completions protocol it was called with.
        lower.includes('does not support this protocol')
    ) {
        return LlmErrorCategory.MODEL_NOT_FOUND;
    }
    if (
        lower.includes('context length') ||
        lower.includes('context_length') ||
        lower.includes('maximum context') ||
        lower.includes('token limit') ||
        lower.includes('too many tokens') ||
        // OpenAI: "Your input exceeds the context window of this model."
        lower.includes('exceeds the context window') ||
        // A gateway that caps the body: "The total text input size exceeds 8 MB".
        lower.includes('input size exceeds') ||
        // Anthropic: "prompt is too long: 212345 tokens > 200000 maximum", and
        // "input length and `max_tokens` exceed context limit: …".
        lower.includes('prompt is too long') ||
        lower.includes('exceed context limit') ||
        // MiniMax: "invalid params, context window exceeds limit (2013)" (105
        // production events read as a rejected request, so nothing shrank).
        lower.includes('context window exceeds limit')
    ) {
        return LlmErrorCategory.CONTEXT_OVERFLOW;
    }
    if (
        lower.includes('econnreset') ||
        lower.includes('etimedout') ||
        // An unreachable endpoint never answers with a status, so without these
        // a provider that is down read as UNKNOWN and never reached the
        // fallback (#1844). "cannot connect to api" is the AI SDK's own prefix
        // for any fetch-level failure; the codes cover callers outside it.
        // Only with no status: a provider that answered was reached, and a
        // body that echoes a diff mentioning ENOTFOUND is a rejection.
        unreachableEndpoint ||
        lower.includes('socket hang up') ||
        lower.includes('network error') ||
        lower.includes('fetch failed') ||
        lower.includes('timeout') ||
        lower.includes('aborted') ||
        // 502/503 status phrases: all that is left of the status once the
        // review path has rebuilt the error from its text.
        lower.includes('service unavailable') ||
        lower.includes('bad gateway') ||
        // More 5xx phrasings, the text-only safety net for an upstream outage
        // whose HTTP status never reached the classifier (a passthrough or a
        // RetryError whose embedded text carries no status field). The real
        // status now rides in via lastError (#1875), so a *bare* 5xx digit in
        // a message body is deliberately not read as a status: a permanent
        // 400/422 body can carry one (`max_tokens must be <= 503`,
        // `530 credits remaining`, `id 503-abc`) and must not bill the BYOK
        // fallback (#1898 review).
        lower.includes('gateway timeout') ||
        lower.includes('internal server error')
    ) {
        return LlmErrorCategory.TRANSIENT;
    }
    return LlmErrorCategory.UNKNOWN;
}

/**
 * A 404 that is about ROUTING, not about the model id.
 *
 * Aggregators (OpenRouter today) answer a perfectly valid model with a 404 when
 * the account's allowed-providers list has no overlap with the upstreams serving
 * it. The status is identical to "no such model"; only the body distinguishes
 * them, so the body is what has to be read.
 */
function buildFriendlyMessage(
    category: LlmErrorCategory,
    provider?: string,
    providerText?: string,
): string {
    const providerLabel = provider ? ` (${provider})` : '';

    // A 404 can mean the model id is wrong, or that the model is fine and there
    // is simply nowhere to send it. Aggregators separate those, and telling them
    // apart is the difference between a fix and a wild goose chase: a customer
    // spent a day rewriting a model name and regenerating keys because we said
    // "verify the model name" while OpenRouter had replied that their account's
    // allowed-providers setting permitted no upstream serving that model. The
    // name was right. The key was right. Only the routing was closed.
    if (
        category === LlmErrorCategory.MODEL_NOT_FOUND &&
        isRoutingRefusal(providerText)
    ) {
        return `The model is fine, but your provider account${providerLabel} allows no upstream that serves it, so the request has nowhere to route. Allow one of the providers that serves this model (or a region one of them serves, if the account pins regions), or pick a model your current ones serve.`;
    }

    switch (category) {
        case LlmErrorCategory.AUTH_INVALID:
            return `The configured API key${providerLabel} appears invalid or lacks permission. Check the key in your settings.`;
        case LlmErrorCategory.QUOTA_EXCEEDED:
            return `The configured API key${providerLabel} is out of credits or has hit its billing limit. Top up the account or adjust the plan.`;
        case LlmErrorCategory.RATE_LIMIT:
            return `Rate limit reached on the provider${providerLabel}. Try again in a few minutes.`;
        case LlmErrorCategory.MODEL_NOT_FOUND:
            return `The configured model is not available on the provider${providerLabel}. Verify the model name in your settings.`;
        case LlmErrorCategory.MODEL_ACCESS_DENIED:
            return (provider || '').toLowerCase().includes('vertex')
                ? `Your Google Cloud project doesn't have access to the configured model on Vertex AI. Enable it in the project's Vertex AI Model Garden (open the model and accept the provider's terms), then comment \`@kody review\` to retry. The model id and region are fine — this is a one-time per-model enablement in Google Cloud.`
                : `Your account doesn't have access to the configured model${providerLabel}. Enable or request access to it on the provider, then retry.`;
        case LlmErrorCategory.CONTEXT_OVERFLOW:
            // Generic fallback only — a typed AgentContextWindowTooSmallError
            // goes through buildContextOverflowMessage with the specific
            // numbers and actionable options.
            return `The PR exceeded the maximum context size accepted by the model${providerLabel}.`;
        case LlmErrorCategory.GATEWAY_UNAVAILABLE:
            return 'The selected Kodus route is temporarily unavailable.';
        case LlmErrorCategory.TRANSIENT:
            return `Transient error reaching the provider${providerLabel}. Try again.`;
        case LlmErrorCategory.REQUEST_REJECTED:
            return `The provider${providerLabel} refused the request for this model.`;
        case LlmErrorCategory.CONFIG_INVALID:
            return `The base URL of this model${providerLabel} resolves to a private or reserved address, so the call was not sent. Point it at a public provider endpoint.`;
        default:
            return `Unexpected error while running the code review${providerLabel}.`;
    }
}

/**
 * Mirrors the list shown as preset cards in the BYOK settings page
 * (`apps/web/src/features/ee/byok/_data/curated-models.json`,
 *  `tier: "recommended"` entries). All have ≥32K context, which clears
 * the threshold where the adaptive-fit `compact` profile reliably runs
 * a full-fidelity review.
 *
 * If a model is added/removed/renamed in the curated list, update this
 * note so the error message stays aligned with what the user actually
 * sees in their settings.
 */
const RECOMMENDED_MODELS_FOR_ERROR =
    'Claude Sonnet 4.6, Claude Opus 4.7, Gemini 3.1 Pro, GPT-5.4, Kimi K2.6 Coding, or GLM 5.1';

/**
 * Build an actionable user-facing message for CONTEXT_OVERFLOW errors.
 * When we have the typed error class, we surface the exact numbers and
 * three concrete options (switch model, split PR, raise BYOK limit).
 * For raw provider errors (no typed wrapper), we still surface the
 * recommended-model + split-PR options but omit the BYOK-limit option
 * since we don't have the specific window to compare against.
 *
 * Rendered into the GitHub PR comment via the `withErrors` template's
 * `{{errorMessage}}` placeholder. GitHub-flavored Markdown is honored.
 */
function buildContextOverflowMessage(err: unknown, provider?: string): string {
    const providerLabel = provider ? ` (${provider})` : '';

    if (err instanceof AgentContextWindowTooSmallError) {
        const window = err.contextWindow.toLocaleString('en-US');
        return [
            `The configured model's context window is too small for this review. \`${err.modelName}\` has a context window of ${window} tokens, but this review's fixed prompt alone takes ${err.overheadTokens.toLocaleString('en-US')} tokens, leaving no room for the diff and the answer.`,
            '',
            '**To resolve, choose one:**',
            `- **Switch to a recommended model**: pick one of Kodus's recommended models in your BYOK settings (${RECOMMENDED_MODELS_FOR_ERROR}).`,
            `- **Split the PR into smaller ones**: file count drives prompt overhead.`,
            `- **Raise the model's Max input tokens**: only if your deployed model genuinely supports more than the ${window} tokens our lookup reports (e.g. self-hosted vLLM or Ollama with a custom limit).`,
        ].join('\n');
    }

    // Raw provider error (e.g. a 400 from the upstream with a context-length
    // message) — we don't have the specific window numbers, so we drop the
    // BYOK-limit option (which only makes sense when the user can compare).
    return [
        `This PR exceeded the maximum context size accepted by the configured model${providerLabel}.`,
        '',
        '**To resolve, choose one:**',
        `- **Switch to a recommended model**: pick one of Kodus's recommended models in your BYOK settings (${RECOMMENDED_MODELS_FOR_ERROR}).`,
        `- **Split the PR into smaller ones**: file count drives prompt overhead.`,
    ].join('\n');
}
