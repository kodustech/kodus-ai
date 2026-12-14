import { InternalServerErrorException } from '@nestjs/common';

import { STATUS } from '@libs/core/infrastructure/config/types/database/status.type';

import { ConfirmEmailUseCase } from './confirm-email.use-case';

describe('ConfirmEmailUseCase', () => {
    const makeSut = (user: Record<string, unknown> | null) => {
        const authService = {
            verifyEmailToken: jest.fn().mockResolvedValue({
                uuid: 'user-1',
                email: 'dev@acme.dev',
            }),
        };
        const usersService = {
            findOne: jest.fn().mockResolvedValue(user),
            update: jest.fn(),
            markEmailVerified: jest.fn(),
        };
        const useCase = new ConfirmEmailUseCase(
            authService as any,
            usersService as any,
        );
        return { useCase, authService, usersService };
    };

    it('verifies the address of an active account without touching its status', async () => {
        const { useCase, usersService } = makeSut({
            uuid: 'user-1',
            email: 'dev@acme.dev',
            status: STATUS.ACTIVE,
        });

        await useCase.execute('token');

        expect(usersService.markEmailVerified).toHaveBeenCalledWith(
            'user-1',
            'dev@acme.dev',
        );
        expect(usersService.update).not.toHaveBeenCalled();
    });

    it('activates an account still waiting on its confirmation', async () => {
        const { useCase, usersService } = makeSut({
            uuid: 'user-1',
            email: 'dev@acme.dev',
            status: STATUS.PENDING_EMAIL,
        });

        await useCase.execute('token');

        expect(usersService.markEmailVerified).toHaveBeenCalledWith(
            'user-1',
            'dev@acme.dev',
        );
        expect(usersService.update).toHaveBeenCalledWith(
            { uuid: 'user-1' },
            { status: STATUS.ACTIVE },
        );
    });

    it('verifies nothing when the token was minted for another account', async () => {
        const { useCase, usersService } = makeSut({
            uuid: 'someone-else',
            email: 'dev@acme.dev',
            status: STATUS.ACTIVE,
        });

        await expect(useCase.execute('token')).rejects.toBeInstanceOf(
            InternalServerErrorException,
        );
        expect(usersService.markEmailVerified).not.toHaveBeenCalled();
    });

    it('verifies nothing when the token is not a confirmation token', async () => {
        const { useCase, authService, usersService } = makeSut({
            uuid: 'user-1',
            email: 'dev@acme.dev',
            status: STATUS.ACTIVE,
        });
        authService.verifyEmailToken.mockRejectedValue(new Error('bad'));

        await expect(useCase.execute('token')).rejects.toBeInstanceOf(
            InternalServerErrorException,
        );
        expect(usersService.markEmailVerified).not.toHaveBeenCalled();
    });
});
