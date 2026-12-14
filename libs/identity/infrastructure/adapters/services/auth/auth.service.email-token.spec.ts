import { UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';

import { AuthService } from './auth.service';

/**
 * An email confirmation token proves the holder read the mailbox. Access
 * tokens are signed with the same secret and also carry the email, so one
 * must never pass for a confirmation token.
 */
describe('AuthService email confirmation tokens', () => {
    const secret = 'test-secret';
    const jwtService = new JwtService();

    const makeService = () => {
        const configService = {
            get: jest.fn().mockReturnValue({ secret, expiresIn: '1h' }),
        };
        const userRepository = {
            getLoginData: jest.fn().mockResolvedValue({
                uuid: 'user-1',
                email: 'dev@acme.dev',
            }),
        };
        return new AuthService(
            configService as any,
            jwtService,
            {} as any,
            userRepository as any,
            {} as any,
        );
    };

    it('accepts the token it minted for the confirmation', async () => {
        const svc = makeService();
        const token = await svc.createEmailToken('user-1', 'dev@acme.dev');

        await expect(svc.verifyEmailToken(token)).resolves.toMatchObject({
            uuid: 'user-1',
            email: 'dev@acme.dev',
        });
    });

    it('rejects an access token that carries the same email', async () => {
        const svc = makeService();
        const accessToken = await jwtService.signAsync(
            {
                email: 'dev@acme.dev',
                sub: 'user-1',
                status: 'active',
                organizationId: 'org-1',
            },
            { secret },
        );

        await expect(svc.verifyEmailToken(accessToken)).rejects.toBeInstanceOf(
            UnauthorizedException,
        );
    });

    it('rejects a password reset token', async () => {
        const svc = makeService();
        const resetToken = await svc.createForgotPassToken(
            'user-1',
            'dev@acme.dev',
        );

        await expect(svc.verifyEmailToken(resetToken)).rejects.toBeInstanceOf(
            UnauthorizedException,
        );
    });
});
