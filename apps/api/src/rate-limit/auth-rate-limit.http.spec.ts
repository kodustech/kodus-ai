import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { ThrottlerStorageService } from '@nestjs/throttler';
import request from 'supertest';

import { SSOCheckUseCase } from '@libs/ee/sso/use-cases/sso-check.use-case';
import { SSOLoginUseCase } from '@libs/ee/sso/use-cases/sso-login.use-case';
import { SSOTestSessionService } from '@libs/ee/sso/services/sso-test-session.service';
import { ConfirmEmailUseCase } from '@libs/identity/application/use-cases/auth/confirm-email.use-case';
import { ForgotPasswordUseCase } from '@libs/identity/application/use-cases/auth/forgotPasswordUseCase';
import { LoginUseCase } from '@libs/identity/application/use-cases/auth/login.use-case';
import { LogoutUseCase } from '@libs/identity/application/use-cases/auth/logout.use-case';
import { OAuthLoginUseCase } from '@libs/identity/application/use-cases/auth/oauth-login.use-case';
import { RefreshTokenUseCase } from '@libs/identity/application/use-cases/auth/refresh-toke.use-case';
import { ResendEmailUseCase } from '@libs/identity/application/use-cases/auth/resend-email.use-case';
import { ResetPasswordUseCase } from '@libs/identity/application/use-cases/auth/resetPasswordUseCase';
import { SignUpUseCase } from '@libs/identity/application/use-cases/auth/signup.use-case';

import { AuthController } from '../controllers/auth.controller';
import {
    AUTH_RATE_LIMIT_SETTINGS,
    authRateLimitSettings,
} from './auth-rate-limit.guard';
import { AuthRateLimitModule } from './auth-rate-limit.module';
import { AUTH_RATE_LIMITS } from './auth-rate-limits';
import { PostgresThrottlerStorage } from './postgres-throttler.storage';

const USE_CASES = [
    LoginUseCase,
    RefreshTokenUseCase,
    LogoutUseCase,
    SignUpUseCase,
    OAuthLoginUseCase,
    ForgotPasswordUseCase,
    ResetPasswordUseCase,
    ConfirmEmailUseCase,
    ResendEmailUseCase,
    SSOLoginUseCase,
    SSOCheckUseCase,
    SSOTestSessionService,
];

const ROUTES = [
    ['/auth/login', AUTH_RATE_LIMITS.login],
    ['/auth/refresh', AUTH_RATE_LIMITS.refresh],
    ['/auth/signUp', AUTH_RATE_LIMITS.signUp],
    ['/auth/forgot-password', AUTH_RATE_LIMITS.forgotPassword],
    ['/auth/reset-password', AUTH_RATE_LIMITS.resetPassword],
    ['/auth/resend-email', AUTH_RATE_LIMITS.resendEmail],
] as const;

/** What the web app's proxy forwards: the client's own entry, then the ALB's. */
const viaWebProxy = (client: string, written = '198.51.100.1') =>
    `${written}, ${client}`;

describe('auth rate limit over HTTP', () => {
    let app: INestApplication;

    const start = async (env: NodeJS.ProcessEnv = {}) => {
        const moduleRef = await Test.createTestingModule({
            imports: [AuthRateLimitModule],
            controllers: [AuthController],
            providers: USE_CASES.map((useCase) => ({
                provide: useCase,
                useValue: { execute: jest.fn().mockResolvedValue({}) },
            })),
        })
            // Same guard and module; counts in memory instead of Postgres.
            .overrideProvider(PostgresThrottlerStorage)
            .useValue(new ThrottlerStorageService())
            .overrideProvider(AUTH_RATE_LIMIT_SETTINGS)
            .useValue(authRateLimitSettings(env))
            .compile();
        app = moduleRef.createNestApplication();
        await app.init();
    };

    const post = (path: string, forwardedFor?: string) => {
        const call = request(app.getHttpServer()).post(path).send({});
        return forwardedFor ? call.set('X-Forwarded-For', forwardedFor) : call;
    };

    afterEach(async () => {
        await app?.close();
    });

    it.each(ROUTES)(
        '%s answers 429 with Retry-After past its limit',
        async (path, rule) => {
            await start();
            for (let i = 0; i < rule.limit; i++) {
                await post(path, viaWebProxy('203.0.113.9')).expect(201);
            }

            const refused = await post(path, viaWebProxy('203.0.113.9'));
            expect(refused.status).toBe(429);
            expect(Number(refused.headers['retry-after'])).toBeGreaterThan(0);
            expect(Number(refused.headers['retry-after'])).toBeLessThanOrEqual(
                rule.ttlMs / 1000,
            );
        },
    );

    it('counts the client behind the web proxy, not the proxy', async () => {
        await start();
        const { limit } = AUTH_RATE_LIMITS.login;
        for (let i = 0; i < limit; i++) {
            await post('/auth/login', viaWebProxy('203.0.113.9')).expect(201);
        }

        // Rewriting its own X-Forwarded-For entry does not reset the count.
        await post(
            '/auth/login',
            viaWebProxy('203.0.113.9', '192.0.2.77'),
        ).expect(429);
        // Another client behind the same proxy has its own.
        await post('/auth/login', viaWebProxy('203.0.113.10')).expect(201);
        // And each route its own.
        await post('/auth/forgot-password', viaWebProxy('203.0.113.9')).expect(
            201,
        );
    });

    it('does not count server-side calls from the web app', async () => {
        await start();
        for (let i = 0; i <= AUTH_RATE_LIMITS.refresh.limit; i++) {
            await post('/auth/refresh').expect(201);
        }
    });

    it('a client that is not a trusted hop cannot rotate X-Forwarded-For', async () => {
        // The test client connects from loopback; trust only 10/8, so it is
        // a direct client and its header is ignored.
        await start({ API_AUTH_RATE_LIMIT_TRUSTED_PROXIES: '10.0.0.0/8' });
        const { limit } = AUTH_RATE_LIMITS.login;
        for (let i = 0; i < limit; i++) {
            await post('/auth/login', `203.0.113.${i}`).expect(201);
        }
        await post('/auth/login', '203.0.113.250').expect(429);
    });

    it('API_AUTH_RATE_LIMIT_ENABLED=false turns it off', async () => {
        await start({ API_AUTH_RATE_LIMIT_ENABLED: 'false' });
        for (let i = 0; i <= AUTH_RATE_LIMITS.forgotPassword.limit; i++) {
            await post(
                '/auth/forgot-password',
                viaWebProxy('203.0.113.9'),
            ).expect(201);
        }
    });
});
