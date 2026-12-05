import { InternalServerErrorException } from '@nestjs/common';

import { STATUS } from '@libs/core/infrastructure/config/types/database/status.type';

import { ConfirmEmailUseCase } from './confirm-email.use-case';

jest.mock('@libs/core/log/logger', () => ({
    createLogger: () => ({
        log: jest.fn(),
        error: jest.fn(),
        warn: jest.fn(),
        debug: jest.fn(),
    }),
}));

function make(decoded: unknown, user: unknown) {
    const authService = {
        verifyEmailToken: jest.fn().mockResolvedValue(decoded),
    };
    const usersService = {
        findOne: jest.fn().mockResolvedValue(user),
        update: jest.fn().mockResolvedValue(user),
    };
    const useCase = new ConfirmEmailUseCase(
        authService as any,
        usersService as any,
    );
    return { useCase, usersService };
}

describe('ConfirmEmailUseCase', () => {
    it('activates the account the link was issued to', async () => {
        const { useCase, usersService } = make(
            { uuid: 'user-1', email: 'dev@example.com' },
            { uuid: 'user-1', status: STATUS.PENDING },
        );

        await expect(useCase.execute('token')).resolves.toEqual({
            message: 'Email confirmed successfully',
        });
        expect(usersService.findOne).toHaveBeenCalledWith({
            uuid: 'user-1',
            email: 'dev@example.com',
        });
        expect(usersService.update).toHaveBeenCalledWith(
            { uuid: 'user-1', email: 'dev@example.com' },
            { status: STATUS.ACTIVE },
        );
    });

    it('refuses a link issued to a deleted account after the same email signed up again', async () => {
        // Looked up by the old uuid, nothing matches.
        const { useCase, usersService } = make(
            { uuid: 'deleted-user', email: 'dev@example.com' },
            undefined,
        );

        await expect(useCase.execute('token')).rejects.toBeInstanceOf(
            InternalServerErrorException,
        );
        expect(usersService.update).not.toHaveBeenCalled();
    });

    it('refuses a token without the account id, such as an access token', async () => {
        const { useCase, usersService } = make(
            { sub: 'user-1', email: 'dev@example.com' },
            { uuid: 'user-1', status: STATUS.PENDING },
        );

        await expect(useCase.execute('token')).rejects.toBeInstanceOf(
            InternalServerErrorException,
        );
        expect(usersService.findOne).not.toHaveBeenCalled();
        expect(usersService.update).not.toHaveBeenCalled();
    });
});
