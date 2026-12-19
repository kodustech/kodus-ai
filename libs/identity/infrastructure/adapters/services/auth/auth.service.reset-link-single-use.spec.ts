import { UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';

import { AuthService } from './auth.service';

/**
 * A password reset link is tied to the password it replaces, so it works
 * once.
 */
describe('AuthService password reset link is single use', () => {
    const secret = 'test-secret-reset-single-use';
    const account = {
        uuid: '33333333-3333-4333-8333-333333333333',
        email: 'jane@example.com',
        role: 'owner',
        status: 'active',
        password: '$2b$10$first-password-hash',
    };

    const jwt = new JwtService();
    const makeService = (getLoginData: jest.Mock) =>
        new AuthService(
            {
                get: jest.fn().mockReturnValue({
                    secret,
                    refreshSecret: 'refresh-secret',
                    expiresIn: '1h',
                    refreshExpiresIn: '7d',
                }),
            } as any,
            jwt,
            {} as any,
            { getLoginData } as any,
            {} as any,
        );

    it('accepts the link while the password it was mailed for is still set', async () => {
        const svc = makeService(jest.fn().mockResolvedValue({ ...account }));
        const link = await svc.createForgotPassToken(
            account.uuid,
            account.email,
        );

        await expect(svc.verifyForgotPassToken(link)).resolves.toMatchObject({
            uuid: account.uuid,
            email: account.email,
            purpose: 'reset-password',
            matchedPasswordHash: account.password,
        });
    });

    it('lets a failed account lookup surface instead of calling the link invalid', async () => {
        const outage = new Error('connection refused');
        const lookup = jest.fn().mockResolvedValue({ ...account });
        const svc = makeService(lookup);
        const link = await svc.createForgotPassToken(
            account.uuid,
            account.email,
        );
        lookup.mockRejectedValue(outage);

        await expect(svc.verifyForgotPassToken(link)).rejects.toBe(outage);
    });

    it('refuses the same link once the password has changed', async () => {
        const stored = { ...account };
        const svc = makeService(jest.fn(async () => ({ ...stored })));
        const link = await svc.createForgotPassToken(
            account.uuid,
            account.email,
        );
        await svc.verifyForgotPassToken(link);

        stored.password = '$2b$10$second-password-hash';

        await expect(svc.verifyForgotPassToken(link)).rejects.toBeInstanceOf(
            UnauthorizedException,
        );
    });

    it('refuses the link when the address now belongs to another account', async () => {
        const stored = { ...account };
        const svc = makeService(jest.fn(async () => ({ ...stored })));
        const link = await svc.createForgotPassToken(
            account.uuid,
            account.email,
        );

        stored.uuid = '44444444-4444-4444-8444-444444444444';

        await expect(svc.verifyForgotPassToken(link)).rejects.toBeInstanceOf(
            UnauthorizedException,
        );
    });

    it('does not put any part of the password hash in the readable link', async () => {
        const svc = makeService(jest.fn().mockResolvedValue({ ...account }));
        const link = await svc.createForgotPassToken(
            account.uuid,
            account.email,
        );
        const payload = JSON.stringify(jwt.decode(link));

        expect(payload).not.toContain('first-password-hash');
        expect(payload).not.toContain('$2b$');
    });
});
