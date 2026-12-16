import { BadRequestException, ForbiddenException } from '@nestjs/common';

import { OrganizationParametersKey } from '@libs/core/domain/enums';

jest.mock('@libs/ee/configs/environment', () => ({
    environment: { API_CLOUD_MODE: false },
}));
import { environment } from '@libs/ee/configs/environment';

import { CreateOrUpdateOrganizationParametersUseCase } from './create-or-update.use-case';

/**
 * Auto-join invites everyone who signs up with a listed domain, so a domain
 * added now must be the requester's own email domain, as in the web.
 */
describe('auto-join can only be opened to the requester’s own domain', () => {
    const org = { organizationId: 'org-1' } as any;
    const ENV_KEYS = ['API_NOTIFICATION_EMAIL_PROVIDER', 'API_SMTP_HOST'];
    const savedEnv: Record<string, string | undefined> = {};

    beforeEach(() => {
        for (const key of ENV_KEYS) {
            savedEnv[key] = process.env[key];
            delete process.env[key];
        }
        process.env.API_NOTIFICATION_EMAIL_PROVIDER = 'smtp';
        (environment as { API_CLOUD_MODE: boolean }).API_CLOUD_MODE = false;
    });

    afterEach(() => {
        for (const key of ENV_KEYS) {
            if (savedEnv[key] === undefined) delete process.env[key];
            else process.env[key] = savedEnv[key];
        }
        (environment as { API_CLOUD_MODE: boolean }).API_CLOUD_MODE = false;
    });

    const makeSut = (opts: {
        email?: string;
        emailVerifiedAt?: Date | null;
        saved?: string[] | null;
        savedEnabled?: boolean;
        noUser?: boolean;
    }) => {
        const createOrUpdateConfig = jest.fn().mockResolvedValue(true);
        const organizationParametersService = {
            findByKey: jest.fn().mockResolvedValue(
                opts.saved
                    ? {
                          configValue: {
                              enabled: opts.savedEnabled ?? true,
                              domains: opts.saved,
                          },
                      }
                    : null,
            ),
            createOrUpdateConfig,
        };
        const request = opts.noUser
            ? ({} as any)
            : ({
                  user: {
                      uuid: 'user-1',
                      email: opts.email ?? 'admin@acme.io',
                      emailVerifiedAt:
                          opts.emailVerifiedAt === undefined
                              ? new Date()
                              : opts.emailVerifiedAt,
                  },
              } as any);
        const useCase = new CreateOrUpdateOrganizationParametersUseCase(
            organizationParametersService as any,
            request,
            { emit: jest.fn() } as any,
            { organizationSettingsUpdated: jest.fn() } as any,
        );
        return { useCase, createOrUpdateConfig };
    };

    it('refuses opening the workspace to a domain that is not the admin’s', async () => {
        const { useCase, createOrUpdateConfig } = makeSut({
            email: 'admin@gmail.com',
        });

        await expect(
            useCase.execute(
                OrganizationParametersKey.AUTO_JOIN_CONFIG,
                { enabled: true, domains: ['acme.example'] },
                org,
            ),
        ).rejects.toBeInstanceOf(ForbiddenException);
        expect(createOrUpdateConfig).not.toHaveBeenCalled();
    });

    it.each([
        ['invalid email format', 'not-an-email'],
        ['quotes in email', '"admin"@acme.io'],
        ['extra @ symbol', 'admin@a@b.io'],
    ])(
        'refuses adding a domain when requester has %s',
        async (_label, email) => {
            const { useCase, createOrUpdateConfig } = makeSut({ email });

            await expect(
                useCase.execute(
                    OrganizationParametersKey.AUTO_JOIN_CONFIG,
                    { enabled: true, domains: ['acme.io'] },
                    org,
                ),
            ).rejects.toBeInstanceOf(ForbiddenException);
            expect(createOrUpdateConfig).not.toHaveBeenCalled();
        },
    );

    it.each([
        ['string instead of list', 'acme.io'],
        ['object instead of list', { domain: 'acme.io' }],
        ['non-string entries in list', ['acme.io', 42]],
    ])(
        'rejects auto-join config with %s',
        async (_label, invalidDomains) => {
            const { useCase, createOrUpdateConfig } = makeSut({
                email: 'admin@acme.io',
            });

            await expect(
                useCase.execute(
                    OrganizationParametersKey.AUTO_JOIN_CONFIG,
                    { enabled: true, domains: invalidDomains },
                    org,
                ),
            ).rejects.toBeInstanceOf(BadRequestException);
            expect(createOrUpdateConfig).not.toHaveBeenCalled();
        },
    );

    it('accepts the admin’s own domain, whatever its case', async () => {
        const { useCase, createOrUpdateConfig } = makeSut({
            email: 'admin@Acme.io',
        });

        await useCase.execute(
            OrganizationParametersKey.AUTO_JOIN_CONFIG,
            { enabled: true, domains: ['ACME.io'] },
            org,
        );
        expect(createOrUpdateConfig).toHaveBeenCalledWith(
            OrganizationParametersKey.AUTO_JOIN_CONFIG,
            { enabled: true, domains: ['acme.io'] },
            org,
        );
    });

    it('stores the domains the way they are matched: trimmed, lower case, once each', async () => {
        const { useCase, createOrUpdateConfig } = makeSut({
            email: 'admin@acme.io',
        });

        await useCase.execute(
            OrganizationParametersKey.AUTO_JOIN_CONFIG,
            { enabled: true, domains: [' acme.io', 'ACME.io ', ''] },
            org,
        );
        expect(createOrUpdateConfig).toHaveBeenCalledWith(
            OrganizationParametersKey.AUTO_JOIN_CONFIG,
            { enabled: true, domains: ['acme.io'] },
            org,
        );
    });

    it('keeps domains another admin already saved', async () => {
        const { useCase, createOrUpdateConfig } = makeSut({
            email: 'admin@acme.io',
            saved: ['acme-labs.com'],
        });

        await useCase.execute(
            OrganizationParametersKey.AUTO_JOIN_CONFIG,
            { enabled: false, domains: ['acme-labs.com', 'acme.io'] },
            org,
        );
        expect(createOrUpdateConfig).toHaveBeenCalledWith(
            OrganizationParametersKey.AUTO_JOIN_CONFIG,
            { enabled: false, domains: ['acme-labs.com', 'acme.io'] },
            org,
        );
    });

    it('lets system callers without an HTTP user through', async () => {
        const { useCase, createOrUpdateConfig } = makeSut({ noUser: true });

        await useCase.execute(
            OrganizationParametersKey.AUTO_JOIN_CONFIG,
            { enabled: true, domains: ['acme.io'] },
            org,
        );
        expect(createOrUpdateConfig).toHaveBeenCalledWith(
            OrganizationParametersKey.AUTO_JOIN_CONFIG,
            { enabled: true, domains: ['acme.io'] },
            org,
        );
    });

    describe('auto-join email confirmation checks', () => {
        it('rejects adding a new domain when email is unconfirmed and email delivery is configured', async () => {
            process.env.API_SMTP_HOST = 'smtp.acme.io';
            const { useCase, createOrUpdateConfig } = makeSut({
                email: 'admin@acme.io',
                emailVerifiedAt: null,
            });

            await expect(
                useCase.execute(
                    OrganizationParametersKey.AUTO_JOIN_CONFIG,
                    { enabled: true, domains: ['acme.io'] },
                    org,
                ),
            ).rejects.toThrow(
                'Verify your email address before enabling or adding an auto-join domain',
            );
            expect(createOrUpdateConfig).not.toHaveBeenCalled();
        });

        it('rejects adding a new domain when email is unconfirmed in cloud mode', async () => {
            (environment as { API_CLOUD_MODE: boolean }).API_CLOUD_MODE = true;
            const { useCase, createOrUpdateConfig } = makeSut({
                email: 'admin@acme.io',
                emailVerifiedAt: null,
            });

            await expect(
                useCase.execute(
                    OrganizationParametersKey.AUTO_JOIN_CONFIG,
                    { enabled: true, domains: ['acme.io'] },
                    org,
                ),
            ).rejects.toBeInstanceOf(ForbiddenException);
            expect(createOrUpdateConfig).not.toHaveBeenCalled();
        });

        it('rejects enabling auto-join on already-saved domains when email is unconfirmed and email delivery is configured', async () => {
            process.env.API_SMTP_HOST = 'smtp.acme.io';
            const { useCase, createOrUpdateConfig } = makeSut({
                email: 'admin@acme.io',
                emailVerifiedAt: null,
                saved: ['acme.io'],
                savedEnabled: false,
            });

            await expect(
                useCase.execute(
                    OrganizationParametersKey.AUTO_JOIN_CONFIG,
                    { enabled: true, domains: ['acme.io'] },
                    org,
                ),
            ).rejects.toBeInstanceOf(ForbiddenException);
            expect(createOrUpdateConfig).not.toHaveBeenCalled();
        });

        it('allows enabling auto-join on already-saved domains when email is confirmed', async () => {
            process.env.API_SMTP_HOST = 'smtp.acme.io';
            const { useCase, createOrUpdateConfig } = makeSut({
                email: 'admin@acme.io',
                emailVerifiedAt: new Date(),
                saved: ['acme.io'],
                savedEnabled: false,
            });

            await useCase.execute(
                OrganizationParametersKey.AUTO_JOIN_CONFIG,
                { enabled: true, domains: ['acme.io'] },
                org,
            );
            expect(createOrUpdateConfig).toHaveBeenCalledWith(
                OrganizationParametersKey.AUTO_JOIN_CONFIG,
                { enabled: true, domains: ['acme.io'] },
                org,
            );
        });

        it('allows adding a new domain when email delivery is not configured on self-hosted', async () => {
            const { useCase, createOrUpdateConfig } = makeSut({
                email: 'admin@acme.io',
                emailVerifiedAt: null,
            });

            await useCase.execute(
                OrganizationParametersKey.AUTO_JOIN_CONFIG,
                { enabled: true, domains: ['acme.io'] },
                org,
            );
            expect(createOrUpdateConfig).toHaveBeenCalledWith(
                OrganizationParametersKey.AUTO_JOIN_CONFIG,
                { enabled: true, domains: ['acme.io'] },
                org,
            );
        });

        it('allows disabling or saving empty domains when email is unconfirmed', async () => {
            process.env.API_SMTP_HOST = 'smtp.acme.io';
            const { useCase, createOrUpdateConfig } = makeSut({
                email: 'admin@acme.io',
                emailVerifiedAt: null,
                saved: ['acme.io'],
            });

            await useCase.execute(
                OrganizationParametersKey.AUTO_JOIN_CONFIG,
                { enabled: false, domains: ['acme.io'] },
                org,
            );
            expect(createOrUpdateConfig).toHaveBeenCalledWith(
                OrganizationParametersKey.AUTO_JOIN_CONFIG,
                { enabled: false, domains: ['acme.io'] },
                org,
            );
        });
    });
});
