import { JwtService } from '@nestjs/jwt';

import { AuthService } from './auth.service';

jest.mock('@libs/core/log/logger', () => ({
    createLogger: () => ({
        log: jest.fn(),
        debug: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
    }),
}));

/**
 * A sign-in and the rotation right after it, in the same second, must not
 * issue the same refresh token: the rotation marks the old one as used.
 */
describe('AuthService.createToken, refresh token per issue', () => {
    const jwtService = new JwtService();
    const service = new AuthService(
        {
            get: () => ({
                secret: 'access-secret',
                refreshSecret: 'refresh-secret',
                expiresIn: '15m',
                refreshExpiresIn: '7d',
            }),
        } as any,
        jwtService,
        {} as any,
        {} as any,
        {} as any,
    );
    const user = {
        uuid: 'user-1',
        email: 'user@acme.dev',
        password: 'hash',
        organization: { uuid: 'org-1' },
    };

    afterEach(() => jest.restoreAllMocks());

    it('issues a different refresh token each time, even within one second', async () => {
        // jsonwebtoken reads the clock for iat: both tokens in the same second.
        jest.spyOn(Date, 'now').mockReturnValue(
            Date.parse('2026-12-15T00:00:00.000Z'),
        );

        const first = await (service as any).createToken(user);
        const second = await (service as any).createToken(user);

        expect(second.refreshToken).not.toBe(first.refreshToken);
        const claims = [first, second].map((tokens) =>
            jwtService.verify(tokens.refreshToken, {
                secret: 'refresh-secret',
            }),
        );
        expect(claims[0].jti).toEqual(expect.any(String));
        expect(claims[1].jti).not.toBe(claims[0].jti);
        expect(claims[1].sub).toBe('user-1');
    });
});
