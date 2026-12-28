import { PROVIDER_QUOTA_MIN_RESET_MS, providerQuotaExhaustion } from './provider-quota';

const NOW = new Date('2026-12-01T12:00:00Z');
const nowSeconds = Math.floor(NOW.getTime() / 1000);

const failure = (status: number, body: unknown, message = 'Too Many Requests') => ({ message, statusCode: status, responseBody: typeof body === 'string' ? body : JSON.stringify(body) });
const quotaBody = (over: Record<string, unknown> = {}) => ({
    error: { type: 'usage_limit_reached', message: 'The usage limit has been reached', plan_type: 'plus', resets_at: nowSeconds + 164_000, limit_window_minutes: 10_080, resets_in_seconds: 164_000, ...over },
});

describe('providerQuotaExhaustion', () => {
    it('recognizes a usage-limit 429 and says when it resets', () => {
        expect(providerQuotaExhaustion(failure(429, quotaBody()), NOW)).toEqual({ resetsAt: new Date((nowSeconds + 164_000) * 1000).toISOString() });
    });

    it('reads the failure through the retry error and the cause the AI SDK wraps it in', () => {
        const wrapped = Object.assign(new Error('Failed after 3 attempts'), { lastError: failure(429, quotaBody()) });
        expect(providerQuotaExhaustion({ cause: wrapped }, NOW)?.resetsAt).toBeDefined();
    });

    it('reads a runner trace detail the same way', () => {
        expect(providerQuotaExhaustion({ message: 'Too Many Requests', status: 429, responseBody: JSON.stringify(quotaBody()) }, NOW)?.resetsAt).toBeDefined();
    });

    it('uses resets_in_seconds when the body has no resets_at', () => {
        const body = quotaBody({ resets_at: undefined, resets_in_seconds: 7_200 });
        expect(providerQuotaExhaustion(failure(429, body), NOW)).toEqual({ resetsAt: new Date(NOW.getTime() + 7_200_000).toISOString() });
    });

    it('recognizes insufficient_quota, which names no reset', () => {
        expect(providerQuotaExhaustion(failure(429, { error: { type: 'insufficient_quota', code: 'insufficient_quota' } }), NOW)).toEqual({});
    });

    it('treats an unnamed 429 whose reset is far away as a quota', () => {
        expect(providerQuotaExhaustion(failure(429, { error: { type: 'rate_limit', resets_in_seconds: PROVIDER_QUOTA_MIN_RESET_MS / 1000 + 60 } }), NOW)?.resetsAt).toBeDefined();
    });

    it('falls back to the provider sentence when the body is not JSON', () => {
        expect(providerQuotaExhaustion(failure(429, 'The usage limit has been reached'), NOW)).toEqual({});
    });

    it('leaves a transient rate limit with no reset to the retry path', () => {
        expect(providerQuotaExhaustion(failure(429, { error: { type: 'rate_limit_error', message: 'Slow down' } }), NOW)).toBeUndefined();
    });

    it('leaves a rate limit that resets within minutes to the retry path, even when it names a usage limit', () => {
        expect(providerQuotaExhaustion(failure(429, quotaBody({ resets_at: nowSeconds + 120, resets_in_seconds: 120 })), NOW)).toBeUndefined();
    });

    it('does not read an overload as a quota', () => {
        expect(providerQuotaExhaustion(failure(503, quotaBody()), NOW)).toBeUndefined();
    });

    describe('a reset that is not a usable time', () => {
        it('treats a reset beyond any sane horizon as an unknown reset, never throwing', () => {
            const body = quotaBody({ resets_at: 1e13, resets_in_seconds: 1e13 });
            expect(() => providerQuotaExhaustion(failure(429, body), NOW)).not.toThrow();
            expect(providerQuotaExhaustion(failure(429, body), NOW)).toEqual({});
            expect(providerQuotaExhaustion(failure(429, quotaBody({ resets_at: undefined, resets_in_seconds: 1e13 })), NOW)).toEqual({});
        });

        it('does not call an unnamed 429 a quota on a reset it cannot read', () => {
            expect(providerQuotaExhaustion(failure(429, { error: { type: 'rate_limit', resets_in_seconds: 1e13 } }), NOW)).toBeUndefined();
        });
    });

    describe('a spent quota in the shapes other providers word it', () => {
        it('recognizes the Anthropic organization usage cap, a rate_limit_error that names a date', () => {
            const body = { type: 'error', error: { type: 'rate_limit_error', message: 'You have reached your specified API usage limits. You will regain access on 2027-01-01 at 00:00 UTC.' } };
            expect(providerQuotaExhaustion(failure(429, body), NOW)).toEqual({});
        });

        it('recognizes a Gemini daily quota (RESOURCE_EXHAUSTED, numeric code, a per-day quota id)', () => {
            const body = { error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'You exceeded your current quota, please check your plan and billing details.', details: [{ violations: [{ quotaId: 'GenerateRequestsPerDayPerProjectPerModel-FreeTier' }] }] } };
            expect(providerQuotaExhaustion(failure(429, body), NOW)).toEqual({});
        });

        it('recognizes a spent balance answered as a 400 or a 402', () => {
            const anthropic = { type: 'error', error: { type: 'invalid_request_error', message: 'Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.' } };
            expect(providerQuotaExhaustion(failure(400, anthropic, 'Bad Request'), NOW)).toEqual({});
            expect(providerQuotaExhaustion(failure(402, { error: { message: 'Insufficient balance. Please recharge.' } }, 'Payment Required'), NOW)).toEqual({});
            expect(providerQuotaExhaustion(failure(400, { error: { message: 'Budget has been exceeded! Current cost: 10, Max budget: 5', type: 'budget_exceeded' } }, 'Bad Request'), NOW)).toEqual({});
        });

        it('leaves a plain 400 to the failure path', () => {
            expect(providerQuotaExhaustion(failure(400, { error: { type: 'invalid_request_error', message: 'max_tokens is too large' } }, 'Bad Request'), NOW)).toBeUndefined();
        });
    });

    describe('a per-minute limit is not a spent quota', () => {
        it('leaves a Google per-minute quota id to the retry path, in a body or in the message alone', () => {
            const body = { error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'You exceeded your current quota, please check your plan and billing details.', details: [{ violations: [{ quotaId: 'GenerateContentInputTokensPerModelPerMinute-FreeTier' }] }] } };
            expect(providerQuotaExhaustion(failure(429, body), NOW)).toBeUndefined();
            expect(providerQuotaExhaustion(failure(429, 'You exceeded your current quota. Quota exceeded for metric: GenerateRequestsPerMinutePerProjectPerModel'), NOW)).toBeUndefined();
        });

        it('does not count a bare "exceeded your current quota" with no spent-balance or period signal', () => {
            expect(providerQuotaExhaustion(failure(429, 'You exceeded your current quota, please check your plan and billing details.'), NOW)).toBeUndefined();
        });

        it('does not count quota_exceeded without a reset when it names a per-minute window', () => {
            expect(providerQuotaExhaustion(failure(429, { error: { type: 'quota_exceeded', message: 'Requests per minute limit exceeded' } }), NOW)).toBeUndefined();
            expect(providerQuotaExhaustion(failure(429, { error: { code: 'quota_exceeded', message: 'Too many tokens per_minute' } }), NOW)).toBeUndefined();
        });
    });
});
