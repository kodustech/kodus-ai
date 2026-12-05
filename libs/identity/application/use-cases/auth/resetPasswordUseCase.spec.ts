import {
    InternalServerErrorException,
    UnauthorizedException,
} from '@nestjs/common';

import { ResetPasswordUseCase } from './resetPasswordUseCase';

describe('ResetPasswordUseCase', () => {
    const buildDeps = () => ({
        authService: {
            verifyForgotPassToken: jest
                .fn()
                .mockResolvedValue({ email: 'user@example.com' }),
            hashPassword: jest.fn().mockResolvedValue('hashed'),
        },
        usersService: {
            update: jest.fn().mockResolvedValue(undefined),
        },
    });

    const buildUseCase = (deps: ReturnType<typeof buildDeps>) =>
        new ResetPasswordUseCase(
            deps.authService as any,
            deps.usersService as any,
        );

    it('updates the password when the token is valid', async () => {
        const deps = buildDeps();

        await expect(
            buildUseCase(deps).execute('valid-token', 'NewPassword1!'),
        ).resolves.toEqual({ message: 'Password reset done' });
        expect(deps.usersService.update).toHaveBeenCalledWith(
            { email: 'user@example.com' },
            { password: 'hashed' },
        );
    });

    it('rejects with 401 when the token is expired or invalid', async () => {
        const deps = buildDeps();
        deps.authService.verifyForgotPassToken.mockRejectedValue(
            new UnauthorizedException(
                'Reset password token is invalid or has expired',
            ),
        );

        await expect(
            buildUseCase(deps).execute('expired-token', 'NewPassword1!'),
        ).rejects.toBeInstanceOf(UnauthorizedException);
        expect(deps.usersService.update).not.toHaveBeenCalled();
    });

    it('rejects with 401 when the token has no email', async () => {
        const deps = buildDeps();
        deps.authService.verifyForgotPassToken.mockResolvedValue({});

        await expect(
            buildUseCase(deps).execute('token', 'NewPassword1!'),
        ).rejects.toBeInstanceOf(UnauthorizedException);
        expect(deps.usersService.update).not.toHaveBeenCalled();
    });

    it('rejects with 500 when the password update fails', async () => {
        const deps = buildDeps();
        deps.usersService.update.mockRejectedValue(new Error('db down'));

        await expect(
            buildUseCase(deps).execute('valid-token', 'NewPassword1!'),
        ).rejects.toBeInstanceOf(InternalServerErrorException);
    });
});
