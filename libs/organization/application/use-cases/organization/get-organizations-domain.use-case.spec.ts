import { OrganizationParametersKey } from '@libs/core/domain/enums';
import { Role } from '@libs/identity/domain/permissions/enums/permissions.enum';

import { GetOrganizationsByDomainUseCase } from './get-organizations-domain.use-case';

describe('GetOrganizationsByDomainUseCase', () => {
    const ENV_KEYS = [
        'API_SIGNUP_INVITE_ONLY',
        'API_NOTIFICATION_EMAIL_PROVIDER',
        'API_SMTP_HOST',
        'RESEND_API_KEY',
    ];
    const saved: Record<string, string | undefined> = {};
    beforeEach(() => {
        for (const key of ENV_KEYS) {
            saved[key] = process.env[key];
            delete process.env[key];
        }
    });
    afterEach(() => {
        for (const key of ENV_KEYS) {
            if (saved[key] === undefined) delete process.env[key];
            else process.env[key] = saved[key];
        }
    });

    const verified = (email?: string) => ({
        email,
        emailVerifiedAt: new Date(),
    });

    const build = () => {
        const organizationParametersService = {
            findByKeyAndValue: jest.fn().mockResolvedValue([
                {
                    configKey: OrganizationParametersKey.AUTO_JOIN_CONFIG,
                    configValue: { enabled: true, domains: ['acme.dev'] },
                    organization: { uuid: 'org-1' },
                },
            ]),
        };
        const organizationService = {
            findOne: jest.fn().mockResolvedValue({
                uuid: 'org-1',
                name: 'Acme',
                user: [{ role: Role.OWNER, email: 'owner@acme.dev' }],
            }),
        };
        const useCase = new GetOrganizationsByDomainUseCase(
            organizationService as any,
            organizationParametersService as any,
        );
        return { useCase, organizationParametersService };
    };

    // The list carries only what the choose-workspace screen shows.
    it('lists the organizations open to the requester email domain, without the owner email', async () => {
        const { useCase } = build();

        await expect(
            useCase.execute('ACME.dev', verified('dev@acme.dev')),
        ).resolves.toStrictEqual([{ uuid: 'org-1', name: 'Acme' }]);
    });

    it('matches a domain saved with surrounding spaces', async () => {
        const { useCase, organizationParametersService } = build();
        organizationParametersService.findByKeyAndValue.mockResolvedValue([
            {
                configKey: OrganizationParametersKey.AUTO_JOIN_CONFIG,
                configValue: { enabled: true, domains: [' acme.dev '] },
                organization: { uuid: 'org-1' },
            },
        ]);

        await expect(
            useCase.execute('acme.dev', verified('dev@acme.dev')),
        ).resolves.toStrictEqual([{ uuid: 'org-1', name: 'Acme' }]);
    });

    it('ignores stored auto-join entries whose domains field is not a list', async () => {
        const { useCase, organizationParametersService } = build();
        organizationParametersService.findByKeyAndValue.mockResolvedValue([
            {
                configKey: OrganizationParametersKey.AUTO_JOIN_CONFIG,
                configValue: { enabled: true, domains: 'acme.dev' },
                organization: { uuid: 'org-bad' },
            },
            {
                configKey: OrganizationParametersKey.AUTO_JOIN_CONFIG,
                configValue: { enabled: true, domains: ['acme.dev'] },
                organization: { uuid: 'org-1' },
            },
        ]);

        await expect(
            useCase.execute('acme.dev', verified('dev@acme.dev')),
        ).resolves.toStrictEqual([{ uuid: 'org-1', name: 'Acme' }]);
    });

    it.each([
        ['another domain', 'dev@other.dev'],
        ['no requester email', undefined],
        ['malformed email', 'not-an-email'],
        ['email with quotes', '"dev"@acme.dev'],
        ['email with extra @', 'dev@a@b.dev'],
    ])(
        'answers a lookup for %s with an empty list',
        async (_label, requesterEmail) => {
            const { useCase, organizationParametersService } = build();

            await expect(
                useCase.execute('acme.dev', verified(requesterEmail)),
            ).resolves.toEqual([]);
            expect(
                organizationParametersService.findByKeyAndValue,
            ).not.toHaveBeenCalled();
        },
    );

    // The local part of an address may hold an `@` when it is quoted: the
    // requester's domain is the part after the last one.
    it('reads the requester domain after the last @', async () => {
        const { useCase, organizationParametersService } = build();
        const quoted = '"dev@acme.dev@"@other.dev';

        await expect(
            useCase.execute('acme.dev', verified(quoted)),
        ).resolves.toEqual([]);
        expect(
            organizationParametersService.findByKeyAndValue,
        ).not.toHaveBeenCalled();
    });

    it('keeps listing when another organization saved its domains as something other than a list', async () => {
        const { useCase, organizationParametersService } = build();
        organizationParametersService.findByKeyAndValue.mockResolvedValue([
            {
                configKey: OrganizationParametersKey.AUTO_JOIN_CONFIG,
                configValue: { enabled: true, domains: 'acme.dev' },
                organization: { uuid: 'org-2' },
            },
            {
                configKey: OrganizationParametersKey.AUTO_JOIN_CONFIG,
                configValue: { enabled: true, domains: ['acme.dev'] },
                organization: { uuid: 'org-1' },
            },
        ]);

        const listed = await useCase.execute(
            'acme.dev',
            verified('dev@acme.dev'),
        );

        expect(listed.map((org) => org.uuid)).toEqual(['org-1']);
    });

    describe('who may join by domain', () => {
        it('lists nothing on an invite-only instance, even to a proven email', async () => {
            process.env.API_SIGNUP_INVITE_ONLY = 'true';
            const { useCase, organizationParametersService } = build();

            await expect(
                useCase.execute('acme.dev', verified('dev@acme.dev')),
            ).resolves.toEqual([]);
            expect(
                organizationParametersService.findByKeyAndValue,
            ).not.toHaveBeenCalled();
        });

        it('lists nothing to an unproven email when the install cannot send email', async () => {
            const { useCase } = build();

            await expect(
                useCase.execute('acme.dev', {
                    email: 'dev@acme.dev',
                    emailVerifiedAt: null,
                }),
            ).resolves.toEqual([]);
        });

        it('lists the organizations to an unproven email when a confirmation can be sent', async () => {
            process.env.API_NOTIFICATION_EMAIL_PROVIDER = 'smtp';
            process.env.API_SMTP_HOST = 'smtp.acme.dev';
            const { useCase } = build();

            await expect(
                useCase.execute('acme.dev', {
                    email: 'dev@acme.dev',
                    emailVerifiedAt: null,
                }),
            ).resolves.toStrictEqual([{ uuid: 'org-1', name: 'Acme' }]);
        });
    });

    it('offers no organization to a public mailbox domain, even one an organization saved', async () => {
        const { useCase, organizationParametersService } = build();
        organizationParametersService.findByKeyAndValue.mockResolvedValue([
            {
                configKey: OrganizationParametersKey.AUTO_JOIN_CONFIG,
                configValue: { enabled: true, domains: ['gmail.com'] },
                organization: { uuid: 'org-1' },
            },
        ]);
        process.env.API_NOTIFICATION_EMAIL_PROVIDER = 'smtp';

        await expect(
            useCase.execute('gmail.com', verified('someone@gmail.com')),
        ).resolves.toStrictEqual([]);
    });
});
