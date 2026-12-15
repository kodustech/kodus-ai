import { UnauthorizedException } from '@nestjs/common';

import { STATUS } from '@libs/core/infrastructure/config/types/database/status.type';
import { Role } from '@libs/identity/domain/permissions/enums/permissions.enum';

import { JwtStrategy } from './jwt-auth.strategy';

const payload = {
    sub: 'user-1',
    email: 'dev@example.com',
    role: Role.OWNER,
    status: STATUS.ACTIVE,
    iat: Math.floor(Date.now() / 1000),
};

const request = { path: '/user/info' };

const dbUser = () => ({
    uuid: 'user-1',
    email: 'dev@example.com',
    password: 'hash',
    role: Role.OWNER,
    status: STATUS.ACTIVE,
    organization: { uuid: 'org-1' },
});

function makeStrategy(user: unknown) {
    const authService = { validateUser: jest.fn().mockResolvedValue(user) };
    const configService = {
        get: jest.fn().mockReturnValue({ secret: 'test-secret' }),
    };
    return new JwtStrategy(configService as any, authService as any);
}

describe('JwtStrategy.validate', () => {
    it('returns the user the token was issued to, without the password', async () => {
        const user = await makeStrategy(dbUser()).validate(request, payload);
        expect(user).toMatchObject({ uuid: 'user-1' });
        expect(user).not.toHaveProperty('password');
    });

    it('rejects the token of a deleted account after the same email signs up again', async () => {
        await expect(
            makeStrategy({ ...dbUser(), uuid: 'user-2' }).validate(
                request,
                payload,
            ),
        ).rejects.toBeInstanceOf(UnauthorizedException);
    });

    it('rejects a missing user', async () => {
        await expect(
            makeStrategy(undefined).validate(request, payload),
        ).rejects.toBeInstanceOf(UnauthorizedException);
    });

    it('rejects a changed role', async () => {
        await expect(
            makeStrategy({ ...dbUser(), role: Role.CONTRIBUTOR }).validate(
                request,
                payload,
            ),
        ).rejects.toBeInstanceOf(UnauthorizedException);
    });

    it('rejects a removed user', async () => {
        await expect(
            makeStrategy({ ...dbUser(), status: STATUS.REMOVED }).validate(
                request,
                payload,
            ),
        ).rejects.toBeInstanceOf(UnauthorizedException);
    });
});
