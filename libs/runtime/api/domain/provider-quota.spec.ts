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
});
