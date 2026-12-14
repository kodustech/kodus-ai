import { BadRequestException } from '@nestjs/common';

import { STATUS } from '@libs/core/infrastructure/config/types/database/status.type';

import { ConfirmEmailUseCase } from './confirm-email.use-case';

describe('ConfirmEmailUseCase', () => {
    const build = (user: Record<string, unknown> | undefined) => {
        const authService = {
            verifyEmailToken: jest
                .fn()
                .mockResolvedValue({ uuid: 'u-1', email: 'dev@acme.dev' }),
        };
        const usersService = {
            findOne: jest.fn().mockResolvedValue(user),
            update: jest.fn().mockResolvedValue({}),
        };
        return {
            useCase: new ConfirmEmailUseCase(
                authService as any,
                usersService as any,
            ),
            usersService,
        };
    };

    it.each([STATUS.PENDING, STATUS.PENDING_EMAIL])(
        'activates a %s account and records the proof',
        async (status) => {
            const { useCase, usersService } = build({
                uuid: 'u-1',
                status,
                emailVerifiedAt: null,
            });

            await useCase.execute('token');

            expect(usersService.update).toHaveBeenCalledWith(
                { email: 'dev@acme.dev', status },
                { status: STATUS.ACTIVE, emailVerifiedAt: expect.any(Date) },
            );
        },
    );

    it('records the proof on an ACTIVE account that never had it, keeping its status', async () => {
        // A self-hosted password sign-up is ACTIVE without any email.
        const { useCase, usersService } = build({
            uuid: 'u-1',
            status: STATUS.ACTIVE,
            emailVerifiedAt: null,
        });

        await useCase.execute('token');

        expect(usersService.update).toHaveBeenCalledWith(
            { email: 'dev@acme.dev', status: STATUS.ACTIVE },
            { status: STATUS.ACTIVE, emailVerifiedAt: expect.any(Date) },
        );
    });

    it('changes nothing on an account already proven', async () => {
        const { useCase, usersService } = build({
            uuid: 'u-1',
            status: STATUS.ACTIVE,
            emailVerifiedAt: new Date(),
        });

        await expect(useCase.execute('token')).resolves.toEqual({
            message: 'Email already confirmed',
        });
        expect(usersService.update).not.toHaveBeenCalled();
    });

    it('never revives an account an admin switched off', async () => {
        const { useCase, usersService } = build({
            uuid: 'u-1',
            status: STATUS.INACTIVE,
            emailVerifiedAt: null,
        });

        await expect(useCase.execute('token')).rejects.toThrow(
            new BadRequestException('Invalid or expired token'),
        );
        expect(usersService.update).not.toHaveBeenCalled();
    });

    it('refuses a token minted for another account with the same email', async () => {
        const { useCase, usersService } = build({
            uuid: 'u-2',
            status: STATUS.PENDING_EMAIL,
            emailVerifiedAt: null,
        });

        await expect(useCase.execute('token')).rejects.toThrow(
            new BadRequestException('Invalid or expired token'),
        );
        expect(usersService.update).not.toHaveBeenCalled();
    });
});
