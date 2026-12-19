import {
    isAbortOrHardTimeout,
    isConnectTimeout,
    providerRetryDelayMs,
    LlmErrorCategory,
    attachClassification,
    classifyLLMError,
    getClassification,
    isTerminalCategory,
    llmErrorLogLevel,
} from './error-classifier';
import { shouldFailoverToNextModel } from './model-failover';
import { APICallError } from '@ai-sdk/provider';
import { RetryError } from 'ai';

import { AgentContextWindowTooSmallError } from './errors';

function errorWithStatus(message: string, status: number): Error {
    const err = new Error(message) as Error & { status: number };
    err.status = status;
    return err;
}

describe('classifyLLMError', () => {
    it('does not throw on a malformed Error with a null message', () => {
        // Regression: "Cannot read properties of null (reading 'toLowerCase')".
        // err.message is typed string but can be null at runtime; the
        // rawMessage fallback must not blow up the whole error path.
        const err = new Error('x') as Error;
        (err as any).message = null;
        expect(() => classifyLLMError(err)).not.toThrow();
        expect(classifyLLMError(err).category).toBeDefined();
    });

    describe('HTTP status mapping (most reliable signal)', () => {
        it.each([401, 403])('maps %i → AUTH_INVALID', (status) => {
            const err = errorWithStatus('not authorized', status);
            expect(classifyLLMError(err).category).toBe(
                LlmErrorCategory.AUTH_INVALID,
            );
        });

        it('maps 402 → QUOTA_EXCEEDED', () => {
            const err = errorWithStatus('payment required', 402);
            expect(classifyLLMError(err).category).toBe(
                LlmErrorCategory.QUOTA_EXCEEDED,
            );
        });

        it('maps 404 → MODEL_NOT_FOUND', () => {
            const err = errorWithStatus('not found', 404);
            expect(classifyLLMError(err).category).toBe(
                LlmErrorCategory.MODEL_NOT_FOUND,
            );
        });

        it('reads the access-denied detail from responseBody when message is just "Not Found"', () => {
            // Mirrors @ai-sdk APICallError: terse message, detail in body.
            const err = Object.assign(new Error('Not Found'), {
                statusCode: 404,
                responseBody: JSON.stringify({
                    error: {
                        code: 404,
                        message:
                            'Publisher Model `.../publishers/anthropic/models/claude-sonnet-4-6` was not found or your project does not have access to it.',
                        status: 'NOT_FOUND',
                    },
                }),
            });
            expect(classifyLLMError(err, 'google_vertex').category).toBe(
                LlmErrorCategory.MODEL_ACCESS_DENIED,
            );
        });

        it('maps Vertex 404 "does not have access" → MODEL_ACCESS_DENIED with Model Garden guidance', () => {
            const err = errorWithStatus(
                'Publisher Model `projects/p/locations/global/publishers/anthropic/models/claude-sonnet-4-6` was not found or your project does not have access to it.',
                404,
            );
            const info = classifyLLMError(err, 'google_vertex');
            expect(info.category).toBe(LlmErrorCategory.MODEL_ACCESS_DENIED);
            expect(info.friendlyMessage).toMatch(/Model Garden/i);
        });

        it('disambiguates 429 with quota-ish wording → QUOTA_EXCEEDED', () => {
            const err = errorWithStatus(
                'You exceeded your current quota, please check your plan and billing details.',
                429,
            );
            expect(classifyLLMError(err).category).toBe(
                LlmErrorCategory.QUOTA_EXCEEDED,
            );
        });

        // Read off production: Z.AI/GLM returns this exact prose with a 429.
        // "balance" matched none of the quota vocabulary, so it landed on
        // RATE_LIMIT -- retry-worthy -- and we kept retrying accounts that
        // could only be fixed by paying. Four GLM scopes were stuck this way.
        it.each([
            'Insufficient balance or no resource package. Please recharge.',
            'insufficient balance',
            'Please recharge your account',
        ])('reads a spent balance as quota, not rate limit: %s', (msg) => {
            expect(classifyLLMError(errorWithStatus(msg, 429)).category).toBe(
                LlmErrorCategory.QUOTA_EXCEEDED,
            );
        });

        it('disambiguates a 429 carrying the spend-cap prose → QUOTA_EXCEEDED', () => {
            const err = errorWithStatus(
                'You have reached your specified API usage limits. You will regain access on 2026-11-01 at 00:00 UTC.',
                429,
            );
            expect(classifyLLMError(err).category).toBe(
                LlmErrorCategory.QUOTA_EXCEEDED,
            );
        });

        // The counterexample the vocabulary must NOT swallow: a temporary
        // limit worded with "usage limit" is a rate limit, and reading it as
        // a quota would skip the slot cooldown and cascade on every sub-call.
        it('keeps a temporary usage-limit 429 on RATE_LIMIT', () => {
            const err = errorWithStatus(
                'You have reached your usage limit, it will reset at 3pm.',
                429,
            );
            expect(classifyLLMError(err).category).toBe(
                LlmErrorCategory.RATE_LIMIT,
            );
        });

        // Read off production (#2104): Z.AI's weekly/monthly cap (code 1310)
        // says neither quota nor balance, so it landed on RATE_LIMIT. A
        // one-shot call (maxRetries: 0) never fails over on RATE_LIMIT, and the
        // configured fallback sat unused until the cap reset.
        it('reads the Z.AI weekly/monthly cap as a spent quota and fails over', () => {
            const err = errorWithStatus(
                'Weekly/Monthly Limit Exhausted. Your limit will reset at 2026-10-10 21:00:06',
                429,
            );
            expect(classifyLLMError(err).category).toBe(
                LlmErrorCategory.QUOTA_EXCEEDED,
            );
            expect(shouldFailoverToNextModel(err)).toBe(true);
        });

        // Its neighbour, Z.AI code 1308, is a window that reopens within hours.
        // It stays a rate limit, the cheap direction to be wrong in.
        it('keeps the Z.AI short-window usage limit on RATE_LIMIT', () => {
            const err = errorWithStatus(
                'Usage limit reached for 5 hour. Your limit will reset at 2026-10-10 21:00:06',
                429,
            );
            expect(classifyLLMError(err).category).toBe(
                LlmErrorCategory.RATE_LIMIT,
            );
        });

        it('treats plain 429 → RATE_LIMIT', () => {
            const err = errorWithStatus('too many requests', 429);
            expect(classifyLLMError(err).category).toBe(
                LlmErrorCategory.RATE_LIMIT,
            );
        });

        // Google AI Studio words a per-minute token limit like a spent quota:
        // "You exceeded your current quota". Only the quota id says which.
        const googleQuota = (quotaId: string) =>
            'You exceeded your current quota, please check your plan and billing details. ' +
            `Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_paid_tier_input_token_count, limit: 2000000, model: gemini-3.8-flash quotaId: ${quotaId} Please retry in 41s.`;

        it('reads a Google per-minute token quota on a 429 as RATE_LIMIT', () => {
            const err = errorWithStatus(
                googleQuota(
                    'GenerateContentPaidTierInputTokensPerModelPerMinute',
                ),
                429,
            );
            expect(classifyLLMError(err).category).toBe(
                LlmErrorCategory.RATE_LIMIT,
            );
        });

        it('keeps a Google daily quota on a 429 as QUOTA_EXCEEDED', () => {
            const err = errorWithStatus(
                googleQuota(
                    'GenerateRequestsPerDayPerProjectPerModel-FreeTier',
                ),
                429,
            );
            expect(classifyLLMError(err).category).toBe(
                LlmErrorCategory.QUOTA_EXCEEDED,
            );
        });

        it.each([500, 502, 503, 504])('maps %i → TRANSIENT', (status) => {
            const err = errorWithStatus('upstream error', status);
            expect(classifyLLMError(err).category).toBe(
                LlmErrorCategory.TRANSIENT,
            );
        });

        it('reads status from nested response.status', () => {
            const err = Object.assign(new Error('boom'), {
                response: { status: 401 },
            });
            expect(classifyLLMError(err).category).toBe(
                LlmErrorCategory.AUTH_INVALID,
            );
        });

        it('reads status from cause chain', () => {
            const err = Object.assign(new Error('wrapped'), {
                cause: { statusCode: 429 },
            });
            expect(classifyLLMError(err).category).toBe(
                LlmErrorCategory.RATE_LIMIT,
            );
        });
    });

    // Production 2026-09-28: every provider failure that outlived the SDK's four
    // attempts reached the customer as "Unexpected error". The SDK wraps the
    // last attempt in a RetryError that carries no status of its own — the 503
    // (or 404, or 429) lives on `lastError`.
    describe('retries exhausted (AI_RetryError wrapping the provider error)', () => {
        function exhausted(lastError: APICallError): RetryError {
            return new RetryError({
                message: `Failed after 4 attempts. Last error: ${lastError.message}`,
                reason: 'maxRetriesExceeded',
                errors: [lastError, lastError, lastError, lastError],
            });
        }

        function apiError(
            statusCode: number,
            message: string,
            responseBody?: string,
        ) {
            return new APICallError({
                message,
                url: 'https://llm.example.test/v1/chat/completions',
                requestBodyValues: {},
                statusCode,
                responseBody,
            });
        }

        it('a 503 on every attempt → TRANSIENT', () => {
            const err = exhausted(apiError(503, 'Service Unavailable'));
            expect(classifyLLMError(err).category).toBe(
                LlmErrorCategory.TRANSIENT,
            );
        });

        it('reads the HTTP status from the last attempt', () => {
            const err = exhausted(apiError(503, 'Service Unavailable'));
            expect(classifyLLMError(err).httpStatus).toBe(503);
        });

        // Production 2026-10-29: an OpenAI-compatible gateway answers 499 when
        // its upstream drops the request. Read as UNKNOWN it got no same-model
        // retry and no failover, and the file's review was lost.
        it('a gateway 499 (upstream cancelled) → TRANSIENT', () => {
            const err = exhausted(apiError(499, 'status code 499'));
            expect(classifyLLMError(err).category).toBe(
                LlmErrorCategory.TRANSIENT,
            );
        });

        it('a 404 on every attempt → MODEL_NOT_FOUND', () => {
            const err = exhausted(apiError(404, 'Not Found'));
            expect(classifyLLMError(err).category).toBe(
                LlmErrorCategory.MODEL_NOT_FOUND,
            );
        });

        it("classifies from the last attempt's response body", () => {
            const err = exhausted(
                apiError(
                    429,
                    'Too Many Requests',
                    '{"error":{"message":"Insufficient balance or no resource package. Please recharge."}}',
                ),
            );
            expect(classifyLLMError(err).category).toBe(
                LlmErrorCategory.QUOTA_EXCEEDED,
            );
        });

        function retry(attempts: APICallError[]) {
            const lastError = attempts[attempts.length - 1];
            return new RetryError({
                message: `Failed after ${attempts.length} attempts. Last error: ${lastError.message}`,
                reason: 'maxRetriesExceeded',
                errors: attempts,
            });
        }

        it('ignores an earlier attempt spend-cap code when the last attempt is a 429 rate limit', () => {
            const spendCap = apiError(
                429,
                'Too Many Requests',
                JSON.stringify({
                    type: 'error',
                    error: {
                        type: 'rate_limit_error',
                        message:
                            "You have reached your organization's monthly limit.",
                        details: {
                            error_code: 'enforced_spend_limit_reached',
                        },
                    },
                }),
            );
            const err = retry([
                spendCap,
                spendCap,
                spendCap,
                apiError(429, 'Too Many Requests: rate limit reached'),
            ]);
            expect(classifyLLMError(err).category).toBe(
                LlmErrorCategory.RATE_LIMIT,
            );
        });

        it('ignores an earlier attempt spend-cap code when the last attempt is a 503', () => {
            const spendCap = apiError(
                429,
                'Too Many Requests',
                JSON.stringify({
                    type: 'error',
                    error: {
                        type: 'rate_limit_error',
                        message:
                            "You have reached your organization's monthly limit.",
                        details: {
                            error_code: 'enforced_spend_limit_reached',
                        },
                    },
                }),
            );
            const err = retry([
                spendCap,
                spendCap,
                spendCap,
                apiError(503, 'Service Unavailable'),
            ]);
            expect(classifyLLMError(err).category).toBe(
                LlmErrorCategory.TRANSIENT,
            );
        });
    });

    describe('error chains: cause and lastError', () => {
        it('classifies from a cause when the outer message says nothing', () => {
            const err = new Error('Bad request', {
                cause: new Error('error code: insufficient_quota'),
            });
            expect(classifyLLMError(err).category).toBe(
                LlmErrorCategory.QUOTA_EXCEEDED,
            );
        });

        it('terminates on a cause cycle', () => {
            const a = new Error('first') as Error & { cause?: unknown };
            const b = new Error('second') as Error & { cause?: unknown };
            a.cause = b;
            b.cause = a;
            expect(() => classifyLLMError(a)).not.toThrow();
        });

        it('terminates on a lastError cycle', () => {
            const a = new Error('first') as Error & { lastError?: unknown };
            const b = new Error('second') as Error & { lastError?: unknown };
            a.lastError = b;
            b.lastError = a;
            expect(() => classifyLLMError(a)).not.toThrow();
        });

        it('terminates on an error that is its own lastError', () => {
            const a = new Error('Service Unavailable') as Error & {
                lastError?: unknown;
            };
            a.lastError = a;
            expect(classifyLLMError(a).category).toBe(
                LlmErrorCategory.TRANSIENT,
            );
        });
    });

    describe('message-string fallback (no HTTP status)', () => {
        it.each([
            'model_not_found',
            'No such model: x',
            'The model x does not exist',
        ])('"%s" → MODEL_NOT_FOUND', (message) => {
            expect(classifyLLMError(new Error(message)).category).toBe(
                LlmErrorCategory.MODEL_NOT_FOUND,
            );
        });

        // The review path rebuilds the error from the harness trace as a plain
        // Error, so the status can be gone and only the SDK's text survives.
        it('"Service Unavailable" in a retry message → TRANSIENT', () => {
            const err = new Error(
                'Failed after 4 attempts. Last error: AI_APICallError: Service Unavailable',
            );
            expect(classifyLLMError(err).category).toBe(
                LlmErrorCategory.TRANSIENT,
            );
        });

        it('"Bad Gateway" / "Gateway Timeout" → TRANSIENT', () => {
            expect(
                classifyLLMError(new Error('AI_APICallError: Bad Gateway'))
                    .category,
            ).toBe(LlmErrorCategory.TRANSIENT);
            expect(
                classifyLLMError(new Error('AI_APICallError: Gateway Timeout'))
                    .category,
            ).toBe(LlmErrorCategory.TRANSIENT);
        });

        // #2130: the Gemini 429 a large review hit, as the review saw it: the
        // message alone, no response body. A per-minute input-token quota
        // that says when to retry is a rate limit, not spent credits.
        it('Gemini per-minute input-token 429 with only its message → RATE_LIMIT (#2130)', () => {
            const err = Object.assign(
                new Error(
                    'You exceeded your current quota, please check your plan and billing details. For more information on this error, head to: https://ai.google.dev/gemini-api/docs/rate-limits. To monitor your current usage, head to: https://ai.dev/rate-limit. * Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_paid_tier_input_token_count, limit: 2000000, model: gemini-3.8-flash Please retry in 17.320234636s.',
                ),
                { name: 'AI_APICallError', statusCode: 429 },
            );
            expect(classifyLLMError(err).category).toBe(
                LlmErrorCategory.RATE_LIMIT,
            );
        });

        // The other side of #2130: a quota that is really spent must stay
        // QUOTA_EXCEEDED, or a key with no credit is retried forever.
        it.each([
            [
                'a daily quota, retried hours later',
                'You exceeded your current quota. * Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_free_tier_requests, limit: 50 Please retry in 52843.1s.',
            ],
            [
                'a billing quota, with no retry delay',
                'You exceeded your current quota, please check your plan and billing details.',
            ],
            [
                'a delay just past a minute',
                'You exceeded your current quota. * Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_paid_tier_input_token_count Please retry in 61s.',
            ],
        ])('keeps %s on a 429 as QUOTA_EXCEEDED', (_case, message) => {
            const err = Object.assign(new Error(message), {
                name: 'AI_APICallError',
                statusCode: 429,
            });
            expect(classifyLLMError(err).category).toBe(
                LlmErrorCategory.QUOTA_EXCEEDED,
            );
        });

        it('OpenAI "exceeds the context window" → CONTEXT_OVERFLOW', () => {
            const err = new Error(
                'Your input exceeds the context window of this model. Please adjust your input and try again.',
            );
            expect(classifyLLMError(err).category).toBe(
                LlmErrorCategory.CONTEXT_OVERFLOW,
            );
        });

        // Anthropic answers an overflow with HTTP 400 in its own words. Read
        // as REQUEST_REJECTED, the PR summary re-sent the same prompt instead
        // of splitting it (#2681 review).
        it.each([
            'prompt is too long: 212345 tokens > 200000 maximum',
            'input length and `max_tokens` exceed context limit: 170256 + 64000 > 200000, decrease input length or `max_tokens` and try again',
        ])('Anthropic "%s" → CONTEXT_OVERFLOW', (message) => {
            const err = Object.assign(new Error(message), {
                name: 'AI_APICallError',
                statusCode: 400,
            });
            expect(classifyLLMError(err).category).toBe(
                LlmErrorCategory.CONTEXT_OVERFLOW,
            );
        });

        // Production 2026-10-29: a gateway caps the request body instead of
        // the token count. Read as UNKNOWN, the PR summary never retried on a
        // smaller budget and failed outright.
        it('"total text input size exceeds 8 MB" → CONTEXT_OVERFLOW', () => {
            const err = new Error('The total text input size exceeds 8 MB');
            expect(classifyLLMError(err).category).toBe(
                LlmErrorCategory.CONTEXT_OVERFLOW,
            );
        });

        it('"Model does not support this protocol" → MODEL_NOT_FOUND', () => {
            const err = new Error('Model does not support this protocol.');
            expect(classifyLLMError(err).category).toBe(
                LlmErrorCategory.MODEL_NOT_FOUND,
            );
        });

        it('OpenAI insufficient_quota → QUOTA_EXCEEDED', () => {
            const err = new Error(
                'You exceeded your current quota. error code: insufficient_quota',
            );
            expect(classifyLLMError(err).category).toBe(
                LlmErrorCategory.QUOTA_EXCEEDED,
            );
        });

        it('Anthropic credit_balance_too_low → QUOTA_EXCEEDED', () => {
            const err = new Error(
                'Your credit balance is too low (code: credit_balance_too_low)',
            );
            expect(classifyLLMError(err).category).toBe(
                LlmErrorCategory.QUOTA_EXCEEDED,
            );
        });

        it('Moonshot account-suspended prose (no status) → QUOTA_EXCEEDED', () => {
            const err = new Error(
                'Account gabriel-xxx is suspended, possibly due to reaching the monthly spending limit or failure to pay past invoices.',
            );
            expect(classifyLLMError(err).category).toBe(
                LlmErrorCategory.QUOTA_EXCEEDED,
            );
        });

        // Read off production: an Anthropic org's spend cap returns this exact
        // prose. It names neither quota nor billing, so it classified as
        // UNKNOWN -- never cascaded -- and the configured fallback model went
        // unused for the whole month the cap was in force (#2110).
        it('Anthropic organization spend cap prose cascades to the fallback', () => {
            const err = new Error(
                'You have reached your specified API usage limits. You will regain access on 2026-11-01 at 00:00 UTC.',
            );
            expect(classifyLLMError(err).category).toBe(
                LlmErrorCategory.QUOTA_EXCEEDED,
            );
            // The outcome the issue reported: a terminal category is what
            // shouldFailoverToNextModel cascades. Asserted with the REAL
            // classifier -- model-failover.spec mocks it on purpose, so only
            // this pair pins the two halves together.
            expect(shouldFailoverToNextModel(err)).toBe(true);
        });

        it('"account is suspended due to insufficient credit" → QUOTA_EXCEEDED', () => {
            const err = new Error(
                'Your account org-abc is suspended due to insufficient credit balance.',
            );
            expect(classifyLLMError(err).category).toBe(
                LlmErrorCategory.QUOTA_EXCEEDED,
            );
        });

        it('invalid_api_key → AUTH_INVALID', () => {
            const err = new Error('Error code: invalid_api_key');
            expect(classifyLLMError(err).category).toBe(
                LlmErrorCategory.AUTH_INVALID,
            );
        });

        it('permission_denied → AUTH_INVALID', () => {
            const err = new Error('permission_denied: cannot access resource');
            expect(classifyLLMError(err).category).toBe(
                LlmErrorCategory.AUTH_INVALID,
            );
        });

        it('rate limit phrasing → RATE_LIMIT', () => {
            const err = new Error('Rate limit reached, retry after 5s');
            expect(classifyLLMError(err).category).toBe(
                LlmErrorCategory.RATE_LIMIT,
            );
        });

        it('model_not_found → MODEL_NOT_FOUND', () => {
            const err = new Error(
                'The model `gpt-5-turbo` does not exist or you do not have access to it',
            );
            expect(classifyLLMError(err).category).toBe(
                LlmErrorCategory.MODEL_NOT_FOUND,
            );
        });

        it('context length errors → CONTEXT_OVERFLOW', () => {
            const err = new Error(
                'This model has a maximum context length of 128000 tokens',
            );
            expect(classifyLLMError(err).category).toBe(
                LlmErrorCategory.CONTEXT_OVERFLOW,
            );
        });

        it.each([
            'ECONNRESET',
            'ETIMEDOUT',
            'socket hang up',
            'fetch failed',
            'request aborted',
        ])('network/timeout pattern "%s" → TRANSIENT', (msg) => {
            const err = new Error(msg);
            expect(classifyLLMError(err).category).toBe(
                LlmErrorCategory.TRANSIENT,
            );
        });

        it.each([
            // An AI_RetryError (SDK retries exhausted) embeds the last attempt
            // as text with NO status field — the default RetryError is a plain
            // Error. These must still classify as transient so the configured
            // BYOK fallback cascades instead of failing the whole review (#1875).
            'Failed after 4 attempts. Last error: AI_APICallError: Bad Gateway',
            'Last error: AI_APICallError: 502 Bad Gateway',
            'Upstream error: service unavailable',
            'Proxy returned 530 (Bad Gateway) from Cloudflare',
            'An upstream error occurred: internal server error',
            'gateway timeout while waiting for the model to respond',
        ])('5xx phrasing without a status (%s) → TRANSIENT', (msg) => {
            // No `status`/`statusCode` on the error — message-string fallback only.
            const err = new Error(msg);
            const info = classifyLLMError(err);
            expect(info.category).toBe(LlmErrorCategory.TRANSIENT);
        });

        it.each([
            // A 5xx-like number embedded in a larger number is not a status:
            // substring checks used to read "5032" as a 503 and flip a permanent
            // failure to TRANSIENT, defeating the purpose of the fallback.
            'The input token count (5032) exceeds the maximum allowed for this model',
            'Request id req_5301 rejected by the gateway',
            // A 5xx glued to arbitrary letters is a request id / hash / base64
            // blob, not a status. Only an explicit status keyword (http/err/
            // error/status/code) counts as adjacency; anything else must stay
            // UNKNOWN so a permanent failure does not wrongly cascade to the
            // paid fallback (#1898 review).
            'Failed: request id req_a503b on the model call',
            'the deployment 05d503ee45x is not reachable',
            'blob payload ...d504e2f... failed to parse',
            // Same class with a `_`, `-`, `.` or `/` in front: `req_503ab`,
            // `trace-503x`, `blob_503f` and a URL path segment are id/hash
            // fragments, not statuses. Only the explicit-keyword alternative
            // (http/err/error/status/code) may read a status across a
            // separator (#1898 review).
            'Failed: request id req_503ab on the model call',
            'trace-503x rejected the call',
            'blob_503f could not be parsed',
            'docs https://cdn.example.com/releases/503 failed to parse',
            // Punctuation that only ever introduces a NUMBER or a base64 window:
            // `1,503 tokens` is a count, and a standard-base64 blob carries
            // `+`/`/`. Reading the triple as a status there would send a
            // permanent failure down the paid fallback (#1898 review).
            'the response mentioned 1,503 tokens before failing',
            'payload QmFz+503 was rejected by the provider',
            // `cloudflare: upstream_530` used to match only because the first
            // alternative ignored the underscore. "upstream" is not a status
            // keyword, so this must stay UNKNOWN rather than cascade.
            'cloudflare: upstream_530 reported by the edge',
            // Annotation punctuation in front is a number / id / issue, not a
            // status: every one of these introduces a value, not an HTTP code,
            // so the bare alternative must refuse them just like a separator
            // (#1898 review).
            'issue #503 is still open in the tracker',
            'the ledger entry $503 was rejected by the parser',
            'branch {503 is unreachable during the walk',
            'vlan (503 on the edge switch is down',
            'selector value =503 was not found',
            'connection on port :503 refused',
            // The #1898 review examples: a *standalone* 5xx in a permanent
            // body is a value/count/limit, not a status — these must not bill
            // the BYOK fallback.
            'The request failed: max_tokens must be <= 503',
            'retry in 503 ms and try again',
            'you have 530 credits remaining',
            'the model returned "limit": 504 in the payload',
            'line 530 col 2 of the template',
            'Request failed: id 503-abc is not a valid model',
        ])('bare digit inside a larger number (%s) → not TRANSIENT', (msg) => {
            const err = new Error(msg);
            expect(classifyLLMError(err).category).not.toBe(
                LlmErrorCategory.TRANSIENT,
            );
        });

        it.each([
            // A 5xx in message text tied to a keyword or another word is no
            // longer read as a status: the real status now rides in via
            // lastError (#1875), and a message body can mention a 5xx number
            // for other reasons. Only a genuine upstream *phrase* (bad gateway
            // / service unavailable / …) or a real HTTP status reaches
            // TRANSIENT — these must stay UNKNOWN so a permanent failure does
            // not wrongly bill the BYOK fallback (#1898 review).
            'upstream responded HTTP_503',
            'proxy hop failed: ERR_502',
            'gateway returned http504',
            'connect failed with 502badgateway via the mesh proxy',
            'the upstream returned code:503',
            'the upstream returned status=503',
            'a JSON body {"code":503} came back from the proxy',
            'a JSON body {"statusCode":503} came back from the proxy',
        ])(
            'status keyword/word-glued 5xx without a real status (%s) → not TRANSIENT',
            (msg) => {
                const err = new Error(msg);
                expect(classifyLLMError(err).category).not.toBe(
                    LlmErrorCategory.TRANSIENT,
                );
            },
        );

        it('unrecognized message → UNKNOWN', () => {
            const err = new Error('something weird happened in the SDK');
            expect(classifyLLMError(err).category).toBe(
                LlmErrorCategory.UNKNOWN,
            );
        });

        it('non-Error inputs do not throw', () => {
            expect(classifyLLMError(null).category).toBe(
                LlmErrorCategory.UNKNOWN,
            );
            expect(classifyLLMError(undefined).category).toBe(
                LlmErrorCategory.UNKNOWN,
            );
            expect(classifyLLMError('plain string error').category).toBe(
                LlmErrorCategory.UNKNOWN,
            );
        });
    });

    // Read off production 2026-11-20, the provider's own words. Each was
    // worded to the customer as the wrong fix: a monthly key cap as "the key
    // appears invalid", a weekly plan cap as "try again in a few minutes", a
    // proxy whose organization forbids OAuth as a transient blip.
    describe('production wording 2026-11-20', () => {
        function apiError(statusCode: number, message: string) {
            return new APICallError({
                message,
                url: 'https://llm.example.test/v1/chat/completions',
                requestBodyValues: {},
                statusCode,
            });
        }
        const exhausted = (lastError: APICallError) =>
            new RetryError({
                message: `Failed after 4 attempts. Last error: ${lastError.message}`,
                reason: 'maxRetriesExceeded',
                errors: [lastError, lastError, lastError, lastError],
            });

        it('reads an OpenRouter monthly key cap (403) as a spent quota, not a bad key', () => {
            const info = classifyLLMError(
                apiError(
                    403,
                    'Key limit exceeded (monthly limit). Manage it using https://openrouter.ai/workspaces/default/keys/<key> $10.02 of $10.00 used; resets 2026-12-01T00:00:00.000Z.',
                ),
            );
            expect(info.category).toBe(LlmErrorCategory.QUOTA_EXCEEDED);
            expect(info.friendlyMessage).not.toMatch(/invalid/i);
        });

        it('reads a spent monthly or weekly cap on a 429 as QUOTA_EXCEEDED', () => {
            for (const message of [
                'Your project has exceeded its monthly spending cap. Please go to AI Studio at https://ai.studio/spend to manage your project spend cap.',
                'you (someone) have reached your weekly usage limit, resets in 3 days',
            ]) {
                expect(classifyLLMError(apiError(429, message)).category).toBe(
                    LlmErrorCategory.QUOTA_EXCEEDED,
                );
            }
        });

        it('keeps a per-account requests-per-minute 429 on RATE_LIMIT', () => {
            expect(
                classifyLLMError(
                    apiError(
                        429,
                        'Rate limit exceeded: new-account-rpm/moonshotai/kimi-k3.1-pro-20261023. Rate limit reached',
                    ),
                ).category,
            ).toBe(LlmErrorCategory.RATE_LIMIT);
        });

        it('keeps a 403 that says nothing about limits on AUTH_INVALID', () => {
            expect(
                classifyLLMError(apiError(403, 'Forbidden: key revoked'))
                    .category,
            ).toBe(LlmErrorCategory.AUTH_INVALID);
        });

        // The 429 vocabulary is wider than a 403 can bear: an auth refusal
        // that echoes the request may carry "billing" or "credit" for an
        // unrelated reason, and QUOTA_EXCEEDED would drop the key fix.
        it.each([
            'Forbidden: this key cannot access the billing endpoint',
            'permission_error: the credit report scope is not granted to this key',
        ])(
            'keeps a 403 auth refusal that only mentions billing words on AUTH_INVALID (%s)',
            (message) => {
                expect(classifyLLMError(apiError(403, message)).category).toBe(
                    LlmErrorCategory.AUTH_INVALID,
                );
            },
        );

        it.each([
            [
                'OpenCode Go weekly cap',
                'OpenCode Go usage limit reached (weekly, resets in 1d 22h). To keep going now, turn on Extra Usage at https://opencode.ai/console/<org>/go.',
            ],
            [
                'OpenCode free tier',
                'Free usage limit reached. Free models work in OpenCode (https://opencode.ai); subscribe to OpenCode Go to keep going: https://opencode.ai/go',
            ],
        ])(
            'reads the %s (429) as a spent quota and fails over',
            (_label, message) => {
                const err = apiError(429, message);
                expect(classifyLLMError(err).category).toBe(
                    LlmErrorCategory.QUOTA_EXCEEDED,
                );
                expect(shouldFailoverToNextModel(err)).toBe(true);
                expect(classifyLLMError(exhausted(err)).category).toBe(
                    LlmErrorCategory.QUOTA_EXCEEDED,
                );
            },
        );

        it('keeps the MiniMax token-plan window (429) on RATE_LIMIT: it reopens within hours', () => {
            expect(
                classifyLLMError(
                    apiError(
                        429,
                        'Token Plan rate limit reached: Upgrade your Token Plan or switch to pay-as-you-go API usage. (2062)',
                    ),
                ).category,
            ).toBe(LlmErrorCategory.RATE_LIMIT);
        });

        it('reads a proxy with no usable auth whose upstream refused permission (503) as AUTH_INVALID', () => {
            const err = apiError(
                503,
                'auth_unavailable: no auth available (providers=claude, model=claude-sonnet-5-5; last upstream error: permission_error: OAuth authentication is currently not allowed for this organization.); check Claude auth/key session and cooldown state via /v0/management/auth-files',
            );
            expect(classifyLLMError(err).category).toBe(
                LlmErrorCategory.AUTH_INVALID,
            );
            expect(classifyLLMError(exhausted(err)).category).toBe(
                LlmErrorCategory.AUTH_INVALID,
            );
        });

        // 73 failed summaries for one organization: the team pinned Vercel AI Gateway to
        // the EU and the model has no EU provider. Read as REQUEST_REJECTED it
        // was worded "a parameter it does not accept" and never failed over.
        it('reads a gateway region pin that leaves the model no provider (400) as a routing refusal', () => {
            const err = apiError(
                400,
                "No provider for openai/gpt-5-mini can serve any of the team's pinned inference regions (eu). Providers considered: openai, azure. Choose a model or provider that serves a pinned region.",
            );
            const info = classifyLLMError(err);
            expect(info.category).toBe(LlmErrorCategory.MODEL_NOT_FOUND);
            expect(info.routingRefusal).toBe(true);
            expect(info.friendlyMessage).toMatch(/nowhere to route/);
            expect(shouldFailoverToNextModel(err)).toBe(true);
        });

        it('keeps a 400 that names a parameter on REQUEST_REJECTED', () => {
            expect(
                classifyLLMError(
                    apiError(400, "Unsupported parameter: 'temperature'"),
                ).category,
            ).toBe(LlmErrorCategory.REQUEST_REJECTED);
        });

        it('keeps a proxy with no auth because its upstream is overloaded (503) on TRANSIENT', () => {
            expect(
                classifyLLMError(
                    apiError(
                        503,
                        'auth_unavailable: no auth available (providers=codex, model=gpt-6.1-sol; last upstream error: server_is_overloaded: Our servers are currently overloaded. Please try again later.)',
                    ),
                ).category,
            ).toBe(LlmErrorCategory.TRANSIENT);
        });
    });

    describe('classification metadata', () => {
        it('echoes the provider when supplied', () => {
            const out = classifyLLMError(new Error('boom'), 'openai');
            expect(out.provider).toBe('openai');
        });

        it('renders a non-empty friendly message for every category', () => {
            for (const category of Object.values(LlmErrorCategory)) {
                const message = classifyLLMError(
                    Object.assign(new Error(`raw for ${category}`), {
                        status: 0,
                    }),
                ).friendlyMessage;
                expect(message.length).toBeGreaterThan(0);
            }
        });
    });

    describe('context-overflow friendly message — actionable variants', () => {
        it('AgentContextWindowTooSmallError surfaces the exact numbers and 3 options', () => {
            const err = new AgentContextWindowTooSmallError({
                contextWindow: 12_288,
                overheadTokens: 17_192,
                modelName: 'google_gemini:gemini-2.5-flash',
            });
            const msg = classifyLLMError(err).friendlyMessage;
            // The specific diagnosis with model and numbers.
            expect(msg).toContain('google_gemini:gemini-2.5-flash');
            expect(msg).toContain('12,288');
            expect(msg).toContain('17,192');
            // All three action options.
            expect(msg).toContain('Switch to a recommended model');
            expect(msg).toContain('Split the PR');
            expect(msg).toContain("Raise the model's Max input tokens");
            // Names of curated models (the ones shown as cards in BYOK
            // settings — admins should recognize these).
            expect(msg).toContain('Claude Sonnet 4.6');
            expect(msg).toContain('Gemini 3.1 Pro');
        });

        it('raw provider context-overflow (no typed error) omits BYOK-limit option but keeps the others', () => {
            const err = new Error(
                'This model has a maximum context length of 128000 tokens',
            );
            const msg = classifyLLMError(err).friendlyMessage;
            // Diagnosis is generic (no specific numbers — we don't have them).
            expect(msg).toContain('exceeded the maximum context size');
            // Switch-model + split-PR options are present.
            expect(msg).toContain('Switch to a recommended model');
            expect(msg).toContain('Split the PR');
            // BYOK-limit option is omitted (no specific window to compare).
            expect(msg).not.toContain("Raise the model's Max input tokens");
        });

        it('renders as GitHub-flavored Markdown (bold + bullets) so the PR comment formats correctly', () => {
            const err = new AgentContextWindowTooSmallError({
                contextWindow: 12_288,
                overheadTokens: 17_192,
                modelName: 'x',
            });
            const msg = classifyLLMError(err).friendlyMessage;
            expect(msg).toContain('**To resolve, choose one:**');
            expect(
                msg.split('\n').filter((l) => l.startsWith('- ')).length,
            ).toBe(3);
        });
    });
});

describe('isTerminalCategory', () => {
    it.each([
        LlmErrorCategory.AUTH_INVALID,
        LlmErrorCategory.QUOTA_EXCEEDED,
        LlmErrorCategory.MODEL_NOT_FOUND,
        LlmErrorCategory.MODEL_ACCESS_DENIED,
    ])('%s is terminal', (cat) => {
        expect(isTerminalCategory(cat)).toBe(true);
    });

    it.each([
        LlmErrorCategory.RATE_LIMIT,
        LlmErrorCategory.CONTEXT_OVERFLOW,
        LlmErrorCategory.TRANSIENT,
        LlmErrorCategory.UNKNOWN,
    ])('%s is not terminal', (cat) => {
        expect(isTerminalCategory(cat)).toBe(false);
    });
});

describe('llmErrorLogLevel', () => {
    it('a window too small for the fixed prompt is the user config: warn', () => {
        const err = new AgentContextWindowTooSmallError({
            contextWindow: 8_000,
            overheadTokens: 5_000,
            modelName: 'small',
        });
        expect(llmErrorLogLevel(err)).toBe('warn');
    });

    it('terminal BYOK billing (suspended account) → warn', () => {
        const err = new Error(
            'Account xxx is suspended, spending limit reached',
        );
        expect(llmErrorLogLevel(err)).toBe('warn');
    });
    it('auth-invalid → warn', () => {
        expect(llmErrorLogLevel(errorWithStatus('nope', 401))).toBe('warn');
    });
    it('unknown / genuine fault → error', () => {
        expect(
            llmErrorLogLevel(new Error('TypeError: x is not a function')),
        ).toBe('error');
    });
});

describe('attachClassification / getClassification', () => {
    it('round-trips classification info on an Error', () => {
        const err = new Error('boom');
        const info = classifyLLMError(
            errorWithStatus('out of credits', 402),
            'anthropic',
        );
        attachClassification(err, info);

        const retrieved = getClassification(err);
        expect(retrieved).toBeDefined();
        expect(retrieved?.category).toBe(LlmErrorCategory.QUOTA_EXCEEDED);
        expect(retrieved?.provider).toBe('anthropic');
    });

    it('classifyLLMError keeps the classification attached where the error was thrown', () => {
        const err = attachClassification(new Error('bad env'), {
            category: LlmErrorCategory.CONFIG_INVALID,
            rawMessage: 'bad env',
            friendlyMessage: 'bad env',
        });
        expect(classifyLLMError(err).category).toBe(
            LlmErrorCategory.CONFIG_INVALID,
        );
        expect(llmErrorLogLevel(err)).toBe('warn');
        expect(shouldFailoverToNextModel(err)).toBe(false);
    });

    it('returns undefined when no classification is attached', () => {
        expect(getClassification(new Error('untagged'))).toBeUndefined();
        expect(getClassification(null)).toBeUndefined();
        expect(getClassification('not an object')).toBeUndefined();
    });

    it('classification is not enumerable (does not leak into JSON.stringify)', () => {
        const err = new Error('boom');
        attachClassification(err, classifyLLMError(err, 'openai'));
        const serialized = JSON.stringify({
            message: err.message,
            ...Object.fromEntries(Object.entries(err)),
        });
        expect(serialized).not.toContain('AUTH_INVALID');
        expect(serialized).not.toContain('reviewErrorClassification');
    });
});

describe('REQUEST_REJECTED (#1687)', () => {
    const apiError = (statusCode: number, message: string) =>
        new APICallError({
            message,
            url: 'https://api.openai.com/v1/chat/completions',
            requestBodyValues: {},
            statusCode,
            responseBody: JSON.stringify({ error: { message } }),
        });

    const LUNA =
        'Function tools with reasoning_effort are not supported for gpt-5.6-luna in /v1/chat/completions';

    it('classifies a 400 no other category explains, quoting the provider in the headline', () => {
        const info = classifyLLMError(apiError(400, LUNA), 'openai');
        expect(info.category).toBe(LlmErrorCategory.REQUEST_REJECTED);
        expect(info.friendlyMessage).toBe(
            `The provider (openai) refused the request for this model: ${LUNA}`,
        );
    });

    it.each([
        'API key not valid. Please pass a valid API key.',
        'API key expired. Please renew the API key.',
        '{"reason":"API_KEY_INVALID","domain":"googleapis.com"}',
    ])("keeps Google's 400 for a rejected key as AUTH_INVALID: %s", (msg) => {
        expect(classifyLLMError(apiError(400, msg), 'google').category).toBe(
            LlmErrorCategory.AUTH_INVALID,
        );
    });

    it('treats a 422 the same way', () => {
        expect(
            classifyLLMError(
                apiError(422, 'Unprocessable: unknown field "foo"'),
            ).category,
        ).toBe(LlmErrorCategory.REQUEST_REJECTED);
    });

    it('falls back to a sentence of its own when the provider said nothing usable', () => {
        const info = classifyLLMError(errorWithStatus('', 400));
        expect(info.category).toBe(LlmErrorCategory.REQUEST_REJECTED);
        expect(info.friendlyMessage).toBe(
            'The provider refused the request for this model.',
        );
    });

    it('leaves a 400 whose wording names a context overflow as CONTEXT_OVERFLOW', () => {
        expect(
            classifyLLMError(
                apiError(
                    400,
                    "This model's maximum context length is 128000 tokens. However, your messages resulted in 200000 tokens.",
                ),
            ).category,
        ).toBe(LlmErrorCategory.CONTEXT_OVERFLOW);
    });

    it('does not cascade to the fallback model and is not terminal', () => {
        const err = apiError(400, LUNA);
        expect(shouldFailoverToNextModel(err)).toBe(false);
        expect(isTerminalCategory(LlmErrorCategory.REQUEST_REJECTED)).toBe(
            false,
        );
    });

    it('leaves non-4xx-request errors where they were', () => {
        expect(classifyLLMError(apiError(500, 'boom')).category).toBe(
            LlmErrorCategory.TRANSIENT,
        );
        expect(classifyLLMError(new Error('socket hang up')).category).not.toBe(
            LlmErrorCategory.REQUEST_REJECTED,
        );
    });
});

describe('transport failures before any HTTP status (#1844)', () => {
    // The AI SDK turns undici's `TypeError('fetch failed')` into this shape: the
    // message prefixed "Cannot connect to API:", the socket error as `cause`,
    // and no status. Built the same way here so no socket is opened.
    const cannotConnect = (causeMessage: string, code: string) =>
        new APICallError({
            message: `Cannot connect to API: ${causeMessage}`,
            url: 'https://llm.example.invalid/v1/chat/completions',
            requestBodyValues: {},
            cause: Object.assign(new Error(causeMessage), { code }),
            isRetryable: true,
        });

    it.each([
        ['connect ECONNREFUSED 127.0.0.1:443', 'ECONNREFUSED'],
        ['getaddrinfo ENOTFOUND llm.example.invalid', 'ENOTFOUND'],
        ['getaddrinfo EAI_AGAIN llm.example.invalid', 'EAI_AGAIN'],
        ['connect EHOSTUNREACH 10.0.0.9:443', 'EHOSTUNREACH'],
        ['connect ENETUNREACH 10.0.0.9:443', 'ENETUNREACH'],
        // undici's wording for a socket the server dropped mid-request.
        ['other side closed', 'UND_ERR_SOCKET'],
    ])(
        'an unreachable provider (%s) is TRANSIENT and cascades to the fallback',
        (causeMessage, code) => {
            const err = cannotConnect(causeMessage, code);
            expect(classifyLLMError(err).category).toBe(
                LlmErrorCategory.TRANSIENT,
            );
            expect(shouldFailoverToNextModel(err)).toBe(true);
        },
    );

    it('a bare ECONNREFUSED from a caller outside the AI SDK is TRANSIENT too', () => {
        const err = Object.assign(
            new Error('connect ECONNREFUSED 10.0.0.1:443'),
            {
                code: 'ECONNREFUSED',
            },
        );
        expect(classifyLLMError(err).category).toBe(LlmErrorCategory.TRANSIENT);
    });

    // QA of #2700: the issue's outage was a connect timeout (3 attempts of
    // ~127 s), and it never reached the fallback. The endpoint never
    // answered, the fallback is another one, and the cost is the connect
    // timeout, not a call's budget.
    describe('a connect timeout reaches the fallback', () => {
        const connectTimeout = () =>
            cannotConnect(
                'Connect Timeout Error (attempted address: 10.0.0.9:443, timeout: 10000ms)',
                'UND_ERR_CONNECT_TIMEOUT',
            );

        it("undici's ConnectTimeoutError (what Node 22's fetch throws)", () => {
            expect(classifyLLMError(connectTimeout()).category).toBe(
                LlmErrorCategory.TRANSIENT,
            );
            expect(shouldFailoverToNextModel(connectTimeout())).toBe(true);
        });

        it("the kernel's connect ETIMEDOUT, single address or dual stack", () => {
            const socket = (address: string) =>
                Object.assign(new Error(`connect ETIMEDOUT ${address}:443`), {
                    code: 'ETIMEDOUT',
                    syscall: 'connect',
                    address,
                    port: 443,
                });
            const single = new APICallError({
                message:
                    'Cannot connect to API: connect ETIMEDOUT 10.0.0.9:443',
                url: 'https://llm.example.invalid/v1',
                requestBodyValues: {},
                cause: socket('10.0.0.9'),
                isRetryable: true,
            });
            const dual = new APICallError({
                message: 'Cannot connect to API: ',
                url: 'https://llm.example.invalid/v1',
                requestBodyValues: {},
                cause: Object.assign(
                    new AggregateError([
                        socket('2001:db8::9'),
                        socket('10.0.0.9'),
                    ]),
                    { code: 'ETIMEDOUT' },
                ),
                isRetryable: true,
            });
            expect(shouldFailoverToNextModel(single)).toBe(true);
            expect(shouldFailoverToNextModel(dual)).toBe(true);
        });

        // The agent runner keeps an error's name and message only.
        it('the same failure after the SDK retries, as text', () => {
            const retried = Object.assign(
                new Error(
                    'Failed after 4 attempts. Last error: Cannot connect to API: Connect Timeout Error (attempted address: 10.0.0.9:443, timeout: 10000ms)',
                ),
                { name: 'AI_RetryError' },
            );
            expect(shouldFailoverToNextModel(retried)).toBe(true);
        });

        it('says it timed out and where, in the published message', () => {
            const { friendlyMessage } = classifyLLMError(
                connectTimeout(),
                'openai_compatible',
            );
            expect(friendlyMessage).toContain(
                'the connection to 10.0.0.9:443 timed out after 10 s',
            );
        });
    });

    // Each shape on its own, with no SDK wording to lean on: the structure
    // alone must say it, and nothing else may.
    describe('isConnectTimeout', () => {
        const socket = (syscall: string, address = '10.0.0.9', port?: number) =>
            Object.assign(new Error(''), {
                code: 'ETIMEDOUT',
                syscall,
                address,
                ...(port ? { port } : {}),
            });
        const wrap = (cause: unknown) =>
            Object.assign(new Error('fetch failed'), { cause });

        it.each([
            [
                "undici's ConnectTimeoutError",
                wrap(
                    Object.assign(new Error(''), {
                        code: 'UND_ERR_CONNECT_TIMEOUT',
                    }),
                ),
            ],
            ['an ETIMEDOUT on connect', wrap(socket('connect'))],
            [
                'a dual-stack connect that timed out on every address',
                wrap(
                    Object.assign(
                        new AggregateError([
                            socket('connect', '2001:db8::9'),
                            socket('connect'),
                        ]),
                        { code: 'ETIMEDOUT' },
                    ),
                ),
            ],
            [
                'the kernel wording after the SDK retries',
                {
                    name: 'AI_RetryError',
                    message:
                        'Failed after 2 attempts. Last error: Cannot connect to API: connect ETIMEDOUT 10.0.0.9:443',
                },
            ],
        ])('is true for %s', (_label, err) => {
            expect(isConnectTimeout(err)).toBe(true);
        });

        it.each([
            ['an ETIMEDOUT on a read', wrap(socket('read'))],
            [
                'a dual-stack aggregate whose parts are not connects',
                wrap(
                    Object.assign(new AggregateError([socket('read')]), {
                        code: 'ETIMEDOUT',
                    }),
                ),
            ],
            [
                'an ETIMEDOUT aggregate with no parts',
                wrap(
                    Object.assign(new AggregateError([]), {
                        code: 'ETIMEDOUT',
                    }),
                ),
            ],
            [
                'a refused connect',
                wrap(
                    Object.assign(new Error(''), {
                        code: 'ECONNREFUSED',
                        syscall: 'connect',
                    }),
                ),
            ],
            [
                'an abort, whatever it wraps',
                Object.assign(new Error('aborted'), {
                    name: 'AbortError',
                    cause: socket('connect'),
                }),
            ],
            [
                "an earlier attempt's timeout before a 503",
                {
                    name: 'AI_RetryError',
                    message: 'Failed after 2 attempts.',
                    errors: [wrap(socket('connect'))],
                    lastError: Object.assign(new Error('Service Unavailable'), {
                        statusCode: 503,
                    }),
                },
            ],
            ['a message that is not text', { message: { connect: 1 } }],
            [
                'a headers timeout in words',
                new Error('Cannot connect to API: Headers Timeout Error'),
            ],
            ['nothing', undefined],
        ])('is false for %s', (_label, err) => {
            expect(isConnectTimeout(err)).toBe(false);
        });

        it.each([
            [
                'the socket address and port',
                wrap(socket('connect', '10.0.0.9', 443)),
                'the connection to 10.0.0.9:443 timed out.',
            ],
            [
                'the address alone when no port came with it',
                wrap(socket('connect', '10.0.0.9')),
                'the connection to 10.0.0.9 timed out.',
            ],
            [
                'the address in the kernel wording',
                new Error(
                    'Failed after 2 attempts. Last error: Cannot connect to API: connect ETIMEDOUT 203.0.113.7:443',
                ),
                'the connection to 203.0.113.7:443 timed out.',
            ],
            [
                'no address when none is known',
                wrap(
                    Object.assign(new Error(''), {
                        code: 'UND_ERR_CONNECT_TIMEOUT',
                    }),
                ),
                'the connection timed out.',
            ],
        ])('the published message names %s', (_label, err, said) => {
            expect(classifyLLMError(err, 'openai').friendlyMessage).toBe(
                `Couldn't connect to the provider (openai): ${said} If it keeps failing, check the base URL.`,
            );
        });

        it("names the final attempt's address, not an earlier one's", () => {
            const retry = {
                name: 'AI_RetryError',
                message: 'Failed after 2 attempts.',
                errors: [
                    wrap(socket('connect', '198.51.100.1', 443)),
                    wrap(socket('connect', '203.0.113.7', 443)),
                ],
                lastError: wrap(socket('connect', '203.0.113.7', 443)),
            };
            const { friendlyMessage } = classifyLLMError(retry);
            expect(friendlyMessage).toContain('203.0.113.7:443 timed out');
            expect(friendlyMessage).not.toContain('198.51.100.1');
        });

        it("caps undici's attempted addresses at 120 characters too", () => {
            const many = Array.from(
                { length: 20 },
                (_, i) => `10.0.0.${i}:443`,
            );
            const { friendlyMessage } = classifyLLMError(
                wrap(
                    Object.assign(
                        new Error(
                            `Connect Timeout Error (attempted addresses: ${many.join(', ')}, timeout: 10000ms)`,
                        ),
                        { code: 'UND_ERR_CONNECT_TIMEOUT' },
                    ),
                ),
            );
            expect(friendlyMessage).toContain(
                `the connection to ${many.join(', ').slice(0, 120)} timed out after 10 s`,
            );
        });

        it('never publishes more than 120 characters of an address', () => {
            const { friendlyMessage } = classifyLLMError(
                wrap(socket('connect', 'a'.repeat(300))),
            );
            expect(friendlyMessage).toContain(`${'a'.repeat(120)} timed out`);
            expect(friendlyMessage).not.toContain('a'.repeat(121));
        });
    });

    // What the shared gate must keep doing. These pass before and after the fix.
    describe('impact: what must not change', () => {
        // The provider answered the connection; the model is slow. Trying the
        // fallback would spend another call's budget.
        it.each([
            ['Headers Timeout Error', 'UND_ERR_HEADERS_TIMEOUT'],
            ['Body Timeout Error', 'UND_ERR_BODY_TIMEOUT'],
        ])('a %s stays out of the cascade', (message, code) => {
            expect(
                shouldFailoverToNextModel(cannotConnect(message, code)),
            ).toBe(false);
        });

        it('an ETIMEDOUT on an open socket (a read) stays out of the cascade', () => {
            const read = Object.assign(new Error('read ETIMEDOUT'), {
                code: 'ETIMEDOUT',
                syscall: 'read',
            });
            expect(shouldFailoverToNextModel(read)).toBe(false);
        });

        it('our own hard timeout stays out of the cascade', () => {
            expect(
                shouldFailoverToNextModel(
                    new Error('[HARD-TIMEOUT] generalist exceeded 900000ms'),
                ),
            ).toBe(false);
        });

        it('a user abort is not cascaded', () => {
            const abort = Object.assign(
                new Error('This operation was aborted'),
                { name: 'AbortError' },
            );
            expect(shouldFailoverToNextModel(abort)).toBe(false);
        });

        const withBody = (statusCode: number, message: string) =>
            new APICallError({
                message,
                url: 'https://llm.example.invalid/v1/chat/completions',
                requestBodyValues: {},
                statusCode,
                responseBody: JSON.stringify({ error: { message } }),
            });

        it.each([401, 403])(
            'a %i stays AUTH_INVALID even when its body names a connect failure',
            (status) => {
                expect(
                    classifyLLMError(
                        withBody(
                            status,
                            'upstream ECONNREFUSED: cannot connect to api',
                        ),
                    ).category,
                ).toBe(LlmErrorCategory.AUTH_INVALID);
            },
        );

        it('a 402 stays QUOTA_EXCEEDED', () => {
            expect(
                classifyLLMError(withBody(402, 'Insufficient credits'))
                    .category,
            ).toBe(LlmErrorCategory.QUOTA_EXCEEDED);
        });

        it('a 400 with no recognised wording stays REQUEST_REJECTED and is not cascaded', () => {
            const err = withBody(400, 'Unknown parameter: foo');
            expect(classifyLLMError(err).category).toBe(
                LlmErrorCategory.REQUEST_REJECTED,
            );
            expect(shouldFailoverToNextModel(err)).toBe(false);
        });

        it('an unclassified error with no status stays UNKNOWN and is not cascaded', () => {
            const err = new Error('the model returned something odd');
            expect(classifyLLMError(err).category).toBe(
                LlmErrorCategory.UNKNOWN,
            );
            expect(shouldFailoverToNextModel(err)).toBe(false);
        });
    });
});

describe('OpenRouter upstream errors (#1871)', () => {
    const wrapped = (statusCode: number, raw: string) =>
        new APICallError({
            message: 'Provider returned error',
            url: 'https://openrouter.ai/api/v1/chat/completions',
            requestBodyValues: {},
            statusCode,
            data: {
                error: { message: 'Provider returned error', code: statusCode },
            },
            responseBody: JSON.stringify({
                error: {
                    message: 'Provider returned error',
                    code: statusCode,
                    metadata: { raw, provider_name: 'Chutes' },
                },
            }),
        });

    it('a rejected request quotes the upstream reason in the headline', () => {
        const info = classifyLLMError(
            wrapped(400, 'max_tokens must be at most 8192 for this model'),
            'open_router',
        );
        expect(info.category).toBe(LlmErrorCategory.REQUEST_REJECTED);
        expect(info.providerMessage).toBe(
            'Chutes: max_tokens must be at most 8192 for this model',
        );
        expect(info.friendlyMessage).toContain(
            'max_tokens must be at most 8192 for this model',
        );
    });

    it('impact: an upstream 429 still classifies as a rate limit', () => {
        expect(
            classifyLLMError(
                wrapped(
                    429,
                    'temporarily rate-limited upstream. Please retry shortly.',
                ),
                'open_router',
            ).category,
        ).toBe(LlmErrorCategory.RATE_LIMIT);
    });
});

describe('real production shapes the classifier misread (prod worker logs, 11-10..11-24)', () => {
    const apiError = (message: string, statusCode?: number) =>
        Object.assign(new Error(message), {
            name: 'AI_APICallError',
            ...(statusCode ? { statusCode } : {}),
        });

    it("MiniMax's context window error (code 2013) is CONTEXT_OVERFLOW, not a rejected request", () => {
        // 105 events; it was REQUEST_REJECTED, so the run never shrank its input.
        const err = apiError(
            'invalid params, context window exceeds limit (2013)',
            400,
        );
        expect(classifyLLMError(err).category).toBe(
            LlmErrorCategory.CONTEXT_OVERFLOW,
        );
    });

    it('a rate-limit 429 whose docs URL says "quotas" stays RATE_LIMIT', () => {
        // Fireworks: the only "quota" is in the link, which made it a spent quota.
        const err = apiError(
            'You have exceeded your rate limit for this API. Please see https://docs.fireworks.ai/guides/quotas_usage/rate-limits for details.',
            429,
        );
        expect(classifyLLMError(err).category).toBe(
            LlmErrorCategory.RATE_LIMIT,
        );
    });

    it.each([
        // A spent quota that also carries a link still reads from its words.
        [
            'You exceeded your current quota, please check your plan and billing details. For more information on this error, read the docs: https://platform.openai.com/docs/guides/error-codes/api-errors.',
            429,
        ],
        [
            'Key limit exceeded (monthly limit). Manage it using https://openrouter.ai/settings/keys',
            403,
        ],
        ['Insufficient balance or no resource package. Please recharge.', 429],
    ])(
        'a spent quota with a link is still QUOTA_EXCEEDED: %s',
        (message, status) => {
            expect(classifyLLMError(apiError(message, status)).category).toBe(
                LlmErrorCategory.QUOTA_EXCEEDED,
            );
        },
    );

    it('an invalid parameter that is not about the context window stays REQUEST_REJECTED', () => {
        const err = apiError(
            'invalid params, temperature out of range (2013)',
            400,
        );
        expect(classifyLLMError(err).category).toBe(
            LlmErrorCategory.REQUEST_REJECTED,
        );
    });
});

describe('transport codes and links inside a provider body', () => {
    const apiError = (message: string, statusCode: number, body: string) =>
        Object.assign(new Error(message), {
            name: 'AI_APICallError',
            statusCode,
            responseBody: body,
        });

    it('a 400 whose body echoes code mentioning ENOTFOUND stays REQUEST_REJECTED', () => {
        // Review prompts are diffs; a rejection that echoes one is not a
        // network failure (Kody, PR #2700): no failover, no "network" copy.
        const err = apiError(
            'Bad Request',
            400,
            JSON.stringify({
                error: {
                    message:
                        "Invalid 'messages[1].content': unsupported value near `if (e.code === 'ENOTFOUND' || e.code === 'EAI_AGAIN') retry()`",
                },
            }),
        );
        expect(classifyLLMError(err).category).toBe(
            LlmErrorCategory.REQUEST_REJECTED,
        );
    });

    it('a spent quota whose minified body has a link before the quota code stays QUOTA_EXCEEDED', () => {
        // The link must not swallow the JSON after it.
        const err = apiError(
            'Too Many Requests',
            429,
            '{"error":{"message":"See https://platform.example.com/docs/errors","code":"insufficient_quota"}}',
        );
        expect(classifyLLMError(err).category).toBe(
            LlmErrorCategory.QUOTA_EXCEEDED,
        );
    });

    it("reads Anthropic's spend-cap code from error.details.error_code on a 429", () => {
        const err = apiError(
            'Too Many Requests',
            429,
            JSON.stringify({
                type: 'error',
                error: {
                    type: 'rate_limit_error',
                    message:
                        "You have reached your organization's monthly limit.",
                    details: {
                        error_code: 'enforced_spend_limit_reached',
                    },
                },
            }),
        );
        expect(classifyLLMError(err).category).toBe(
            LlmErrorCategory.QUOTA_EXCEEDED,
        );
    });

    it('leaves a ramp limit with details.error_code as RATE_LIMIT', () => {
        const err = apiError(
            'Too Many Requests',
            429,
            JSON.stringify({
                type: 'error',
                error: {
                    type: 'rate_limit_error',
                    message: 'Rate limit reached, please retry.',
                    details: { error_code: 'ramp_limit_exceeded' },
                },
            }),
        );
        expect(classifyLLMError(err).category).toBe(
            LlmErrorCategory.RATE_LIMIT,
        );
    });
});

// Review on #2700 (sartorijr92): each case is the reviewer's reproduction.
describe('classifyLLMError: review on #2700', () => {
    const { TypeValidationError, JSONParseError, NoObjectGeneratedError } =
        jest.requireActual('ai');
    const modelSays =
        'The retry loop treats ENOTFOUND as fatal; getaddrinfo EAI_AGAIN is transient';

    it.each([
        [
            'TypeValidationError',
            () =>
                new TypeValidationError({
                    value: { suggestions: [{ suggestionContent: modelSays }] },
                    cause: new Error('schema'),
                }),
        ],
        [
            'JSONParseError',
            () =>
                new JSONParseError({
                    text: modelSays,
                    cause: new Error('parse'),
                }),
        ],
        [
            'NoObjectGeneratedError',
            () =>
                new NoObjectGeneratedError({
                    message: 'No object generated',
                    text: modelSays,
                    cause: new TypeValidationError({
                        value: modelSays,
                        cause: new Error('x'),
                    }),
                    response: {} as any,
                    usage: {} as any,
                    finishReason: 'stop',
                }),
        ],
    ])(
        'a %s whose model output quotes network codes stays UNKNOWN (no re-issue, no cascade)',
        (_name, build) => {
            const info = classifyLLMError(build());
            expect(info.category).toBe(LlmErrorCategory.UNKNOWN);
        },
    );

    it('an unresolvable host is TRANSIENT and the message says why', () => {
        const cause = Object.assign(new TypeError('fetch failed'), {
            cause: Object.assign(
                new Error('getaddrinfo ENOTFOUND api.deepseek.cm'),
                {
                    code: 'ENOTFOUND',
                    hostname: 'api.deepseek.cm',
                },
            ),
        });
        const err = new APICallError({
            message:
                'Cannot connect to API: getaddrinfo ENOTFOUND api.deepseek.cm',
            url: 'https://api.deepseek.cm/v1/chat/completions',
            requestBodyValues: {},
            cause,
            isRetryable: true,
        });
        const info = classifyLLMError(err, 'openai_compatible');
        expect(info.category).toBe(LlmErrorCategory.TRANSIENT);
        expect(info.friendlyMessage).toContain('ENOTFOUND api.deepseek.cm');
        expect(info.friendlyMessage).toContain('check the base URL');
    });

    it.each([
        'Insufficient balance or no resource package. Please recharge. Please retry in 10s.',
        'Key limit exceeded (monthly limit). Please retry in 30s',
        'You have reached your specified API usage limits. You will regain access on 2026-12-01. Please retry in 30s',
    ])(
        'a spent balance with a short retry delay stays QUOTA_EXCEEDED: %s',
        (message) => {
            const err = Object.assign(new Error(message), { statusCode: 429 });
            expect(classifyLLMError(err).category).toBe(
                LlmErrorCategory.QUOTA_EXCEEDED,
            );
        },
    );

    it('a link naming a daily window does not switch the per-minute delay rule off', () => {
        const err = Object.assign(
            new Error(
                'You exceeded your current quota. See https://ai.google.dev/gemini-api/docs/rate-limits#requests-per-day. Please retry in 17s.',
            ),
            { statusCode: 429 },
        );
        expect(classifyLLMError(err).category).toBe(
            LlmErrorCategory.RATE_LIMIT,
        );
    });

    it('a link naming a per-minute window does not make a spent balance a rate limit', () => {
        const err = Object.assign(
            new Error(
                'Insufficient balance. See https://docs.x.ai/limits#tokens-per-minute',
            ),
            { statusCode: 429 },
        );
        expect(classifyLLMError(err).category).toBe(
            LlmErrorCategory.QUOTA_EXCEEDED,
        );
    });
});

describe('classifyLLMError: Kody on #2700', () => {
    it("an earlier attempt's timeout does not make a later 503 a hard timeout", () => {
        const timeout = Object.assign(new Error('connect'), {
            code: 'ETIMEDOUT',
        });
        const unavailable = Object.assign(new Error('Service Unavailable'), {
            name: 'AI_APICallError',
            statusCode: 503,
        });
        const retry = {
            name: 'AI_RetryError',
            message: 'Failed after 2 attempts.',
            reason: 'maxRetriesExceeded',
            errors: [timeout, unavailable],
            lastError: unavailable,
        };
        expect(isAbortOrHardTimeout(retry)).toBe(false);
    });

    it('a connect failure publishes only the code and host, never the raw message', () => {
        const socket = Object.assign(
            new Error(
                'getaddrinfo ENOTFOUND gw.example.test?key=AQ.secretsecretsecret',
            ),
            { code: 'ENOTFOUND', hostname: 'gw.example.test' },
        );
        const wrapper = Object.assign(new Error('wrapped ENOTFOUND outer'), {
            code: 'ENOTFOUND',
            cause: socket,
        });
        const err = new APICallError({
            message: 'Cannot connect to API: x',
            url: 'https://gw.example.test/v1',
            requestBodyValues: {},
            cause: wrapper,
            isRetryable: true,
        });
        const info = classifyLLMError(err);
        expect(info.friendlyMessage).toContain('ENOTFOUND gw.example.test');
        expect(info.friendlyMessage).not.toContain('secret');
        expect(info.friendlyMessage).not.toContain('outer');
    });
});

describe('classifyLLMError: Kody on #2700, second pass', () => {
    it("the connect message names the final attempt's failure, not an earlier one", () => {
        const earlier = Object.assign(
            new Error('getaddrinfo ENOTFOUND old.example'),
            {
                code: 'ENOTFOUND',
                hostname: 'old.example',
            },
        );
        const last = Object.assign(new Error('connect ECONNREFUSED'), {
            code: 'ECONNREFUSED',
            address: '203.0.113.9',
            port: 443,
        });
        const retry = {
            name: 'AI_RetryError',
            message: 'Failed after 2 attempts.',
            errors: [earlier, last],
            lastError: last,
        };
        const info = classifyLLMError(retry);
        expect(info.friendlyMessage).toContain('ECONNREFUSED 203.0.113.9:443');
        expect(info.friendlyMessage).not.toContain('old.example');
    });
});

describe('classifyLLMError: the address guard refusal is read from the error, not a body', () => {
    it('a 400 whose body quotes the refusal sentence keeps its status category', () => {
        const err = Object.assign(new Error('Bad Request'), {
            name: 'AI_APICallError',
            statusCode: 400,
            responseBody: JSON.stringify({
                error: {
                    message:
                        'messages[0]: the diff says BYOK base URL host "x" resolves to a private or reserved address; the call was not sent.',
                },
            }),
        });
        expect(classifyLLMError(err).category).toBe(
            LlmErrorCategory.REQUEST_REJECTED,
        );
    });

    it('a status-less failure whose BODY alone quotes the refusal sentence is not CONFIG_INVALID', () => {
        const err = Object.assign(new Error('upstream failed'), {
            responseBody:
                'the diff says BYOK base URL host "x" resolves to a private or reserved address; the call was not sent.',
        });
        expect(classifyLLMError(err).category).toBe(LlmErrorCategory.UNKNOWN);
    });

    it("a provider's 400 whose own message quotes the refusal sentence keeps its status category", () => {
        const err = Object.assign(
            new Error(
                'Invalid prompt: BYOK base URL host "x" resolves to a private or reserved address; the call was not sent.',
            ),
            { name: 'AI_APICallError', statusCode: 400 },
        );
        expect(classifyLLMError(err).category).toBe(
            LlmErrorCategory.REQUEST_REJECTED,
        );
    });

    it('a refusal carried under a status is still CONFIG_INVALID (never retried)', () => {
        const refusal = Object.assign(new Error('refused'), {
            name: 'GatewayAddressRefusedError',
            code: 'EBYOK_GATEWAY_ADDRESS',
        });
        const err = Object.assign(new Error('wrapped'), {
            statusCode: 503,
            cause: refusal,
        });
        expect(classifyLLMError(err).category).toBe(
            LlmErrorCategory.CONFIG_INVALID,
        );
    });

    it('a status-less failure whose cause carries the guard code is CONFIG_INVALID', () => {
        const refusal = Object.assign(new Error('refused'), {
            code: 'EBYOK_GATEWAY_ADDRESS',
        });
        const err = Object.assign(new TypeError('fetch failed'), {
            cause: refusal,
        });
        expect(classifyLLMError(err).category).toBe(
            LlmErrorCategory.CONFIG_INVALID,
        );
    });
});

describe('providerRetryDelayMs — a window named only in a header (#2130 QA of #2792)', () => {
    const headerOnly = (headers: Record<string, string>) =>
        new APICallError({
            message: 'Rate limit reached for requests',
            url: 'https://api.openai.com/v1/chat/completions',
            requestBodyValues: {},
            statusCode: 429,
            responseHeaders: headers,
            responseBody: JSON.stringify({
                error: { message: 'Rate limit reached for requests' },
            }),
        });

    it.each([
        ['retry-after in seconds', { 'retry-after': '6' }, 6_000],
        ['retry-after-ms', { 'retry-after-ms': '1500' }, 1_500],
        ['a zero: open now', { 'retry-after': '0' }, 0],
        ['past a minute: not a window', { 'retry-after': '3600' }, undefined],
        ['no number', { 'retry-after': 'soon' }, undefined],
    ])('%s', (_, headers, expected) => {
        expect(providerRetryDelayMs(headerOnly(headers))).toBe(expected);
    });

    it('an HTTP date', () => {
        const at = new Date(Date.now() + 10_000).toUTCString();
        const ms = providerRetryDelayMs(headerOnly({ 'retry-after': at }));
        expect(ms).toBeGreaterThan(8_000);
        expect(ms).toBeLessThanOrEqual(10_000);
    });

    it('the longest of a header and the body', () => {
        const err = headerOnly({ 'retry-after': '2' });
        (err as { responseBody?: string }).responseBody =
            'Please retry in 17.32s.';
        expect(providerRetryDelayMs(err)).toBe(17_320);
    });
});

describe('providerRetryDelayMs (#2130 QA)', () => {
    const google429 = (message: string, retryDelay?: string) =>
        new APICallError({
            message: 'You exceeded your current quota',
            url: 'https://generativelanguage.googleapis.com/v1beta/x',
            requestBodyValues: {},
            statusCode: 429,
            responseBody: JSON.stringify({
                error: {
                    message,
                    ...(retryDelay
                        ? {
                              details: [
                                  {
                                      '@type':
                                          'type.googleapis.com/google.rpc.RetryInfo',
                                      retryDelay,
                                  },
                              ],
                          }
                        : {}),
                },
            }),
        });

    it.each([
        [
            'RetryInfo',
            google429('Quota exceeded per minute.', '17.320s'),
            17_320,
        ],
        ['the body text', google429('Please retry in 4.86s.'), 4_860],
        ['minutes and seconds', google429('Please retry in 0m30s.'), 30_000],
        ['a whole minute', google429('Please retry in 1m.'), 60_000],
        [
            'the text when RetryInfo says zero',
            google429('Please retry in 0.3s.', '0s'),
            300,
        ],
        // #2803 review: Google rounds RetryInfo down to whole seconds, so a
        // wait on "17s" landed before a "17.32s" window opened.
        [
            'the longer of RetryInfo and the text',
            google429('Please retry in 17.32s.', '17s'),
            17_320,
        ],
        [
            'RetryInfo when it is the longer one',
            google429('Please retry in 4s.', '17s'),
            17_000,
        ],
        // A slot freeing within milliseconds: the window is open now, not
        // unnamed (an unnamed one sent the call to the fallback).
        ['a zero named alone', google429('Please retry in 0.00s.'), 0],
        [
            'a zero RetryInfo alone',
            google429('Quota exceeded per minute.', '0s'),
            0,
        ],
        ['the sub-second form', google429('Please retry in 594.65ms.'), 595],
        [
            'the message when only it reached us',
            Object.assign(
                new Error(
                    'Failed after 4 attempts. Last error: You exceeded your current quota, per minute. Please retry in 20s.',
                ),
                { statusCode: 429 },
            ),
            20_000,
        ],
    ])("reads the provider's window from %s", (_label, err, ms) => {
        expect(providerRetryDelayMs(err)).toBe(ms);
    });

    it.each([
        [
            'a delay past a minute (a daily cap)',
            google429('Please retry in 1m30s.'),
        ],
        ['a 429 that names no delay', google429('Too many requests')],
        [
            'an error that is not a rate limit',
            Object.assign(new Error('Please retry in 5s'), { statusCode: 500 }),
        ],
    ])('names no window for %s', (_label, err) => {
        expect(providerRetryDelayMs(err)).toBeUndefined();
    });

    // A plain 429, no quota wording: a rate limit by status alone, so only
    // the delay decides.
    const plain429 = (message: string) =>
        Object.assign(new Error(message), { statusCode: 429 });

    it.each([
        ['retry in 1 minute', 60_000],
        ['retry in 30 seconds', 30_000],
        ['retry in 45 secs', 45_000],
    ])('reads "%s" on a plain 429', (text, ms) => {
        expect(providerRetryDelayMs(plain429(`Slow down, ${text}.`))).toBe(ms);
    });

    it.each([
        ['names no delay', 'Too many requests'],
        ['asks for more than a minute', 'Too many requests, retry in 120s'],
    ])('a plain 429 that %s gets no window', (_label, message) => {
        expect(providerRetryDelayMs(plain429(message))).toBeUndefined();
    });

    it('reads a per-minute 429 written with minutes as a rate limit', () => {
        expect(
            classifyLLMError(
                google429(
                    'You exceeded your current quota, please check your plan and billing details. Please retry in 0m30s.',
                ),
            ).category,
        ).toBe(LlmErrorCategory.RATE_LIMIT);
    });
});

it('recognizes gateway errors reconstructed from agent results', () => {
    const error = Object.assign(new Error('route unavailable'), {
        name: 'KodusRouteUnavailable',
    });
    expect(classifyLLMError(error).category).toBe(
        LlmErrorCategory.GATEWAY_UNAVAILABLE,
    );
    expect(shouldFailoverToNextModel(error)).toBe(true);
});

it('classifies the deadline as transient without retrying the aborted slot', async () => {
    const { timeoutSignal } = await import('./llm-call');
    const signal = timeoutSignal(1);
    await new Promise<void>((resolve) =>
        signal.addEventListener('abort', () => resolve(), { once: true }),
    );
    expect(classifyLLMError(signal.reason).category).toBe(
        LlmErrorCategory.TRANSIENT,
    );
    expect(shouldFailoverToNextModel(signal.reason)).toBe(false);
});
