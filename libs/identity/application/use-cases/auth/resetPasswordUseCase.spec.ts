import { InternalServerErrorException } from '@nestjs/common';

import { ResetPasswordUseCase } from './resetPasswordUseCase';

function make(decoded: unknown, updated: unknown = { uuid: 'user-1' }) {
    const authService = {
        verifyForgotPassToken: jest.fn().mockResolvedValue(decoded),
        hashPassword: jest.fn().mockResolvedValue('hashed'),
    };
    const usersService = { update: jest.fn().mockResolvedValue(updated) };
    const useCase = new ResetPasswordUseCase(
        authService as any,
        usersService as any,
    );
    return { useCase, usersService };
}

describe('ResetPasswordUseCase', () => {
    it('updates the password of the account the link was issued to', async () => {
        const { useCase, usersService } = make({
            uuid: 'user-1',
            email: 'dev@example.com',
        });

        const result = await useCase.execute('token', 'new-password');

        expect(result).toEqual({ message: 'Password reset done' });
        expect(usersService.update).toHaveBeenCalledWith(
            { uuid: 'user-1', email: 'dev@example.com' },
            { password: 'hashed' },
        );
    });

    it('does not report success when the account the link was issued to no longer exists', async () => {
        // The email was freed by a deletion and signed up again: the update
        // keyed by the old uuid matches nothing.
        const { useCase } = make(
            { uuid: 'deleted-user', email: 'dev@example.com' },
            null,
        );

        const result = await useCase.execute('token', 'new-password');

        expect(result).toBeInstanceOf(InternalServerErrorException);
    });

    it('refuses a token without the account id, such as an access token', async () => {
        const { useCase, usersService } = make({
            sub: 'user-1',
            email: 'dev@example.com',
        });

        const result = await useCase.execute('token', 'new-password');

        expect(result).toBeInstanceOf(InternalServerErrorException);
        expect(usersService.update).not.toHaveBeenCalled();
    });
});
