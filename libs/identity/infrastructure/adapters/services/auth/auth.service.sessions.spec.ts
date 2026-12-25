import { UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';

import { STATUS } from '@libs/core/infrastructure/config/types/database/status.type';
import { sessionMatchesUser } from '@libs/identity/domain/auth/session-claims';
import { passwordStamp } from './email-link-token';

import { AuthService } from './auth.service';

jest.mock('@libs/core/log/logger', () => ({
    createLogger: () => ({
        log: jest.fn(),
        debug: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
    }),
}));

describe('AuthService sessions', () => {
    const secret = 'test-secret';
    const jwt = new JwtService();

    const makeService = (password = 'stored-hash') => {
        const user = {
            uuid: 'user-1',
            email: 'dev@acme.dev',
            role: 'owner',
            status: STATUS.PENDING_EMAIL,
            password,
            organization: { uuid: 'org-1' },
        };
        const authRepository = {
            saveRefreshToken: jest.fn().mockResolvedValue(undefined),
            revokeAllForUser: jest.fn().mockResolvedValue(undefined),
        };
        const userRepository = {
            getLoginData: jest.fn(async () => user),
            findOne: jest.fn(async () => user),
        };
        const service = new AuthService(
            {
                get: () => ({
                    secret,
                    refreshSecret: 'refresh-secret',
                    expiresIn: '15m',
                    refreshExpiresIn: '7d',
                }),
            } as any,
            jwt,
            authRepository as any,
            userRepository as any,
            { findOne: async () => null } as any,
        );
        return { service, user, authRepository };
    };

    describe('password change', () => {
        it('ends every session of the user', async () => {
            const { service, authRepository } = makeService();

            await service.revokeSessions('user-1');

            expect(authRepository.revokeAllForUser).toHaveBeenCalledWith(
                'user-1',
            );
        });
    });

    describe('a session to act for a member in chat', () => {
        it('is one the API takes as theirs, for 15 minutes', async () => {
            const { service, user } = makeService();
            user.status = STATUS.ACTIVE;

            const token = await service.createMemberSession('user-1', 'org-1');

            const payload = jwt.verify(token, { secret });
            expect(sessionMatchesUser(payload, user, secret)).toBe(true);
            expect(payload.exp - payload.iat).toBe(15 * 60);
        });

        it('is refused to an account that is not an active one of the organization', async () => {
            const { service, user } = makeService();
            await expect(
                service.createMemberSession('user-1', 'org-1'),
            ).resolves.toBeNull();

            user.status = STATUS.ACTIVE;
            await expect(
                service.createMemberSession('user-1', 'org-2'),
            ).resolves.toBeNull();

            user.status = STATUS.REMOVED;
            await expect(
                service.createMemberSession('user-1', 'org-1'),
            ).resolves.toBeNull();
        });
    });

    describe('session refresh', () => {
        const withStoredRefresh = (service: AuthService) => {
            (service as any).authRepository.findRefreshToken = jest
                .fn()
                .mockResolvedValue({
                    used: false,
                    authProvider: 'credentials',
                    authDetails: {},
                });
            (service as any).authRepository.spendRefreshToken = jest
                .fn()
                .mockResolvedValue(true);
        };

        it('renews a session opened with the current password', async () => {
            const { service, user } = makeService();
            withStoredRefresh(service);
            const { refreshToken } = await service.login(
                user as any,
                'credentials' as any,
            );

            await expect(service.refreshToken(refreshToken)).resolves.toEqual(
                expect.objectContaining({ accessToken: expect.any(String) }),
            );
        });

        it('does not renew a session opened before the password changed', async () => {
            const { service, user } = makeService();
            withStoredRefresh(service);
            const { refreshToken } = await service.login(
                user as any,
                'credentials' as any,
            );
            user.password = 'new-hash';

            await expect(service.refreshToken(refreshToken)).rejects.toThrow(
                UnauthorizedException,
            );
        });
    });

    describe('a refresh token that comes back after it was spent', () => {
        const spent = (service: AuthService, agoMs: number | undefined) => {
            const revokeAllForUser = jest.fn().mockResolvedValue(undefined);
            (service as any).authRepository.findRefreshToken = jest
                .fn()
                .mockResolvedValue({
                    uuid: 'row-1',
                    used: true,
                    rotatedAt:
                        agoMs === undefined
                            ? null
                            : new Date(Date.now() - agoMs),
                    authProvider: 'credentials',
                    authDetails: {},
                });
            (service as any).authRepository.revokeAllForUser = revokeAllForUser;
            return revokeAllForUser;
        };
        const signedIn = async () => {
            const made = makeService();
            const { refreshToken } = await made.service.login(
                made.user as any,
                'credentials' as any,
            );
            return { ...made, refreshToken };
        };

        it.each([
            ['minutes later', 5 * 60_000],
            ['days later', 3 * 24 * 60 * 60_000],
        ])(
            'is refused and ends no other session when it comes back %s',
            async (_label, agoMs) => {
                const { service, refreshToken } = await signedIn();
                const revokeAllForUser = spent(service, agoMs);

                await expect(
                    service.refreshToken(refreshToken),
                ).rejects.toThrow(UnauthorizedException);
                expect(revokeAllForUser).not.toHaveBeenCalled();
            },
        );

        it('is only refused when the session was ended and no renewal exchanged it', async () => {
            const { service, refreshToken } = await signedIn();
            const revokeAllForUser = spent(service, undefined);

            await expect(service.refreshToken(refreshToken)).rejects.toThrow(
                UnauthorizedException,
            );
            expect(revokeAllForUser).not.toHaveBeenCalled();
        });

        it("renews when it is the same browser's twin request, moments later", async () => {
            const { service, refreshToken } = await signedIn();
            const revokeAllForUser = spent(service, 2_000);

            await expect(service.refreshToken(refreshToken)).resolves.toEqual(
                expect.objectContaining({ accessToken: expect.any(String) }),
            );
            expect(revokeAllForUser).not.toHaveBeenCalled();
        });

        it('is only refused when it comes back after the twin requests but within a minute', async () => {
            const { service, refreshToken } = await signedIn();
            const revokeAllForUser = spent(service, 30_000);

            await expect(service.refreshToken(refreshToken)).rejects.toThrow(
                UnauthorizedException,
            );
            expect(revokeAllForUser).not.toHaveBeenCalled();
        });

        it('ends no session for a token that is not signed here', async () => {
            const { service } = await signedIn();
            const revokeAllForUser = spent(service, 5 * 60_000);

            await expect(service.refreshToken('not-a-token')).rejects.toThrow(
                UnauthorizedException,
            );
            expect(revokeAllForUser).not.toHaveBeenCalled();
        });

        it('ends no session when a token that was never spent renews', async () => {
            const { service, refreshToken } = await signedIn();
            const revokeAllForUser = jest.fn();
            (service as any).authRepository.findRefreshToken = jest
                .fn()
                .mockResolvedValue({
                    used: false,
                    authProvider: 'credentials',
                    authDetails: {},
                });
            (service as any).authRepository.spendRefreshToken = jest
                .fn()
                .mockResolvedValue(true);
            (service as any).authRepository.revokeAllForUser = revokeAllForUser;

            await expect(service.refreshToken(refreshToken)).resolves.toEqual(
                expect.objectContaining({ accessToken: expect.any(String) }),
            );
            expect(revokeAllForUser).not.toHaveBeenCalled();
        });
    });

    it('stamps sessions with the password they were opened with', async () => {
        const { service, user } = makeService();
        const { accessToken } = await service.login(
            user as any,
            'credentials' as any,
        );

        expect(jwt.decode(accessToken)).toEqual(
            expect.objectContaining({
                pwd: passwordStamp(secret, 'stored-hash'),
            }),
        );
    });
});
