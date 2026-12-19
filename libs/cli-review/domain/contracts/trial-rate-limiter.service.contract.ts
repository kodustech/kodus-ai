export const TRIAL_RATE_LIMITER_SERVICE_TOKEN = Symbol.for(
    'TrialRateLimiterService',
);

export interface RateLimitResult {
    allowed: boolean;
    remaining: number;
    resetAt?: Date;
    /**
     * Why a request is not allowed: the caller's own quota, or the ceiling
     * every anonymous caller shares (capacity), which no quota left fixes.
     */
    reason?: 'quota' | 'capacity';
    /**
     * The ceiling window the allowed request took its slot in. Pass it to
     * releaseGlobalSlot, which gives the slot back to that window only.
     */
    ceilingWindow?: number;
}

/**
 * Rate limiting for trial (unauthenticated) CLI reviews, keyed by a
 * device fingerprint. Implemented by the cache-backed
 * TrialRateLimiterService in the infrastructure layer; consumers inject
 * via TRIAL_RATE_LIMITER_SERVICE_TOKEN and depend on this interface, not
 * the concrete class.
 */
export interface ITrialRateLimiterService {
    checkRateLimit(fingerprint: string): Promise<RateLimitResult>;
    getRateLimitStatus(fingerprint: string): Promise<RateLimitResult>;
    /**
     * Gives back the ceiling slot of a request that ended before any cost,
     * if the window it was taken in is still the current one.
     */
    releaseGlobalSlot(ceilingWindow?: number): void;
}
