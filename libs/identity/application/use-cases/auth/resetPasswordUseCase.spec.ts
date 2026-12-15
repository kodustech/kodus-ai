import { BadRequestException } from '@nestjs/common';

import { STATUS } from '@libs/core/infrastructure/config/types/database/status.type';

import { ResetPasswordUseCase } from './resetPasswordUseCase';

function make(
    decoded: unknown,
    account: unknown = { uuid: 'user-1', status: STATUS.ACTIVE },
) {
    const authService = {
        verifyForgotPassToken: jest.fn().mockResolvedValue(decoded),
        hashPassword: jest.fn().mockResolvedValue('hashed'),
        revokeSessions: jest.fn().mockResolvedValue(undefined),
    };
    const usersService = {
        findOne: jest.fn().mockResolvedValue(account),
        update: jest.fn().mockResolvedValue(account),
    };
    const useCase = new ResetPasswordUseCase(
        authService as any,
        usersService as any,
    );
    return { useCase, authService, usersService };
}

describe('ResetPasswordUseCase', () => {
    it('updates the password of the account the link was issued to', async () => {
        const { useCase, authService, usersService } = make({
            uuid: 'user-1',
            email: 'dev@example.com',
        });

        await expect(useCase.execute('token', 'new-password')).resolves.toEqual(
            { message: 'Password reset done' },
        );

        expect(usersService.findOne).toHaveBeenCalledWith({
            uuid: 'user-1',
            email: 'dev@example.com',
        });
        expect(usersService.update).toHaveBeenCalledWith(
            { uuid: 'user-1', email: 'dev@example.com', status: STATUS.ACTIVE },
            { password: 'hashed', emailVerifiedAt: expect.any(Date) },
        );
        expect(authService.revokeSessions).toHaveBeenCalledWith('user-1');
    });

    it('refuses the link when the account it was issued to no longer exists', async () => {
        // The email was freed by a deletion and signed up again: the lookup
        // keyed by the old uuid matches nothing.
        const { useCase, usersService } = make(
            { uuid: 'deleted-user', email: 'dev@example.com' },
            null,
        );

        await expect(useCase.execute('token', 'new-password')).rejects.toThrow(
            new BadRequestException('Invalid or expired reset link'),
        );
        expect(usersService.findOne).toHaveBeenCalledWith({
            uuid: 'deleted-user',
            email: 'dev@example.com',
        });
        expect(usersService.update).not.toHaveBeenCalled();
    });

    it('refuses a token without the account id, such as an access token', async () => {
        const { useCase, usersService } = make({
            sub: 'user-1',
            email: 'dev@example.com',
        });

        await expect(useCase.execute('token', 'new-password')).rejects.toThrow(
            new BadRequestException('Invalid or expired reset link'),
        );
        expect(usersService.findOne).not.toHaveBeenCalled();
        expect(usersService.update).not.toHaveBeenCalled();
    });
});
