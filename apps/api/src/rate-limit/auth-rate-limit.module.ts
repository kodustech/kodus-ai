import { Module } from '@nestjs/common';
import { ThrottlerModule } from '@nestjs/throttler';

import {
    AUTH_RATE_LIMIT_SETTINGS,
    AuthRateLimitGuard,
    authRateLimitSettings,
} from './auth-rate-limit.guard';
import { PostgresThrottlerStorage } from './postgres-throttler.storage';

@Module({
    providers: [PostgresThrottlerStorage],
    exports: [PostgresThrottlerStorage],
})
class AuthRateLimitStorageModule {}

/**
 * Rate limit for the public auth routes (`@AuthRateLimit`). Nothing is
 * limited unless a route asks: there is no global guard.
 */
@Module({
    imports: [
        ThrottlerModule.forRootAsync({
            imports: [AuthRateLimitStorageModule],
            inject: [PostgresThrottlerStorage],
            useFactory: (storage: PostgresThrottlerStorage) => ({
                // Every route sets its own rule; this only names the throttler.
                throttlers: [{ name: 'default', limit: 30, ttl: 60_000 }],
                storage,
            }),
        }),
    ],
    providers: [
        {
            provide: AUTH_RATE_LIMIT_SETTINGS,
            useFactory: () => authRateLimitSettings(),
        },
        AuthRateLimitGuard,
    ],
    exports: [AUTH_RATE_LIMIT_SETTINGS, AuthRateLimitGuard],
})
export class AuthRateLimitModule {}
