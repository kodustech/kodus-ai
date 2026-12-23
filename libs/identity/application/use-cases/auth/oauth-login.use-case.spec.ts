import {
    BadRequestException,
    ForbiddenException,
    UnauthorizedException,
} from '@nestjs/common';

import { AuthProvider } from '@libs/core/domain/enums/auth-provider.enum';
import { STATUS } from '@libs/core/infrastructure/config/types/database/status.type';

import { UserEntity } from '@libs/identity/domain/user/entities/user.entity';

import { OAuthLoginUseCase } from './oauth-login.use-case';

/**
 * Provider token gating — `/auth/oauth` issued a JWT based only on a
 * client-supplied email, never validating the OAuth token against the
 * provider. The use case must now (1) verify the token with the provider and
 * (2) key the account off the provider-returned email, never the request body.
 */
describe('OAuthLoginUseCase — provider token gating', () => {
    const makeDeps = () => {
        const authService = {
            verifyOAuthProviderEmail: jest.fn(),
            validateUser: jest.fn(),
            login: jest.fn(),
            hashPassword: jest.fn().mockResolvedValue('rotated-hash'),
            revokeSessions: jest.fn().mockResolvedValue(undefined),
        };
        const signUpUseCase = { execute: jest.fn() };
        const telemetry = { userLoggedIn: jest.fn() };
        const usersService = { update: jest.fn().mockResolvedValue({}) };
        const useCase = new OAuthLoginUseCase(
            authService as any,
            signUpUseCase as any,
            telemetry as any,
            usersService as any,
        );
        return { useCase, authService, signUpUseCase, telemetry, usersService };
    };

    it('rejects when the provider token cannot be verified — no JWT issued', async () => {
        const { useCase, authService, signUpUseCase } = makeDeps();
        authService.verifyOAuthProviderEmail.mockRejectedValue(
            new UnauthorizedException('bad token'),
        );

        await expect(
            useCase.execute(
                'Any Name',
                'victim@example.com',
                'completely_fake',
                AuthProvider.GITHUB,
            ),
        ).rejects.toBeInstanceOf(UnauthorizedException);

        expect(authService.login).not.toHaveBeenCalled();
        expect(signUpUseCase.execute).not.toHaveBeenCalled();
        // The provider token (not the body email) is what gets verified, in
        // (provider, token) order — swapping or dropping it must fail here.
        expect(authService.verifyOAuthProviderEmail).toHaveBeenCalledWith(
            AuthProvider.GITHUB,
            'completely_fake',
        );
    });

    it('keys the account off the provider email, not the request body', async () => {
        const { useCase, authService } = makeDeps();
        // Attacker claims the victim's email in the body, but the token the
        // provider validates belongs to attacker@evil.com.
        authService.verifyOAuthProviderEmail.mockResolvedValue({
            email: 'attacker@evil.com',
            name: 'Attacker',
            emailVerified: true,
        });
        authService.validateUser.mockResolvedValue({
            uuid: 'u1',
            organization: { uuid: 'o1' },
        });
        authService.login.mockResolvedValue({
            accessToken: 'a',
            refreshToken: 'r',
        });

        const out = await useCase.execute(
            'Victim',
            'victim@example.com', // body email — must be ignored
            'valid_token',
            AuthProvider.GITHUB,
        );

        expect(authService.verifyOAuthProviderEmail).toHaveBeenCalledWith(
            AuthProvider.GITHUB,
            'valid_token',
        );
        expect(authService.validateUser).toHaveBeenCalledWith({
            email: 'attacker@evil.com',
        });
        expect(out).toEqual({ accessToken: 'a', refreshToken: 'r' });
    });

    it('auto-registers with the verified email when the user is new', async () => {
        const { useCase, authService, signUpUseCase } = makeDeps();
        authService.verifyOAuthProviderEmail.mockResolvedValue({
            email: 'new@example.com',
            name: 'New User',
        });
        authService.validateUser.mockResolvedValue(undefined);
        signUpUseCase.execute.mockResolvedValue({
            uuid: 'u2',
            organization: { uuid: 'o2' },
        });
        authService.login.mockResolvedValue({
            accessToken: 'a',
            refreshToken: 'r',
        });

        await useCase.execute(
            'ignored',
            'body@example.com',
            'valid_token',
            AuthProvider.GITHUB,
        );

        expect(signUpUseCase.execute).toHaveBeenCalledWith(
            expect.objectContaining({ email: 'new@example.com' }),
            expect.anything(),
        );
    });

    describe('sign-up refused', () => {
        const newUser = () => {
            const deps = makeDeps();
            deps.authService.verifyOAuthProviderEmail.mockResolvedValue({
                email: 'someone@mailinator.com',
                name: 'Someone',
            });
            deps.authService.validateUser.mockResolvedValue(null);
            return deps;
        };

        it('passes a disposable email refusal through, so the web can say why', async () => {
            const { useCase, signUpUseCase, authService } = newUser();
            const refusal = new BadRequestException({
                message:
                    'Disposable email addresses cannot be used to sign up.',
                error_key: 'DISPOSABLE_EMAIL',
            });
            signUpUseCase.execute.mockRejectedValue(refusal);

            await expect(
                useCase.execute(
                    'Someone',
                    'someone@mailinator.com',
                    'valid_token',
                    AuthProvider.GITHUB,
                ),
            ).rejects.toBe(refusal);
            expect(authService.login).not.toHaveBeenCalled();
        });

        it('keeps any other sign-up failure a plain unauthorized', async () => {
            const { useCase, signUpUseCase } = newUser();
            signUpUseCase.execute.mockRejectedValue(
                new BadRequestException({
                    message: 'Something else',
                    error_key: 'OTHER',
                }),
            );

            await expect(
                useCase.execute(
                    'Someone',
                    'someone@mailinator.com',
                    'valid_token',
                    AuthProvider.GITHUB,
                ),
            ).rejects.toEqual(
                new UnauthorizedException('api.users.unauthorized'),
            );
        });
    });

    describe('first touch', () => {
        const firstTouch = { utm_source: 'google', gclid: 'TEST' };

        it('passes the attribution to the signup that creates the organization', async () => {
            const { useCase, authService, signUpUseCase } = makeDeps();
            authService.verifyOAuthProviderEmail.mockResolvedValue({
                email: 'new@example.com',
                name: 'New User',
            });
            authService.validateUser.mockResolvedValue(undefined);
            signUpUseCase.execute.mockResolvedValue({
                uuid: 'u2',
                organization: { uuid: 'o2' },
            });
            authService.login.mockResolvedValue({
                accessToken: 'a',
                refreshToken: 'r',
            });

            await useCase.execute(
                'New User',
                'new@example.com',
                'valid_token',
                AuthProvider.GITHUB,
                firstTouch,
            );

            expect(signUpUseCase.execute).toHaveBeenCalledWith(
                expect.objectContaining({ firstTouch }),
                expect.anything(),
            );
        });

        it('ignores it on a later login of an existing user', async () => {
            const { useCase, authService, signUpUseCase } = makeDeps();
            authService.verifyOAuthProviderEmail.mockResolvedValue({
                email: 'known@example.com',
                name: 'Known',
                emailVerified: true,
            });
            authService.validateUser.mockResolvedValue({
                uuid: 'u1',
                organization: { uuid: 'o1' },
            });
            authService.login.mockResolvedValue({
                accessToken: 'a',
                refreshToken: 'r',
            });

            await useCase.execute(
                'Known',
                'known@example.com',
                'valid_token',
                AuthProvider.GITHUB,
                { utm_source: 'linkedin' },
            );

            expect(signUpUseCase.execute).not.toHaveBeenCalled();
        });
    });

    describe('email proof', () => {
        const loginOk = (authService: any) =>
            authService.login.mockResolvedValue({
                accessToken: 'a',
                refreshToken: 'r',
            });

        it.each([true, false])(
            'creates the account as verified only when the provider vouches for the email (%s)',
            async (emailVerified) => {
                const { useCase, authService, signUpUseCase } = makeDeps();
                authService.verifyOAuthProviderEmail.mockResolvedValue({
                    email: 'new@example.com',
                    name: 'New',
                    emailVerified,
                });
                authService.validateUser.mockResolvedValue(undefined);
                signUpUseCase.execute.mockResolvedValue({
                    uuid: 'u2',
                    organization: { uuid: 'o2' },
                });
                loginOk(authService);

                await useCase.execute(
                    'New',
                    'new@example.com',
                    'valid_token',
                    AuthProvider.GITLAB,
                );

                expect(signUpUseCase.execute).toHaveBeenCalledWith(
                    expect.anything(),
                    { emailProven: emailVerified },
                );
            },
        );

        it.each([
            [STATUS.ACTIVE, STATUS.ACTIVE],
            [STATUS.PENDING, STATUS.ACTIVE],
            [STATUS.PENDING_EMAIL, STATUS.ACTIVE],
        ])(
            'records the proof on an existing %s account, which signs in as %s',
            async (status, signedInAs) => {
                const { useCase, authService, usersService } = makeDeps();
                authService.verifyOAuthProviderEmail.mockResolvedValue({
                    email: 'known@example.com',
                    emailVerified: true,
                });
                // The repository hands back a UserEntity, whose fields are
                // getters: the account is read again after the write.
                const stored = (s: STATUS, emailVerifiedAt: Date | null) =>
                    UserEntity.create({
                        uuid: 'u1',
                        email: 'known@example.com',
                        status: s,
                        organization: { uuid: 'o1' },
                        emailVerifiedAt,
                    });
                authService.validateUser
                    .mockResolvedValueOnce(stored(status, null))
                    .mockResolvedValueOnce(stored(signedInAs, new Date()));
                loginOk(authService);

                await useCase.execute(
                    'Known',
                    'known@example.com',
                    'valid_token',
                    AuthProvider.GITHUB,
                );

                // The password set before the proof stops working.
                expect(usersService.update).toHaveBeenCalledWith(
                    { uuid: 'u1', status },
                    {
                        status: signedInAs,
                        emailVerifiedAt: expect.any(Date),
                        emailVerifiedBy: 'oauth',
                        password: 'rotated-hash',
                    },
                );
                expect(authService.revokeSessions).toHaveBeenCalledWith('u1');
                const signedIn = authService.login.mock.calls[0][0];
                expect(signedIn.uuid).toBe('u1');
                expect(signedIn.organization).toEqual({ uuid: 'o1' });
                expect(signedIn.status).toBe(signedInAs);
            },
        );

        it.each([STATUS.INACTIVE, STATUS.REMOVED])(
            'refuses a %s account without recording a proof or changing its password',
            async (status) => {
                const { useCase, authService, usersService } = makeDeps();
                authService.verifyOAuthProviderEmail.mockResolvedValue({
                    email: 'known@example.com',
                    emailVerified: true,
                });
                authService.validateUser.mockResolvedValue(
                    UserEntity.create({
                        uuid: 'u1',
                        email: 'known@example.com',
                        status,
                        organization: { uuid: 'o1' },
                        emailVerifiedAt: null,
                        emailVerifiedBy: 'oauth',
                    }),
                );
                loginOk(authService);

                await expect(
                    useCase.execute(
                        'Known',
                        'known@example.com',
                        'valid_token',
                        AuthProvider.GITHUB,
                    ),
                ).rejects.toThrow(
                    new UnauthorizedException('api.users.unauthorized'),
                );
                expect(usersService.update).not.toHaveBeenCalled();
                expect(authService.hashPassword).not.toHaveBeenCalled();
                expect(authService.revokeSessions).not.toHaveBeenCalled();
                expect(authService.login).not.toHaveBeenCalled();
            },
        );

        it('keeps the session status when the proof was not written', async () => {
            const { useCase, authService, usersService } = makeDeps();
            usersService.update.mockResolvedValue(undefined);
            authService.verifyOAuthProviderEmail.mockResolvedValue({
                email: 'known@example.com',
                emailVerified: true,
            });
            authService.validateUser.mockResolvedValue({
                uuid: 'u1',
                status: STATUS.PENDING_EMAIL,
                organization: { uuid: 'o1' },
                emailVerifiedAt: null,
                emailVerifiedBy: 'oauth',
            });
            loginOk(authService);

            await useCase.execute(
                'Known',
                'known@example.com',
                'valid_token',
                AuthProvider.GITHUB,
            );

            expect(authService.login.mock.calls[0][0].status).toBe(
                STATUS.PENDING_EMAIL,
            );
            expect(authService.revokeSessions).not.toHaveBeenCalled();
        });

        it('leaves an already proven account and its password alone', async () => {
            const { useCase, authService, usersService } = makeDeps();
            authService.verifyOAuthProviderEmail.mockResolvedValue({
                email: 'known@example.com',
                emailVerified: true,
            });
            authService.validateUser.mockResolvedValue({
                uuid: 'u1',
                status: STATUS.ACTIVE,
                organization: { uuid: 'o1' },
                emailVerifiedAt: new Date('2026-01-01T00:00:00Z'),
            });
            loginOk(authService);

            await useCase.execute(
                'Known',
                'known@example.com',
                'valid_token',
                AuthProvider.GITHUB,
            );

            expect(usersService.update).not.toHaveBeenCalled();
            expect(authService.revokeSessions).not.toHaveBeenCalled();
        });

        it('refuses to sign in to an existing account when the provider does not vouch', async () => {
            const { useCase, authService, usersService } = makeDeps();
            authService.verifyOAuthProviderEmail.mockResolvedValue({
                email: 'known@example.com',
                emailVerified: false,
            });
            authService.validateUser.mockResolvedValue({
                uuid: 'u1',
                organization: { uuid: 'o1' },
                emailVerifiedAt: null,
                emailVerifiedBy: 'oauth',
            });
            loginOk(authService);

            await expect(
                useCase.execute(
                    'Known',
                    'known@example.com',
                    'valid_token',
                    AuthProvider.GITLAB,
                ),
            ).rejects.toThrow(
                new UnauthorizedException('api.users.unauthorized'),
            );
            expect(usersService.update).not.toHaveBeenCalled();
            expect(authService.login).not.toHaveBeenCalled();
        });

        it('passes an invite-only refusal through instead of a 401', async () => {
            const { useCase, authService, signUpUseCase } = makeDeps();
            authService.verifyOAuthProviderEmail.mockResolvedValue({
                email: 'new@example.com',
                emailVerified: true,
            });
            authService.validateUser.mockResolvedValue(undefined);
            const refusal = new ForbiddenException({
                message: 'invite only',
                error_key: 'SIGNUP_INVITE_ONLY',
            });
            signUpUseCase.execute.mockRejectedValue(refusal);

            await expect(
                useCase.execute(
                    'New',
                    'new@example.com',
                    'valid_token',
                    AuthProvider.GITHUB,
                ),
            ).rejects.toBe(refusal);
        });
    });
});
