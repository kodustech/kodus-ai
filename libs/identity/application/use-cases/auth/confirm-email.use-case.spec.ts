import { BadRequestException } from '@nestjs/common';

import { STATUS } from '@libs/core/infrastructure/config/types/database/status.type';

import { ConfirmEmailUseCase } from './confirm-email.use-case';

const PASSWORD = 'Chosen!Pass1';

describe('ConfirmEmailUseCase', () => {
    const build = (user: Record<string, unknown> | undefined) => {
        const authService = {
            verifyEmailToken: jest
                .fn()
                .mockResolvedValue({ uuid: 'u-1', email: 'dev@acme.dev' }),
            hashPassword: jest
                .fn()
                .mockImplementation(async (p: string) => `hash(${p})`),
            revokeSessions: jest.fn().mockResolvedValue(undefined),
        };
        const usersService = {
            findOne: jest
                .fn()
                .mockResolvedValue(
                    user ? { email: 'dev@acme.dev', ...user } : user,
                ),
            update: jest.fn().mockResolvedValue({}),
        };
        return {
            useCase: new ConfirmEmailUseCase(
                authService as any,
                usersService as any,
            ),
            authService,
            usersService,
        };
    };

    // The link proves the inbox; its holder sets the password, so the proof
    // and the password come from the same person.
    it.each([
        [STATUS.PENDING],
        [STATUS.PENDING_EMAIL],
        // A self-hosted password sign-up is ACTIVE without any proof.
        [STATUS.ACTIVE],
    ])(
        'activates a %s account, records the proof and replaces its password',
        async (status) => {
            const { useCase, authService, usersService } = build({
                uuid: 'u-1',
                status,
                emailVerifiedAt: null,
            });

            await expect(useCase.execute('token', PASSWORD)).resolves.toEqual({
                message: 'Email confirmed successfully',
                email: 'dev@acme.dev',
            });

            expect(usersService.update).toHaveBeenCalledWith(
                { uuid: 'u-1', email: 'dev@acme.dev', status },
                {
                    status: STATUS.ACTIVE,
                    emailVerifiedAt: expect.any(Date),
                    password: `hash(${PASSWORD})`,
                },
            );
            // The password chosen before the proof stops working.
            expect(authService.revokeSessions).toHaveBeenCalledWith('u-1');
        },
    );

    it('changes nothing, password included, on an account already proven', async () => {
        const { useCase, authService, usersService } = build({
            uuid: 'u-1',
            status: STATUS.ACTIVE,
            emailVerifiedAt: new Date(),
        });

        await expect(useCase.execute('token', PASSWORD)).resolves.toEqual({
            message: 'Email already confirmed',
            email: 'dev@acme.dev',
        });
        expect(usersService.update).not.toHaveBeenCalled();
        expect(authService.revokeSessions).not.toHaveBeenCalled();
    });

    it('refuses the link when the account changed under it, and ends no session', async () => {
        const { useCase, authService, usersService } = build({
            uuid: 'u-1',
            status: STATUS.PENDING_EMAIL,
            emailVerifiedAt: null,
        });
        usersService.update.mockResolvedValue(undefined);

        await expect(useCase.execute('token', PASSWORD)).rejects.toThrow(
            new BadRequestException('Invalid or expired token'),
        );
        expect(authService.revokeSessions).not.toHaveBeenCalled();
    });

    it('requires a password', async () => {
        const { useCase, usersService } = build({
            uuid: 'u-1',
            status: STATUS.PENDING_EMAIL,
            emailVerifiedAt: null,
        });

        await expect(useCase.execute('token', undefined)).rejects.toThrow(
            new BadRequestException('A password is required'),
        );
        expect(usersService.update).not.toHaveBeenCalled();
    });

    it('never revives an account an admin switched off', async () => {
        const { useCase, usersService } = build({
            uuid: 'u-1',
            status: STATUS.INACTIVE,
            emailVerifiedAt: null,
        });

        await expect(useCase.execute('token', PASSWORD)).rejects.toThrow(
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

        await expect(useCase.execute('token', PASSWORD)).rejects.toThrow(
            new BadRequestException('Invalid or expired token'),
        );
        expect(usersService.update).not.toHaveBeenCalled();
    });

    // An email freed by a deleted account can be signed up again, so a
    // token that names no account never confirms one.
    it('refuses a token without the account id, such as an access token', async () => {
        const { useCase, authService, usersService } = build({
            uuid: 'u-1',
            status: STATUS.PENDING_EMAIL,
            emailVerifiedAt: null,
        });
        authService.verifyEmailToken.mockResolvedValue({
            sub: 'u-1',
            email: 'dev@acme.dev',
        });

        await expect(useCase.execute('token', PASSWORD)).rejects.toThrow(
            new BadRequestException('Invalid or expired token'),
        );
        expect(usersService.findOne).not.toHaveBeenCalled();
        expect(usersService.update).not.toHaveBeenCalled();
    });
});
