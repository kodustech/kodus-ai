import type { IncomingMessage } from 'http';
import { ExecutionContext, Inject, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import {
    InjectThrottlerOptions,
    InjectThrottlerStorage,
    ThrottlerGuard,
    type ThrottlerModuleOptions,
    type ThrottlerStorage,
} from '@nestjs/throttler';

import {
    compileTrustedProxies,
    resolveClientAddress,
    type TrustProxy,
} from './client-ip';

export interface AuthRateLimitSettings {
    enabled: boolean;
    trust: TrustProxy;
}

export const AUTH_RATE_LIMIT_SETTINGS = Symbol('AUTH_RATE_LIMIT_SETTINGS');

export function authRateLimitSettings(
    env: NodeJS.ProcessEnv = process.env,
): AuthRateLimitSettings {
    return {
        enabled:
            env.API_AUTH_RATE_LIMIT_ENABLED?.trim().toLowerCase() !== 'false',
        trust: compileTrustedProxies(env.API_AUTH_RATE_LIMIT_TRUSTED_PROXIES),
    };
}

/**
 * ThrottlerGuard counted per client address (client-ip.ts) rather than
 * `req.ip`, whose `trust proxy` setting is one hop for the whole API.
 * Server-side calls from the web app are not counted: they would put every
 * user behind one web replica in one bucket.
 */
@Injectable()
export class AuthRateLimitGuard extends ThrottlerGuard {
    constructor(
        @InjectThrottlerOptions() options: ThrottlerModuleOptions,
        @InjectThrottlerStorage() storage: ThrottlerStorage,
        reflector: Reflector,
        @Inject(AUTH_RATE_LIMIT_SETTINGS)
        private readonly settings: AuthRateLimitSettings,
    ) {
        super(options, storage, reflector);
    }

    protected async shouldSkip(context: ExecutionContext): Promise<boolean> {
        if (!this.settings.enabled) return true;
        const { req } = this.getRequestResponse(context);
        return resolveClientAddress(req as IncomingMessage, this.settings.trust)
            .internal;
    }

    protected async getTracker(req: Record<string, any>): Promise<string> {
        return resolveClientAddress(req as IncomingMessage, this.settings.trust)
            .key;
    }
}
