import { Injectable } from '@nestjs/common';
import { createLogger } from '@libs/core/log/logger';
import { CacheService } from '@libs/core/cache/cache.service';
import {
    ITrialRateLimiterService,
    RateLimitResult,
} from '@libs/cli-review/domain/contracts/trial-rate-limiter.service.contract';

// Re-export so existing importers of the result type from this module
// keep working after it moved to the domain contract.
export type { RateLimitResult };

/**
 * Service for rate limiting trial CLI reviews.
 *
 * The caller picks the fingerprint, so the per-fingerprint limit only keeps an
 * honest client to its quota. Every anonymous review also counts toward an
 * hourly ceiling per API process, which bounds what the anonymous endpoints
 * can spend however many fingerprints (or source IPs) a caller uses.
 */
@Injectable()
export class TrialRateLimiterService implements ITrialRateLimiterService {
    private readonly logger = createLogger(TrialRateLimiterService.name);
    private readonly RATE_LIMIT = 2; // 2 requests per window (trial users)
    private readonly WINDOW_MS = 60 * 60 * 1000; // 1 hour
    private readonly FALLBACK_LIMIT = 1; // More restrictive limit when cache fails
    // Anonymous reviews this API process accepts per window, across every
    // fingerprint. A plain field, not the cache: the check and the increment
    // run with no await between them, so concurrent requests cannot both take
    // the last slot, and the count is the same whether the cache works or not
    // (the cache is in-process too, and may evict entries).
    static readonly GLOBAL_LIMIT = 300;
    private globalWindow: { start: number; count: number } = {
        start: 0,
        count: 0,
    };

    // In-memory fallback for when cache fails
    private fallbackStore: Map<string, number[]> = new Map();
    private lastCleanup: number = Date.now();
    private readonly CLEANUP_INTERVAL = 5 * 60 * 1000; // Cleanup every 5 minutes

    constructor(private readonly cacheService: CacheService) {}

    async checkRateLimit(fingerprint: string): Promise<RateLimitResult> {
        const key = `cli:trial:ratelimit:${fingerprint}`;
        const now = Date.now();
        const windowStart = now - this.WINDOW_MS;
        let slotWindow: number | undefined;

        try {
            // Get current request timestamps
            const timestampsData = await this.cacheService.getFromCache<{
                timestamps: number[];
            }>(key);

            let timestamps = timestampsData?.timestamps || [];

            // Filter out old timestamps outside the window
            timestamps = timestamps.filter((ts) => ts > windowStart);

            // The ceiling is decided before this request is written down, so a
            // request it turns away does not use up the fingerprint's quota.
            if (timestamps.length < this.RATE_LIMIT) {
                slotWindow = this.takeGlobalSlot(now);
                if (slotWindow === undefined) return this.globalLimitReached();
            }

            // Add current request
            timestamps.push(now);

            // Store updated timestamps
            await this.cacheService.addToCache(
                key,
                { timestamps },
                this.WINDOW_MS,
            );

            const count = timestamps.length;
            const allowed = count <= this.RATE_LIMIT;
            const remaining = Math.max(0, this.RATE_LIMIT - count);

            // Calculate reset time (oldest timestamp + window duration)
            const oldestTimestamp = timestamps[0];
            const resetAt = oldestTimestamp
                ? new Date(oldestTimestamp + this.WINDOW_MS)
                : new Date(now + this.WINDOW_MS);

            if (!allowed) {
                this.logger.warn({
                    message: 'Rate limit exceeded for trial user',
                    context: TrialRateLimiterService.name,
                    metadata: {
                        fingerprint,
                        count,
                        limit: this.RATE_LIMIT,
                        resetAt: resetAt.toISOString(),
                    },
                });
            }

            return {
                allowed,
                remaining,
                resetAt,
                ...(allowed
                    ? { ceilingWindow: slotWindow }
                    : { reason: 'quota' as const }),
            };
        } catch (error) {
            this.logger.error({
                message: 'Cache error, using in-memory fallback',
                error,
                context: TrialRateLimiterService.name,
                metadata: { fingerprint },
            });

            // Use in-memory fallback with more restrictive limit. A slot
            // already taken above is not taken twice.
            return this.checkRateLimitFallback(fingerprint, slotWindow);
        }
    }

    /**
     * In-memory fallback rate limiter with more restrictive limits
     * Used when cache is unavailable
     */
    private checkRateLimitFallback(
        fingerprint: string,
        slotWindow?: number,
    ): RateLimitResult {
        const now = Date.now();
        const windowStart = now - this.WINDOW_MS;

        // Periodic cleanup to prevent memory leak
        if (now - this.lastCleanup > this.CLEANUP_INTERVAL) {
            this.cleanupFallbackStore(windowStart);
            this.lastCleanup = now;
        }

        // Get or create timestamps array
        let timestamps = this.fallbackStore.get(fingerprint) || [];

        // Filter out old timestamps
        timestamps = timestamps.filter((ts) => ts > windowStart);

        if (timestamps.length < this.FALLBACK_LIMIT) {
            slotWindow ??= this.takeGlobalSlot(now);
            if (slotWindow === undefined) return this.globalLimitReached();
        } else if (slotWindow !== undefined) {
            // Turned away here after the cache path took a slot for it.
            this.releaseGlobalSlot(slotWindow);
            slotWindow = undefined;
        }

        // Add current request
        timestamps.push(now);
        this.fallbackStore.set(fingerprint, timestamps);

        const count = timestamps.length;
        const allowed = count <= this.FALLBACK_LIMIT;
        const remaining = Math.max(0, this.FALLBACK_LIMIT - count);

        const oldestTimestamp = timestamps[0];
        const resetAt = oldestTimestamp
            ? new Date(oldestTimestamp + this.WINDOW_MS)
            : new Date(now + this.WINDOW_MS);

        if (!allowed) {
            this.logger.warn({
                message: 'Fallback rate limit exceeded',
                context: TrialRateLimiterService.name,
                metadata: {
                    fingerprint,
                    count,
                    limit: this.FALLBACK_LIMIT,
                },
            });
        }

        return {
            allowed,
            remaining,
            resetAt,
            ...(allowed
                ? { ceilingWindow: slotWindow }
                : { reason: 'quota' as const }),
        };
    }

    /**
     * Counts one anonymous review toward the shared ceiling and returns the
     * window it counted in, or undefined once the current window is full. A
     * fixed window: the counter starts over when it expires. Synchronous on
     * purpose (see globalWindow).
     */
    private takeGlobalSlot(now: number): number | undefined {
        if (now - this.globalWindow.start >= this.WINDOW_MS) {
            this.globalWindow = { start: now, count: 0 };
        }
        if (this.globalWindow.count >= TrialRateLimiterService.GLOBAL_LIMIT) {
            return undefined;
        }
        this.globalWindow.count += 1;
        return this.globalWindow.start;
    }

    /**
     * Gives back the slot of a request that ended before it cost anything
     * (an unparseable or unreachable PR URL), so such requests cannot fill
     * the ceiling for everyone else. A slot taken in a window that has
     * since ended is not given back: the current window never paid for it.
     */
    releaseGlobalSlot(ceilingWindow?: number): void {
        if (ceilingWindow !== this.globalWindow.start) return;
        if (this.globalWindow.count > 0) this.globalWindow.count -= 1;
    }

    private ceilingFull(now: number): boolean {
        return (
            now - this.globalWindow.start < this.WINDOW_MS &&
            this.globalWindow.count >= TrialRateLimiterService.GLOBAL_LIMIT
        );
    }

    private globalLimitReached(): RateLimitResult {
        this.logger.warn({
            message: 'Anonymous review ceiling reached',
            context: TrialRateLimiterService.name,
            metadata: { limit: TrialRateLimiterService.GLOBAL_LIMIT },
        });
        return {
            allowed: false,
            remaining: 0,
            resetAt: new Date(this.globalWindow.start + this.WINDOW_MS),
            reason: 'capacity',
        };
    }

    /**
     * Cleanup old entries from fallback store
     */
    private cleanupFallbackStore(windowStart: number): void {
        for (const [fingerprint, timestamps] of this.fallbackStore.entries()) {
            const validTimestamps = timestamps.filter((ts) => ts > windowStart);
            if (validTimestamps.length === 0) {
                this.fallbackStore.delete(fingerprint);
            } else {
                this.fallbackStore.set(fingerprint, validTimestamps);
            }
        }
    }

    /**
     * Get current rate limit status without incrementing
     */
    async getRateLimitStatus(fingerprint: string): Promise<RateLimitResult> {
        const key = `cli:trial:ratelimit:${fingerprint}`;
        const now = Date.now();
        const windowStart = now - this.WINDOW_MS;

        try {
            const timestampsData = await this.cacheService.getFromCache<{
                timestamps: number[];
            }>(key);

            let timestamps = timestampsData?.timestamps || [];
            timestamps = timestamps.filter((ts) => ts > windowStart);

            const count = timestamps.length;
            const remaining = Math.max(0, this.RATE_LIMIT - count);

            if (remaining > 0 && this.ceilingFull(now)) {
                // The quota is left but no review would run before the
                // ceiling's window ends.
                return {
                    allowed: false,
                    remaining,
                    resetAt: new Date(this.globalWindow.start + this.WINDOW_MS),
                    reason: 'capacity',
                };
            }

            const allowed = count < this.RATE_LIMIT;
            const oldestTimestamp = timestamps[0];
            const resetAt = oldestTimestamp
                ? new Date(oldestTimestamp + this.WINDOW_MS)
                : undefined;

            return {
                allowed,
                remaining,
                resetAt,
                ...(allowed ? {} : { reason: 'quota' as const }),
            };
        } catch (error) {
            this.logger.error({
                message: 'Error getting rate limit status',
                error,
                context: TrialRateLimiterService.name,
                metadata: { fingerprint },
            });

            if (this.ceilingFull(now)) {
                return {
                    allowed: false,
                    remaining: this.RATE_LIMIT,
                    resetAt: new Date(this.globalWindow.start + this.WINDOW_MS),
                    reason: 'capacity',
                };
            }
            return {
                allowed: true,
                remaining: this.RATE_LIMIT,
            };
        }
    }
}
