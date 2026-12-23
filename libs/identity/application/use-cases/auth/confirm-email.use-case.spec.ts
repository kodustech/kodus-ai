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
                emailVerifiedBy: 'email',
            });

            await expect(useCase.execute('token', PASSWORD)).resolves.toEqual({
                message: 'Email confirmed successfully',
                email: 'dev@acme.dev',
            });

            expect(usersService.update).toHaveBeenCalledWith(
                { email: 'dev@acme.dev', status },
                {
                    status: STATUS.ACTIVE,
                    emailVerifiedAt: expect.any(Date),
                    emailVerifiedBy: 'email',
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
            emailVerifiedBy: 'email',
        });

        await expect(useCase.execute('token', PASSWORD)).resolves.toEqual({
            message: 'Email already confirmed',
            email: 'dev@acme.dev',
        });
        expect(usersService.update).not.toHaveBeenCalled();
        expect(authService.revokeSessions).not.toHaveBeenCalled();
    });

    // Verified before the way was recorded: a domain decision asked it to
    // prove the address, and this link is that proof.
    it('records the proof on an account verified without saying how', async () => {
        const { useCase, usersService } = build({
            uuid: 'u-1',
            status: STATUS.ACTIVE,
            emailVerifiedAt: new Date(),
            emailVerifiedBy: null,
        });

        await expect(useCase.execute('token', PASSWORD)).resolves.toEqual({
            message: 'Email confirmed successfully',
            email: 'dev@acme.dev',
        });
        expect(usersService.update).toHaveBeenCalledWith(
            { email: 'dev@acme.dev', status: STATUS.ACTIVE },
            expect.objectContaining({ emailVerifiedBy: 'email' }),
        );
    });

    it('refuses the link when the account changed under it, and ends no session', async () => {
        const { useCase, authService, usersService } = build({
            uuid: 'u-1',
            status: STATUS.PENDING_EMAIL,
            emailVerifiedAt: null,
            emailVerifiedBy: 'email',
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
            emailVerifiedBy: 'email',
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
            emailVerifiedBy: 'email',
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
            emailVerifiedBy: 'email',
        });

        await expect(useCase.execute('token', PASSWORD)).rejects.toThrow(
            new BadRequestException('Invalid or expired token'),
        );
        expect(usersService.update).not.toHaveBeenCalled();
    });
});
