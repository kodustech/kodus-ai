import { UnauthorizedException } from '@nestjs/common';

import { AuthProvider } from '@libs/core/domain/enums';
import { STATUS } from '@libs/core/infrastructure/config/types/database/status.type';

import { AuthService } from './auth.service';

jest.mock('@libs/core/log/logger', () => ({
    createLogger: () => ({
        log: jest.fn(),
        debug: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
    }),
}));

describe('AuthService, which accounts get tokens', () => {
    const makeService = (status: STATUS) => {
        const user = {
            uuid: 'user-1',
            email: 'dev@acme.dev',
            status,
            organization: { uuid: 'org-1' },
        };
        const saveRefreshToken = jest.fn().mockResolvedValue(undefined);
        const service = new AuthService(
            {
                get: () => ({
                    secret: 's',
                    refreshSecret: 'r',
                    expiresIn: '15m',
                    refreshExpiresIn: '7d',
                }),
            } as any,
            {
                verify: () => ({ sub: 'user-1' }),
                signAsync: async () => 'header.payload.signature',
            } as any,
            {
                findRefreshToken: async () => ({
                    used: false,
                    authProvider: AuthProvider.CREDENTIALS,
                    authDetails: {},
                }),
                updateRefreshToken: async () => undefined,
                saveRefreshToken,
            } as any,
            { findOne: async () => user } as any,
            { findOne: async () => null } as any,
        );
        return { service, user, saveRefreshToken };
    };

    const allowed = [
        STATUS.ACTIVE,
        STATUS.PENDING,
        STATUS.PENDING_EMAIL,
        STATUS.AWAITING_APPROVAL,
    ];
    const refused = [STATUS.INACTIVE, STATUS.REMOVED];

    it.each(allowed)('signs in a %s account', async (status) => {
        const { service, user } = makeService(status);

        await expect(
            service.login(user as any, AuthProvider.CREDENTIALS),
        ).resolves.toEqual(
            expect.objectContaining({ accessToken: expect.any(String) }),
        );
    });

    it.each(allowed)(
        'refreshes the session of a %s account',
        async (status) => {
            const { service } = makeService(status);

            await expect(service.refreshToken('old-token')).resolves.toEqual(
                expect.objectContaining({ refreshToken: expect.any(String) }),
            );
        },
    );

    it.each(refused)('refuses to sign in a %s account', async (status) => {
        const { service, user, saveRefreshToken } = makeService(status);

        await expect(
            service.login(user as any, AuthProvider.CREDENTIALS),
        ).rejects.toThrow(UnauthorizedException);
        expect(saveRefreshToken).not.toHaveBeenCalled();
    });

    it.each(refused)(
        'refuses to refresh the session of a %s account',
        async (status) => {
            const { service, saveRefreshToken } = makeService(status);

            await expect(service.refreshToken('old-token')).rejects.toThrow(
                UnauthorizedException,
            );
            expect(saveRefreshToken).not.toHaveBeenCalled();
        },
    );
});
