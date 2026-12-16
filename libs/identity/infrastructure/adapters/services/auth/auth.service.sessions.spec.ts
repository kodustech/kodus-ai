import { UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';

import { STATUS } from '@libs/core/infrastructure/config/types/database/status.type';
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

    describe('session refresh', () => {
        const withStoredRefresh = (service: AuthService) => {
            (service as any).authRepository.findRefreshToken = jest
                .fn()
                .mockResolvedValue({
                    used: false,
                    authProvider: 'credentials',
                    authDetails: {},
                });
            (service as any).authRepository.updateRefreshToken = jest
                .fn()
                .mockResolvedValue(undefined);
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
