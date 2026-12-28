import { createLogger } from '@libs/core/log/logger';
import { Injectable } from '@nestjs/common';

import { CacheService } from '@libs/core/cache/cache.service';
import type { LlmErrorCategory } from '@libs/llm/error-classifier';
import { BYOKProvider } from '@libs/llm/model-providers';
import { NotificationEvent } from '../domain/catalog/events';
import { NotificationRateLimiter } from './notification-rate-limiter.service';
import { NotificationService } from './notification.service';

/**
 * Rolling-window threshold for BYOK LLM errors before we notify the
 * organization's owners. Tuned to absorb transient blips while still
 * firing on genuine sustained failure (e.g. a revoked key, a quota
 * exhaustion, a misconfigured model).
 */
export const BYOK_ERROR_THRESHOLD = 5;
export const BYOK_ERROR_WINDOW_MS = 15 * 60 * 1000;
export const BYOK_ERROR_COOLDOWN_SECONDS = 60 * 60;

interface ByokErrorEntry {
    ts: number;
}

// Provider text can echo a prompt or credentials. Owners get the classified
// reason and HTTP status, even when the caller supplied an unfiltered body.
const summaries: Record<LlmErrorCategory, string> = {
    AUTH_INVALID: 'Authentication failed',
    QUOTA_EXCEEDED: 'Quota exceeded',
    RATE_LIMIT: 'Rate limit exceeded',
    MODEL_NOT_FOUND: 'Model not found',
    MODEL_ACCESS_DENIED: 'Model access denied',
    CONTEXT_OVERFLOW: 'Context window exceeded',
    TRANSIENT: 'Temporary provider failure',
    REQUEST_REJECTED: 'Model request rejected',
    CONFIG_INVALID: 'Invalid model configuration',
    GATEWAY_UNAVAILABLE: 'Gateway unavailable',
    UNKNOWN: 'Model request failed',
};

@Injectable()
export class ByokErrorCounter {
    private readonly logger = createLogger(ByokErrorCounter.name);

    // The cache is process-local. Serialize its read-modify-write and
    // cooldown decision per org, without holding up notification delivery.
    private readonly updates = new Map<string, Promise<void>>();

    constructor(
        private readonly cache: CacheService,
        private readonly notifications: NotificationService,
        private readonly rateLimiter: NotificationRateLimiter,
    ) {}

    /**
     * Records a BYOK LLM error against the organization's rolling
     * window. When the count crosses the threshold and the per-org
     * cooldown is clear, emits `byok.llm_errors_threshold` to OWNER and
     * resets the bucket. Always resolves — never throws into the LLM
     * call site.
     */
    async record(input: {
        organizationId?: string;
        provider: string;
        errorMessage: string;
        /** `LlmErrorCategory` of this error, when it was classified. */
        category?: string;
        httpStatus?: number;
        /** The classifier found a routing refusal, not a missing model. */
        routingRefusal?: boolean;
    }): Promise<void> {
        const { organizationId } = input;
        // Internal-fallback errors (no org context) are operator concern,
        // not customer concern.
        if (!organizationId) return;
        const provider =
            Object.values(BYOKProvider).find((p) => p === input.provider) ??
            'unknown';

        try {
            const now = Date.now();
            const pruned = await this.updateWindow(organizationId, now);
            if (!pruned) return;
            const windowStart = new Date(pruned[0]!.ts).toISOString();
            const windowEnd = new Date(now).toISOString();
            const category =
                typeof input.category === 'string' &&
                Object.hasOwn(summaries, input.category)
                    ? (input.category as LlmErrorCategory)
                    : undefined;
            const routingRefusal =
                typeof input.routingRefusal === 'boolean'
                    ? input.routingRefusal
                    : undefined;

            await this.notifications.emit({
                event: NotificationEvent.BYOK_LLM_ERRORS_THRESHOLD,
                organizationId,
                payload: {
                    provider,
                    errorCount: pruned.length,
                    windowStart,
                    windowEnd,
                    sampleError:
                        routingRefusal && category === 'MODEL_NOT_FOUND'
                            ? 'No allowed route for this model'
                            : summaries[category ?? 'UNKNOWN'],
                    category,
                    httpStatus: Number.isInteger(input.httpStatus)
                        ? input.httpStatus
                        : undefined,
                    routingRefusal,
                },
            });
        } catch {
            this.logger.error({
                message:
                    'BYOK error counter failed — swallowing so LLM call site is unaffected',
                context: ByokErrorCounter.name,
                metadata: { organizationId, provider },
            });
        }
    }

    private async updateWindow(organizationId: string, now: number) {
        const previous = this.updates.get(organizationId);
        const { promise, resolve } = Promise.withResolvers<void>();
        this.updates.set(organizationId, promise);
        try {
            if (previous) await previous;
            const key = `byok:errors:${organizationId}`;
            const cutoff = now - BYOK_ERROR_WINDOW_MS;

            const existing =
                (await this.cache.getFromCache<ByokErrorEntry[]>(key)) ?? [];
            // Strip free-form fields from entries written by older workers.
            const pruned = existing
                .filter(({ ts }) => Number.isFinite(ts) && ts > cutoff)
                .map(({ ts }) => ({ ts }));
            pruned.push({ ts: now });

            if (pruned.length < BYOK_ERROR_THRESHOLD) {
                await this.cache.addToCache(key, pruned, BYOK_ERROR_WINDOW_MS);
                return;
            }

            // Clear the bucket regardless of whether we end up emitting,
            // so we don't re-trip on every subsequent error during the
            // cooldown.
            await this.cache.removeFromCache(key);

            const cooldownKey = `byok:errors:cooldown:${organizationId}`;
            const allowed = await this.rateLimiter.shouldEmit(
                cooldownKey,
                BYOK_ERROR_COOLDOWN_SECONDS,
            );
            return allowed ? pruned : undefined;
        } finally {
            if (this.updates.get(organizationId) === promise)
                this.updates.delete(organizationId);
            resolve();
        }
    }
}
