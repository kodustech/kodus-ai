import { UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';

import { AuthService } from './auth.service';

/**
 * The emailed links and the session access token share one signing secret;
 * each token works only for what it was issued for.
 */
describe('AuthService emailed link tokens', () => {
    const secret = 'test-secret-email-link-purpose';
    const user = {
        uuid: '11111111-1111-4111-8111-111111111111',
        email: 'jane@example.com',
        role: 'owner',
        status: 'pending_email',
        organization: { uuid: '22222222-2222-4222-8222-222222222222' },
    };

    const jwt = new JwtService();
    const makeService = () =>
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
            {
                getLoginData: jest.fn().mockResolvedValue(user),
                findOne: jest.fn().mockResolvedValue(user),
            } as any,
            {} as any,
        );

    const accessTokenOf = async (svc: AuthService): Promise<string> =>
        (await (svc as any).createToken(user)).accessToken;

    it('refuses the session access token as an email confirmation link', async () => {
        const svc = makeService();
        await expect(
            svc.verifyEmailToken(await accessTokenOf(svc)),
        ).rejects.toBeInstanceOf(UnauthorizedException);
    });

    it('refuses the session access token as a password reset link', async () => {
        const svc = makeService();
        await expect(
            svc.verifyForgotPassToken(await accessTokenOf(svc)),
        ).rejects.toBeInstanceOf(UnauthorizedException);
    });

    it('does not let one emailed link stand in for the other', async () => {
        const svc = makeService();
        const confirm = await svc.createEmailToken(user.uuid, user.email);
        const reset = await svc.createForgotPassToken(user.uuid, user.email);

        await expect(svc.verifyForgotPassToken(confirm)).rejects.toBeInstanceOf(
            UnauthorizedException,
        );
        await expect(svc.verifyEmailToken(reset)).rejects.toBeInstanceOf(
            UnauthorizedException,
        );
    });

    it('accepts each link for its own purpose', async () => {
        const svc = makeService();
        const confirm = await svc.createEmailToken(user.uuid, user.email);
        const reset = await svc.createForgotPassToken(user.uuid, user.email);

        await expect(svc.verifyEmailToken(confirm)).resolves.toMatchObject({
            email: user.email,
            purpose: 'confirm-email',
        });
        await expect(svc.verifyForgotPassToken(reset)).resolves.toMatchObject({
            email: user.email,
            purpose: 'reset-password',
        });
    });

    it('keeps links mailed before the purpose claim working until they expire', async () => {
        const svc = makeService();
        const legacy = jwt.sign(
            { uuid: user.uuid, email: user.email },
            { secret, expiresIn: '24h' },
        );

        await expect(svc.verifyEmailToken(legacy)).resolves.toMatchObject({
            email: user.email,
        });
        await expect(svc.verifyForgotPassToken(legacy)).resolves.toMatchObject({
            email: user.email,
        });
    });
});
