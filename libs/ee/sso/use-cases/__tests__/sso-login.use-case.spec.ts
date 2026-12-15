import { AuthProvider } from '@libs/core/domain/enums/auth-provider.enum';
import { STATUS } from '@libs/core/infrastructure/config/types/database/status.type';

import { SSOLoginUseCase } from '../sso-login.use-case';
import { SSOLoginRejection } from '../../utils/sso-error.util';

describe('SSOLoginUseCase', () => {
    const email = 'sso-user@kodus-test.com';
    const organizationId = 'org-1';
    const profile = { email, firstName: 'Sso', lastName: 'User' };
    const tokens = { accessToken: 'access', refreshToken: 'refresh' };

    const makeSut = () => {
        const authService = {
            validateUser: jest.fn(),
            login: jest.fn().mockResolvedValue(tokens),
            hashPassword: jest.fn().mockResolvedValue('rotated-hash'),
            revokeSessions: jest.fn().mockResolvedValue(undefined),
        };

        const signUpUseCase = {
            execute: jest.fn(),
        };

        const usersService = {
            update: jest.fn(),
        };

        const ssoConfigService = {
            findOne: jest.fn().mockResolvedValue({
                active: true,
                domains: ['kodus-test.com'],
            }),
        };

        const useCase = new SSOLoginUseCase(
            authService as any,
            signUpUseCase as any,
            usersService as any,
            { userLoggedIn: jest.fn() } as any,
            ssoConfigService as any,
        );

        return {
            useCase,
            authService,
            signUpUseCase,
            usersService,
            ssoConfigService,
        };
    };

    it('creates a pre-verified (ACTIVE) user when the SSO identity is new', async () => {
        const { useCase, authService, signUpUseCase, usersService } = makeSut();

        authService.validateUser.mockResolvedValue(undefined);
        signUpUseCase.execute.mockResolvedValue({
            uuid: 'u-new',
            email,
            status: STATUS.ACTIVE,
            organization: { uuid: organizationId },
        });

        const result = await useCase.execute(profile, organizationId);

        expect(signUpUseCase.execute).toHaveBeenCalledWith(
            expect.objectContaining({ email }),
            { preVerified: true, organizationId },
        );
        // New users are already ACTIVE — no reconciliation needed.
        expect(usersService.update).not.toHaveBeenCalled();
        expect(authService.login).toHaveBeenCalledWith(
            expect.objectContaining({ status: STATUS.ACTIVE }),
            AuthProvider.SSO,
        );
        expect(result).toEqual(tokens);
    });

    it('does not change the status of an existing ACTIVE user', async () => {
        const { useCase, authService, usersService } = makeSut();

        authService.validateUser.mockResolvedValue({
            uuid: 'u-1',
            email,
            status: STATUS.ACTIVE,
            emailVerifiedAt: new Date(),
            organization: { uuid: organizationId },
        });

        await useCase.execute(profile, organizationId);

        expect(usersService.update).not.toHaveBeenCalled();
        expect(authService.login).toHaveBeenCalledWith(
            expect.objectContaining({ status: STATUS.ACTIVE }),
            AuthProvider.SSO,
        );
    });

    // --- Regression: the Azure AD "Confirm your email" bug ---
    // An existing user whose email was never confirmed (status PENDING /
    // PENDING_EMAIL) logs in through the IdP. SSO authentication is itself
    // proof of email ownership, so the token minted now must already carry
    // status=ACTIVE. Otherwise the web middleware reads `pending` from the
    // JWT and redirects to /confirm-email.
    it.each([STATUS.PENDING, STATUS.PENDING_EMAIL])(
        'reconciles an existing %s user to ACTIVE on SSO login',
        async (initialStatus) => {
            const { useCase, authService, usersService } = makeSut();

            // 1st call: the stale PENDING entity. 2nd call: the re-fetch
            // after the status is persisted, now ACTIVE.
            authService.validateUser
                .mockResolvedValueOnce({
                    uuid: 'u-1',
                    email,
                    status: initialStatus,
                    organization: { uuid: organizationId },
                })
                .mockResolvedValueOnce({
                    uuid: 'u-1',
                    email,
                    status: STATUS.ACTIVE,
                    organization: { uuid: organizationId },
                });

            await useCase.execute(profile, organizationId);

            // Persisted so future logins / token refreshes stay ACTIVE.
            // The password set before the proof stops working.
            expect(usersService.update).toHaveBeenCalledWith(
                { uuid: 'u-1' },
                {
                    status: STATUS.ACTIVE,
                    emailVerifiedAt: expect.any(Date),
                    password: 'rotated-hash',
                },
            );
            expect(authService.revokeSessions).toHaveBeenCalledWith('u-1');
            // Re-fetched (not spread/mutated) so the entity stays intact.
            expect(authService.validateUser).toHaveBeenCalledTimes(2);
            // And the token minted right now already reflects ACTIVE.
            expect(authService.login).toHaveBeenCalledWith(
                expect.objectContaining({ status: STATUS.ACTIVE }),
                AuthProvider.SSO,
            );
        },
    );

    // `validateUser` returns a UserEntity whose `status` is a read-only
    // getter and whose relations (organization) are non-enumerable — so it
    // can be neither mutated nor spread. Reconciliation must re-fetch the
    // entity so `authService.login` → createToken gets a usable object
    // (status ACTIVE *and* organization intact). Regression for the e2e
    // failures "which has only a getter" / "reading 'uuid'".
    it('re-fetches the entity (status + organization intact) when reconciling', async () => {
        const { useCase, authService } = makeSut();

        const makeEntity = (status: STATUS) => {
            const u: Record<string, unknown> = { uuid: 'u-1', email };
            Object.defineProperty(u, 'status', {
                get: () => status, // read-only, like the entity getter
                enumerable: true,
                configurable: true,
            });
            Object.defineProperty(u, 'organization', {
                value: { uuid: organizationId },
                enumerable: false, // relation, not spread-copied
                writable: false,
                configurable: true,
            });
            return u;
        };

        authService.validateUser
            .mockResolvedValueOnce(makeEntity(STATUS.PENDING))
            .mockResolvedValueOnce(makeEntity(STATUS.ACTIVE));

        await useCase.execute(profile, organizationId);

        const loggedInUser = authService.login.mock.calls[0][0];
        expect(loggedInUser.organization).toEqual({ uuid: organizationId });
        expect(loggedInUser.status).toBe(STATUS.ACTIVE);
    });

    it('never signs anyone into an organization being deleted', async () => {
        const { useCase, authService, signUpUseCase } = makeSut();
        (useCase as any).deletionGuard = {
            isDeleting: jest.fn().mockResolvedValue(true),
        };
        authService.validateUser.mockResolvedValue(undefined);

        await expect(useCase.execute(profile, organizationId)).rejects.toThrow(
            /being deleted/,
        );
        expect(signUpUseCase.execute).not.toHaveBeenCalled();
        expect(authService.login).not.toHaveBeenCalled();
    });

    /**
     * An organization's IdP signs in only accounts of that organization whose
     * email domain the organization configured.
     */
    describe('an organization IdP only signs into its own accounts', () => {
        it('refuses an assertion for an account of another organization', async () => {
            const { useCase, authService } = makeSut();
            authService.validateUser.mockResolvedValue({
                uuid: 'member',
                email,
                status: STATUS.ACTIVE,
                organization: { uuid: 'org-member' },
            });

            await expect(
                useCase.execute(profile, organizationId),
            ).rejects.toMatchObject({
                rejection: SSOLoginRejection.ACCOUNT_OTHER_ORGANIZATION,
                message: 'SSO account belongs to another organization',
            });
            expect(authService.login).not.toHaveBeenCalled();
        });

        it('refuses an email whose domain this organization did not configure', async () => {
            const { useCase, authService, signUpUseCase } = makeSut();

            await expect(
                useCase.execute(
                    { ...profile, email: 'ceo@customer.example' },
                    organizationId,
                ),
            ).rejects.toMatchObject({
                rejection: SSOLoginRejection.EMAIL_DOMAIN_NOT_ALLOWED,
                message:
                    'SSO email domain is not configured for this organization',
            });
            expect(authService.validateUser).not.toHaveBeenCalled();
            expect(signUpUseCase.execute).not.toHaveBeenCalled();
            expect(authService.login).not.toHaveBeenCalled();
        });

        it('refuses a switched-off SSO configuration', async () => {
            const { useCase, authService, ssoConfigService } = makeSut();
            ssoConfigService.findOne.mockResolvedValue({
                active: false,
                domains: ['kodus-test.com'],
            });

            await expect(
                useCase.execute(profile, organizationId),
            ).rejects.toThrow('SSO config not found');
            expect(authService.login).not.toHaveBeenCalled();
        });

        it('matches the domain case-insensitively', async () => {
            const { useCase, authService } = makeSut();
            authService.validateUser.mockResolvedValue({
                uuid: 'u-1',
                email,
                status: STATUS.ACTIVE,
                organization: { uuid: organizationId },
            });

            await expect(
                useCase.execute(
                    { ...profile, email: 'SSO-User@Kodus-Test.com' },
                    organizationId,
                ),
            ).resolves.toEqual(tokens);
        });
    });

    it('records the email proof on an ACTIVE account that lacked it, keeping its status', async () => {
        const { useCase, authService, usersService } = makeSut();
        const existing = {
            uuid: 'u-1',
            email,
            status: STATUS.ACTIVE,
            emailVerifiedAt: null,
            organization: { uuid: organizationId },
        };
        authService.validateUser.mockResolvedValue(existing);

        await useCase.execute(profile, organizationId);

        expect(usersService.update).toHaveBeenCalledWith(
            { uuid: 'u-1' },
            {
                status: STATUS.ACTIVE,
                emailVerifiedAt: expect.any(Date),
                password: 'rotated-hash',
            },
        );
        expect(authService.revokeSessions).toHaveBeenCalledWith('u-1');
    });

    it('keeps the password of a pending account that already proved its email', async () => {
        const { useCase, authService, usersService } = makeSut();
        authService.validateUser.mockResolvedValue({
            uuid: 'u-1',
            email,
            status: STATUS.PENDING_EMAIL,
            emailVerifiedAt: new Date('2026-01-01T00:00:00Z'),
            organization: { uuid: organizationId },
        });

        await useCase.execute(profile, organizationId);

        expect(usersService.update).toHaveBeenCalledWith(
            { uuid: 'u-1' },
            {
                status: STATUS.ACTIVE,
                emailVerifiedAt: new Date('2026-01-01T00:00:00Z'),
            },
        );
        expect(authService.revokeSessions).not.toHaveBeenCalled();
    });
    it.each([
        [STATUS.INACTIVE, SSOLoginRejection.ACCOUNT_INACTIVE],
        [STATUS.REMOVED, SSOLoginRejection.ACCOUNT_REMOVED],
    ])(
        'refuses a %s account without recording a proof or changing its password',
        async (status, rejection) => {
            const { useCase, authService, usersService } = makeSut();
            authService.validateUser.mockResolvedValue({
                uuid: 'u-1',
                email,
                status,
                emailVerifiedAt: null,
                organization: { uuid: organizationId },
            });

            // Its own rejection, so the sign-in page names the account
            // status instead of blaming the SSO setup.
            await expect(
                useCase.execute(profile, organizationId),
            ).rejects.toMatchObject({ rejection });
            expect(usersService.update).not.toHaveBeenCalled();
            expect(authService.hashPassword).not.toHaveBeenCalled();
            expect(authService.revokeSessions).not.toHaveBeenCalled();
            expect(authService.login).not.toHaveBeenCalled();
        },
    );
});
