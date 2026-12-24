jest.mock('@libs/ee/configs/environment', () => ({
    environment: { API_CLOUD_MODE: true },
}));

import { environment } from '@libs/ee/configs/environment';
import { STATUS } from '@libs/core/infrastructure/config/types/database/status.type';

import { SSOLoginUseCase } from '../sso-login.use-case';
import { SSOLoginRejection } from '../../utils/sso-error.util';

const ORG = 'org-1';

const config = (organizationId: string, domains: string[]) => ({
    active: true,
    domains,
    organization: { uuid: organizationId },
});

const makeSut = (
    domains: string[],
    activeConfigsForDomain: ReturnType<typeof config>[],
) => {
    const authService = {
        validateUser: jest.fn().mockResolvedValue(undefined),
        login: jest.fn().mockResolvedValue({
            accessToken: 'access',
            refreshToken: 'refresh',
        }),
        hashPassword: jest.fn(),
        revokeSessions: jest.fn(),
    };
    const signUpUseCase = {
        execute: jest.fn().mockResolvedValue({
            uuid: 'u-new',
            status: STATUS.ACTIVE,
            organization: { uuid: ORG },
        }),
    };
    const ssoConfigService = {
        findOne: jest.fn().mockResolvedValue(config(ORG, domains)),
        find: jest.fn().mockResolvedValue(activeConfigsForDomain),
    };
    const useCase = new SSOLoginUseCase(
        authService as any,
        signUpUseCase as any,
        { update: jest.fn() } as any,
        { userLoggedIn: jest.fn() } as any,
        ssoConfigService as any,
    );
    return { useCase, authService, signUpUseCase, ssoConfigService };
};

const profile = (email: string) => ({ email, firstName: 'A', lastName: 'B' });

describe('SSOLoginUseCase domain rules', () => {
    beforeEach(() => {
        (environment as any).API_CLOUD_MODE = true;
    });

    it('signs in on a domain only this organization holds', async () => {
        const { useCase, signUpUseCase } = makeSut(
            ['acme.com'],
            [config(ORG, ['acme.com'])],
        );

        await expect(
            useCase.execute(profile('dev@acme.com'), ORG),
        ).resolves.toEqual(expect.objectContaining({ accessToken: 'access' }));
        expect(signUpUseCase.execute).toHaveBeenCalled();
    });

    it.each(['gmail.com', 'outlook.com'])(
        'refuses a configuration saved with the public domain %s, creating no account',
        async (domain) => {
            const { useCase, signUpUseCase, authService } = makeSut(
                [domain],
                [config(ORG, [domain])],
            );

            await expect(
                useCase.execute(profile(`someone@${domain}`), ORG),
            ).rejects.toMatchObject({
                rejection: SSOLoginRejection.EMAIL_DOMAIN_NOT_ALLOWED,
            });
            expect(signUpUseCase.execute).not.toHaveBeenCalled();
            expect(authService.login).not.toHaveBeenCalled();
        },
    );

    it('refuses a domain another organization’s active SSO also holds', async () => {
        const { useCase, signUpUseCase, authService } = makeSut(
            ['acme.com'],
            [config(ORG, ['acme.com']), config('org-2', ['acme.com'])],
        );

        await expect(
            useCase.execute(profile('dev@acme.com'), ORG),
        ).rejects.toMatchObject({
            rejection: SSOLoginRejection.EMAIL_DOMAIN_NOT_ALLOWED,
        });
        expect(signUpUseCase.execute).not.toHaveBeenCalled();
        expect(authService.login).not.toHaveBeenCalled();
    });

    it('keeps self-hosted as it was: its own domain rules do not apply', async () => {
        (environment as any).API_CLOUD_MODE = false;
        const { useCase, ssoConfigService } = makeSut(
            ['gmail.com'],
            [config(ORG, ['gmail.com']), config('org-2', ['gmail.com'])],
        );

        await expect(
            useCase.execute(profile('someone@gmail.com'), ORG),
        ).resolves.toEqual(expect.objectContaining({ accessToken: 'access' }));
        expect(ssoConfigService.find).not.toHaveBeenCalled();
    });
});
