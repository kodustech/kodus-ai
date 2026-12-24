import { BadRequestException, UnauthorizedException } from '@nestjs/common';

import { STATUS } from '@libs/core/infrastructure/config/types/database/status.type';

import { ConfirmEmailUseCase } from './confirm-email.use-case';
import { ForgotPasswordUseCase } from './forgotPasswordUseCase';
import { ResendEmailUseCase } from './resend-email.use-case';

/**
 * The email routes (forgot-password, resend-email, confirm-email,
 * reset-password): one answer for every address, 400 for malformed input,
 * and confirmation only for accounts waiting on it.
 */
const user = (status: STATUS) => ({
    uuid: 'u-1',
    email: 'member@acme.example',
    status,
    organization: { uuid: 'org-1', name: 'Acme' },
});

// These routes send email: the install has a provider unless a test says not.
const EMAIL_ENV_KEYS = [
    'API_NOTIFICATION_EMAIL_PROVIDER',
    'API_SMTP_HOST',
    'RESEND_API_KEY',
];
const savedEmailEnv: Record<string, string | undefined> = {};
beforeEach(() => {
    for (const key of EMAIL_ENV_KEYS) {
        savedEmailEnv[key] = process.env[key];
        delete process.env[key];
    }
    process.env.RESEND_API_KEY = 'configured';
});
afterEach(() => {
    for (const key of EMAIL_ENV_KEYS) {
        if (savedEmailEnv[key] === undefined) delete process.env[key];
        else process.env[key] = savedEmailEnv[key];
    }
});

describe('forgot-password does not reveal whether an account exists', () => {
    const makeSut = (found: unknown) => {
        const authService = {
            validateUser: jest.fn().mockResolvedValue(found),
            createForgotPassToken: jest.fn().mockResolvedValue('t'),
        };
        const notificationService = { emit: jest.fn() };
        return {
            useCase: new ForgotPasswordUseCase(
                authService as any,
                notificationService as any,
            ),
            notificationService,
        };
    };

    it('answers the same for an unknown email and sends nothing', async () => {
        const known = makeSut(user(STATUS.ACTIVE));
        const unknown = makeSut(undefined);

        const a = await known.useCase.execute('member@acme.example');
        const b = await unknown.useCase.execute('nobody@acme.example');

        expect(b).toEqual(a);
        expect(known.notificationService.emit).toHaveBeenCalledTimes(1);
        expect(unknown.notificationService.emit).not.toHaveBeenCalled();
    });

    it('answers the same when sending fails', async () => {
        const { useCase, notificationService } = makeSut(user(STATUS.ACTIVE));
        notificationService.emit.mockRejectedValue(new Error('smtp down'));

        await expect(useCase.execute('member@acme.example')).resolves.toEqual({
            message: 'Reset link sent.',
            emailDeliveryConfigured: true,
        });
    });

    it('says an install without email sent nothing, the same for every address', async () => {
        delete process.env.RESEND_API_KEY;
        const known = makeSut(user(STATUS.ACTIVE));
        const unknown = makeSut(undefined);

        const a = await known.useCase.execute('member@acme.example');
        const b = await unknown.useCase.execute('nobody@acme.example');

        expect(a).toEqual({
            message:
                'Email is not set up on this install, so no link was sent.',
            emailDeliveryConfigured: false,
        });
        expect(b).toEqual(a);
        expect(known.notificationService.emit).not.toHaveBeenCalled();
    });

    it.each([[undefined], [''], ['not-an-email'], [{ $ne: null }], [42]])(
        'refuses a malformed email (%p) with a 400',
        async (bad) => {
            const { useCase } = makeSut(undefined);
            await expect(useCase.execute(bad)).rejects.toBeInstanceOf(
                BadRequestException,
            );
        },
    );
});

describe('resend-email only mails accounts waiting on a confirmation', () => {
    const makeSut = (found: unknown) => {
        const usersService = { findOne: jest.fn().mockResolvedValue(found) };
        const authService = {
            createEmailToken: jest.fn().mockResolvedValue('t'),
        };
        const notificationService = { emit: jest.fn() };
        return {
            useCase: new ResendEmailUseCase(
                authService as any,
                usersService as any,
                notificationService as any,
            ),
            notificationService,
        };
    };

    it.each([STATUS.PENDING, STATUS.PENDING_EMAIL])(
        'sends the link to a %s account',
        async (status) => {
            const { useCase, notificationService } = makeSut(user(status));
            await useCase.execute('member@acme.example');
            expect(notificationService.emit).toHaveBeenCalledTimes(1);
        },
    );

    // A self-hosted password sign-up is ACTIVE without having proved its email.
    it('sends the link to an ACTIVE account that never proved its email', async () => {
        const { useCase, notificationService } = makeSut(user(STATUS.ACTIVE));
        await useCase.execute('member@acme.example');
        expect(notificationService.emit).toHaveBeenCalledTimes(1);
    });

    // Verified before the way was recorded: a domain decision asks it to
    // prove the address again, so it can get the link.
    it('sends the link to an ACTIVE account verified without saying how', async () => {
        const { useCase, notificationService } = makeSut({
            ...user(STATUS.ACTIVE),
            emailVerifiedAt: new Date(),
            emailVerifiedBy: null,
        });
        await useCase.execute('member@acme.example');
        expect(notificationService.emit).toHaveBeenCalledTimes(1);
    });

    it.each([STATUS.ACTIVE, STATUS.INACTIVE, STATUS.REMOVED])(
        'sends nothing to a proven %s account, with the same answer',
        async (status) => {
            const { useCase, notificationService } = makeSut({
                ...user(status),
                emailVerifiedAt: new Date(),
                emailVerifiedBy: 'email',
            });
            await expect(
                useCase.execute('member@acme.example'),
            ).resolves.toEqual({
                message: 'Email sent successfully',
                emailDeliveryConfigured: true,
            });
            expect(notificationService.emit).not.toHaveBeenCalled();
        },
    );

    it('answers the same for an unknown email', async () => {
        const { useCase } = makeSut(null);
        await expect(useCase.execute('nobody@acme.example')).resolves.toEqual({
            message: 'Email sent successfully',
            emailDeliveryConfigured: true,
        });
    });

    it('says an install without email sent nothing, the same for every address', async () => {
        delete process.env.RESEND_API_KEY;
        const waiting = makeSut(user(STATUS.PENDING_EMAIL));
        const unknown = makeSut(null);

        const a = await waiting.useCase.execute('member@acme.example');
        const b = await unknown.useCase.execute('nobody@acme.example');

        expect(a).toEqual({
            message:
                'Email is not set up on this install, so no link was sent.',
            emailDeliveryConfigured: false,
        });
        expect(b).toEqual(a);
        expect(waiting.notificationService.emit).not.toHaveBeenCalled();
    });

    it('refuses a malformed email with a 400', async () => {
        const { useCase } = makeSut(null);
        await expect(useCase.execute(undefined)).rejects.toBeInstanceOf(
            BadRequestException,
        );
    });
});

describe('confirm-email never revives a switched-off account', () => {
    const makeSut = (found: unknown, verify?: jest.Mock) => {
        const authService = {
            verifyEmailToken:
                verify ??
                jest.fn().mockResolvedValue({ email: 'member@acme.example' }),
            hashPassword: jest.fn().mockResolvedValue('new-hash'),
            revokeSessions: jest.fn().mockResolvedValue(undefined),
        };
        const usersService = {
            findOne: jest.fn().mockResolvedValue(found),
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

    it.each([STATUS.INACTIVE, STATUS.REMOVED])(
        'refuses to activate a %s account',
        async (status) => {
            const { useCase, usersService } = makeSut(user(status));
            await expect(
                useCase.execute('token', 'Chosen!Pass1'),
            ).rejects.toBeInstanceOf(BadRequestException);
            expect(usersService.update).not.toHaveBeenCalled();
        },
    );

    it.each([STATUS.PENDING, STATUS.PENDING_EMAIL])(
        'activates a %s account',
        async (status) => {
            const { useCase, usersService } = makeSut(user(status));
            await useCase.execute('token', 'Chosen!Pass1');
            expect(usersService.update).toHaveBeenCalledWith(
                { email: 'member@acme.example', status },
                {
                    status: STATUS.ACTIVE,
                    emailVerifiedAt: expect.any(Date),
                    emailVerifiedBy: 'email',
                    password: 'new-hash',
                },
            );
        },
    );

    // 400, not 401: the web reads a 401 here as "sign in required".
    it('answers 400, not 500, for an invalid token', async () => {
        const { useCase } = makeSut(
            null,
            jest.fn().mockRejectedValue(new Error('jwt malformed')),
        );
        await expect(
            useCase.execute('not-a-link', 'Chosen!Pass1'),
        ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('answers 400 for a missing token', async () => {
        const { useCase } = makeSut(null);
        await expect(useCase.execute(undefined)).rejects.toBeInstanceOf(
            BadRequestException,
        );
    });
});

describe('reset-password reports an invalid link as an error', () => {
    const makeSut = (
        verify: jest.Mock,
        updated: unknown = {},
        account: unknown = { uuid: 'user-1', status: STATUS.ACTIVE },
    ) => {
        const authService = {
            verifyForgotPassToken: verify,
            hashPassword: jest.fn().mockResolvedValue('hash'),
            revokeSessions: jest.fn().mockResolvedValue(undefined),
        };
        const usersService = {
            findOne: jest.fn().mockResolvedValue(account),
            update: jest.fn().mockResolvedValue(updated),
        };
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const { ResetPasswordUseCase } = require('./resetPasswordUseCase');
        return {
            useCase: new ResetPasswordUseCase(
                authService as any,
                usersService as any,
            ),
            usersService,
            authService,
        };
    };

    it('ends the sessions of the account whose password changed', async () => {
        const { useCase, authService } = makeSut(
            jest.fn().mockResolvedValue({
                email: 'member@acme.example',
                uuid: 'user-1',
                matchedPasswordHash: 'old-hash',
            }),
            { uuid: 'user-1' },
        );
        await useCase.execute('valid', 'NewPass#123');
        expect(authService.revokeSessions).toHaveBeenCalledWith('user-1');
    });

    it('rejects an invalid or expired link with a 400 and changes nothing', async () => {
        const { useCase, usersService } = makeSut(
            jest
                .fn()
                .mockRejectedValue(new UnauthorizedException('jwt expired')),
        );
        await expect(
            useCase.execute('not-a-link', 'NewPass#123'),
        ).rejects.toBeInstanceOf(BadRequestException);
        expect(usersService.update).not.toHaveBeenCalled();
    });

    it('does not report a failed account lookup as a bad link', async () => {
        const outage = new Error('connection refused');
        const { useCase, usersService } = makeSut(
            jest.fn().mockRejectedValue(outage),
        );
        await expect(useCase.execute('valid', 'NewPass#123')).rejects.toBe(
            outage,
        );
        expect(usersService.update).not.toHaveBeenCalled();
    });

    it('writes only while the account still has the password the link was checked against', async () => {
        const { useCase, usersService } = makeSut(
            jest.fn().mockResolvedValue({
                email: 'member@acme.example',
                uuid: 'user-1',
                matchedPasswordHash: 'old-hash',
            }),
        );
        await expect(useCase.execute('valid', 'NewPass#123')).resolves.toEqual({
            message: 'Password reset done',
        });
        expect(usersService.findOne).toHaveBeenCalledWith({
            uuid: 'user-1',
            password: 'old-hash',
        });
        expect(usersService.update).toHaveBeenCalledWith(
            { uuid: 'user-1', password: 'old-hash', status: STATUS.ACTIVE },
            // The link reached the inbox: the reset is also proof of the email.
            {
                password: 'hash',
                emailVerifiedAt: expect.any(Date),
                emailVerifiedBy: 'email',
            },
        );
    });

    it('refuses a link whose password was already changed, writing nothing', async () => {
        const { useCase, usersService } = makeSut(
            jest.fn().mockResolvedValue({
                email: 'member@acme.example',
                uuid: 'user-1',
                matchedPasswordHash: 'old-hash',
            }),
            {},
            null,
        );
        await expect(
            useCase.execute('valid', 'NewPass#123'),
        ).rejects.toBeInstanceOf(BadRequestException);
        expect(usersService.update).not.toHaveBeenCalled();
    });

    it('refuses the second of two concurrent uses of one link', async () => {
        const { useCase, authService } = makeSut(
            jest.fn().mockResolvedValue({
                email: 'member@acme.example',
                uuid: 'user-1',
                matchedPasswordHash: 'old-hash',
            }),
            null,
        );
        await expect(
            useCase.execute('valid', 'NewPass#123'),
        ).rejects.toBeInstanceOf(BadRequestException);
        expect(authService.revokeSessions).not.toHaveBeenCalled();
    });

    it.each([STATUS.PENDING, STATUS.PENDING_EMAIL])(
        'activates a %s account, since the link reaching the inbox is the proof it waited on',
        async (status) => {
            const { useCase, usersService } = makeSut(
                jest.fn().mockResolvedValue({
                    email: 'member@acme.example',
                    uuid: 'user-1',
                    matchedPasswordHash: 'old-hash',
                }),
                { uuid: 'user-1', status: STATUS.ACTIVE },
                { uuid: 'user-1', status },
            );
            await useCase.execute('valid', 'NewPass#123');
            // One write: the password and the activation land together, and
            // only while the status is still the one that was read.
            expect(usersService.update).toHaveBeenCalledTimes(1);
            expect(usersService.update).toHaveBeenCalledWith(
                { uuid: 'user-1', password: 'old-hash', status },
                {
                    password: 'hash',
                    emailVerifiedAt: expect.any(Date),
                    emailVerifiedBy: 'email',
                    status: STATUS.ACTIVE,
                },
            );
        },
    );

    it.each([STATUS.ACTIVE, STATUS.INACTIVE, STATUS.REMOVED])(
        'leaves the status of a %s account as it is',
        async (status) => {
            const { useCase, usersService } = makeSut(
                jest.fn().mockResolvedValue({
                    email: 'member@acme.example',
                    uuid: 'user-1',
                    matchedPasswordHash: 'old-hash',
                }),
                { uuid: 'user-1', status },
                { uuid: 'user-1', status },
            );
            await useCase.execute('valid', 'NewPass#123');
            expect(usersService.update).toHaveBeenCalledTimes(1);
            // No status in the write: the account keeps the one it has.
            expect(usersService.update).toHaveBeenCalledWith(
                { uuid: 'user-1', password: 'old-hash', status },
                {
                    password: 'hash',
                    emailVerifiedAt: expect.any(Date),
                    emailVerifiedBy: 'email',
                },
            );
        },
    );

    it('changes the password for a valid link', async () => {
        const { useCase, usersService } = makeSut(
            jest.fn().mockResolvedValue({ email: 'member@acme.example' }),
        );
        await expect(useCase.execute('valid', 'NewPass#123')).resolves.toEqual({
            message: 'Password reset done',
        });
        expect(usersService.update).toHaveBeenCalledWith(
            { email: 'member@acme.example', status: STATUS.ACTIVE },
            {
                password: 'hash',
                emailVerifiedAt: expect.any(Date),
                emailVerifiedBy: 'email',
            },
        );
    });
});
