import { ForbiddenException } from '@nestjs/common';

import { OrganizationParametersKey } from '@libs/core/domain/enums';

import { CreateOrUpdateOrganizationParametersUseCase } from './create-or-update.use-case';

/**
 * Auto-join invites everyone who signs up with a listed domain, so a domain
 * added now must be the requester's own email domain, as in the web.
 */
describe('auto-join can only be opened to the requester’s own domain', () => {
    const org = { organizationId: 'org-1' } as any;

    const makeSut = (opts: {
        email?: string;
        saved?: string[] | null;
        noUser?: boolean;
    }) => {
        const createOrUpdateConfig = jest.fn().mockResolvedValue(true);
        const organizationParametersService = {
            findByKey: jest.fn().mockResolvedValue(
                opts.saved
                    ? {
                          configValue: {
                              enabled: true,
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
});
