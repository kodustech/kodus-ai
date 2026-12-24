import { applyDecorators, UseGuards } from '@nestjs/common';
import { ApiTooManyRequestsResponse } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';

import { AuthRateLimitGuard } from './auth-rate-limit.guard';
import type { AuthRateLimitRule } from './auth-rate-limits';

/**
 * Limits a public auth route per client address (auth-rate-limits.ts holds
 * the rules). Past the limit the route answers 429 with Retry-After.
 */
export const AuthRateLimit = (rule: AuthRateLimitRule) =>
    applyDecorators(
        Throttle({ default: { limit: rule.limit, ttl: rule.ttlMs } }),
        UseGuards(AuthRateLimitGuard),
        ApiTooManyRequestsResponse({
            description: `More than ${rule.limit} requests from one address in ${rule.ttlMs / 1000}s. Retry after the Retry-After header's seconds.`,
        }),
    );
