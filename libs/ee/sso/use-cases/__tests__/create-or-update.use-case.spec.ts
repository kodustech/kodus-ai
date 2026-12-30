jest.mock('@libs/ee/configs/environment', () => ({
    environment: { API_CLOUD_MODE: true },
}));

import { BadRequestException } from '@nestjs/common';

import { environment } from '@libs/ee/configs/environment';

import {
    SSOConnectionTestStatus,
    SSOProtocol,
} from '../../domain/interfaces/ssoConfig.interface';
import { CreateOrUpdateSSOConfigUseCase } from '../create-or-update.use-case';

describe('CreateOrUpdateSSOConfigUseCase', () => {
    const validProviderConfig = {
        idpIssuer: 'idp-issuer',
        entryPoint: 'https://idp.example.com/sso',
        cert: 'certificate',
        issuer: 'kodus-orchestrator',
    };

    const makeSut = () => {
        const ssoConfigService = {
            find: jest.fn().mockResolvedValue([]),
            findOne: jest.fn(),
            create: jest.fn(),
            update: jest.fn(),
        };

        const ssoTestSessionService = {
            getSession: jest.fn(),
            toConnectionTestMetadata: jest.fn(),
        };

        const ssoDomainVerificationService = {
            getDomainVerificationStatus: jest.fn(),
            // No TXT record published unless a test says so.
            checkDomainVerification: jest
                .fn()
                .mockResolvedValue({ verified: false, reason: 'not_found' }),
        };

        const useCase = new CreateOrUpdateSSOConfigUseCase(
            ssoConfigService as any,
            ssoTestSessionService as any,
            ssoDomainVerificationService as any,
            { ssoConfigured: jest.fn() } as any,
            {
                findFirstOrganizationIdByEmailDomain: jest.fn(),
            } as any,
        );

        return {
            useCase,
            ssoConfigService,
            ssoTestSessionService,
            ssoDomainVerificationService,
        };
    };

    afterEach(() => {
        (environment as any).API_CLOUD_MODE = true;
    });

    const persistedConfig = (overrides: Record<string, unknown> = {}) => ({
        uuid: 'cfg-1',
        protocol: SSOProtocol.SAML,
        providerConfig: validProviderConfig,
        domains: ['acme.com'],
        active: false,
        domainVerification: { verifiedDomains: [] },
        ...overrides,
    });

    describe('cloud domain rules', () => {
        it('refuses creating a config with a public email provider domain', async () => {
            const { useCase, ssoConfigService } = makeSut();

            await expect(
                useCase.execute({
                    organizationId: 'org-1',
                    protocol: SSOProtocol.SAML,
                    providerConfig: validProviderConfig,
                    active: false,
                    domains: ['gmail.com'],
                }),
            ).rejects.toMatchObject({
                response: expect.objectContaining({
                    code: 'SSO_DOMAIN_NOT_ALLOWED',
                }),
            });
            expect(ssoConfigService.create).not.toHaveBeenCalled();
        });

        it('refuses adding a public email provider domain to an existing config', async () => {
            const { useCase, ssoConfigService } = makeSut();
            ssoConfigService.findOne.mockResolvedValue(persistedConfig());

            await expect(
                useCase.execute({
                    organizationId: 'org-1',
                    uuid: 'cfg-1',
                    domains: ['acme.com', 'gmail.com'],
                }),
            ).rejects.toMatchObject({
                response: expect.objectContaining({
                    code: 'SSO_DOMAIN_NOT_ALLOWED',
                }),
            });
            expect(ssoConfigService.update).not.toHaveBeenCalled();
        });

        it('refuses activating a config whose domain is active in another organization', async () => {
            const { useCase, ssoConfigService } = makeSut();
            ssoConfigService.findOne.mockResolvedValue(persistedConfig());
            ssoConfigService.find.mockResolvedValue([
                { active: true, organization: { uuid: 'org-2' } },
            ]);

            await expect(
                useCase.execute({
                    organizationId: 'org-1',
                    uuid: 'cfg-1',
                    active: true,
                }),
            ).rejects.toMatchObject({
                response: expect.objectContaining({
                    code: 'SSO_DOMAIN_ALREADY_CLAIMED',
                }),
            });
            expect(ssoConfigService.update).not.toHaveBeenCalled();
        });

        it('refuses creating a config with a domain active in another organization', async () => {
            const { useCase, ssoConfigService } = makeSut();
            ssoConfigService.find.mockResolvedValue([
                { active: true, organization: { uuid: 'org-2' } },
            ]);

            await expect(
                useCase.execute({
                    organizationId: 'org-1',
                    protocol: SSOProtocol.SAML,
                    providerConfig: validProviderConfig,
                    active: false,
                    domains: ['acme.com'],
                }),
            ).rejects.toMatchObject({
                response: expect.objectContaining({
                    code: 'SSO_DOMAIN_ALREADY_CLAIMED',
                }),
            });
        });

        it('lets an organization re-save the domain its own active config holds', async () => {
            const { useCase, ssoConfigService } = makeSut();
            ssoConfigService.findOne.mockResolvedValue(
                persistedConfig({ active: true }),
            );
            ssoConfigService.find.mockResolvedValue([
                { active: true, organization: { uuid: 'org-1' } },
            ]);
            ssoConfigService.update.mockResolvedValue({
                uuid: 'cfg-1',
                toJson: () => ({ uuid: 'cfg-1', active: false }),
            });

            await useCase.execute({
                organizationId: 'org-1',
                uuid: 'cfg-1',
                active: false,
                domains: ['acme.com'],
            });

            expect(ssoConfigService.update).toHaveBeenCalled();
        });

        it('still lets a config holding a refused domain be switched off', async () => {
            const { useCase, ssoConfigService } = makeSut();
            ssoConfigService.findOne.mockResolvedValue(
                persistedConfig({ active: true, domains: ['gmail.com'] }),
            );
            ssoConfigService.update.mockResolvedValue({
                uuid: 'cfg-1',
                toJson: () => ({ uuid: 'cfg-1', active: false }),
            });

            await useCase.execute({
                organizationId: 'org-1',
                uuid: 'cfg-1',
                active: false,
                domains: ['gmail.com'],
            });

            expect(ssoConfigService.update).toHaveBeenCalled();
        });

        it('does not apply the rules on self-hosted', async () => {
            (environment as any).API_CLOUD_MODE = false;
            const { useCase, ssoConfigService } = makeSut();
            ssoConfigService.find.mockResolvedValue([
                { active: true, organization: { uuid: 'org-2' } },
            ]);
            ssoConfigService.create.mockResolvedValue({
                uuid: 'cfg-1',
                toJson: () => ({ uuid: 'cfg-1' }),
            });

            await useCase.execute({
                organizationId: 'org-1',
                protocol: SSOProtocol.SAML,
                providerConfig: validProviderConfig,
                active: false,
                domains: ['gmail.com'],
            });

            expect(ssoConfigService.find).not.toHaveBeenCalled();
            expect(ssoConfigService.create).toHaveBeenCalled();
        });
    });

    it('requires successful test when creating an active SSO config', async () => {
        const { useCase } = makeSut();

        await expect(
            useCase.execute({
                organizationId: 'org-1',
                protocol: SSOProtocol.SAML,
                providerConfig: validProviderConfig,
                active: true,
                domains: ['acme.com'],
            }),
        ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('allows creating inactive SSO config without test session', async () => {
        const { useCase, ssoConfigService } = makeSut();

        ssoConfigService.create.mockResolvedValue({
            uuid: 'cfg-1',
            toJson: () => ({ uuid: 'cfg-1' }),
        });

        const result = await useCase.execute({
            organizationId: 'org-1',
            protocol: SSOProtocol.SAML,
            providerConfig: validProviderConfig,
            active: false,
            domains: ['ACME.com'],
        });

        expect(ssoConfigService.create).toHaveBeenCalledWith(
            expect.objectContaining({
                active: false,
                domains: ['acme.com'],
                connectionTest: undefined,
            }),
        );
        expect(result).toEqual({ uuid: 'cfg-1' });
    });

    it('allows enabling with matching persisted successful fingerprint', async () => {
        const { useCase, ssoConfigService } = makeSut();

        ssoConfigService.findOne.mockResolvedValue({
            uuid: 'cfg-1',
            protocol: SSOProtocol.SAML,
            providerConfig: validProviderConfig,
            domains: ['acme.com'],
            active: false,
            domainVerification: {
                verifiedDomains: [
                    {
                        domain: 'acme.com',
                        verifiedAt: new Date('2026-04-20T00:00:00.000Z'),
                        verifiedByEmail: 'admin@acme.com',
                        method: 'dns',
                    },
                ],
            },
            connectionTest: {
                status: SSOConnectionTestStatus.SUCCESS,
                configFingerprint: JSON.stringify({
                    domains: ['acme.com'],
                    protocol: SSOProtocol.SAML,
                    providerConfig: {
                        cert: 'certificate',
                        entryPoint: 'https://idp.example.com/sso',
                        idpIssuer: 'idp-issuer',
                        issuer: 'kodus-orchestrator',
                    },
                }),
            },
        });

        ssoConfigService.update.mockResolvedValue({
            uuid: 'cfg-1',
            toJson: () => ({ uuid: 'cfg-1', active: true }),
        });

        const result = await useCase.execute({
            organizationId: 'org-1',
            uuid: 'cfg-1',
            active: true,
        });

        expect(ssoConfigService.update).toHaveBeenCalledWith(
            'cfg-1',
            expect.objectContaining({
                active: true,
            }),
        );
        expect(result).toEqual({ uuid: 'cfg-1', active: true });
    });

    describe('a domain proven by an emailed link', () => {
        const testedFingerprint = JSON.stringify({
            domains: ['acme.com'],
            protocol: SSOProtocol.SAML,
            providerConfig: {
                cert: 'certificate',
                entryPoint: 'https://idp.example.com/sso',
                idpIssuer: 'idp-issuer',
                issuer: 'kodus-orchestrator',
            },
        });

        const configProvenByEmail = (active: boolean) =>
            persistedConfig({
                active,
                domainVerification: {
                    verifiedDomains: [
                        {
                            domain: 'acme.com',
                            verifiedAt: new Date('2026-04-20T00:00:00.000Z'),
                            verifiedByEmail: 'admin@acme.com',
                        },
                    ],
                },
                connectionTest: {
                    status: SSOConnectionTestStatus.SUCCESS,
                    configFingerprint: testedFingerprint,
                },
            });

        const savedAs = (active: boolean) => ({
            uuid: 'cfg-1',
            toJson: () => ({ uuid: 'cfg-1', active }),
        });

        it('does not turn an inactive cloud config on without the DNS record', async () => {
            const { useCase, ssoConfigService, ssoDomainVerificationService } =
                makeSut();
            ssoConfigService.findOne.mockResolvedValue(
                configProvenByEmail(false),
            );

            await expect(
                useCase.execute({
                    organizationId: 'org-1',
                    uuid: 'cfg-1',
                    active: true,
                }),
            ).rejects.toMatchObject({
                response: expect.objectContaining({
                    code: 'SSO_DOMAIN_VERIFICATION_REQUIRED',
                }),
            });
            expect(
                ssoDomainVerificationService.checkDomainVerification,
            ).toHaveBeenCalledWith(
                expect.objectContaining({ domain: 'acme.com' }),
            );
            expect(ssoConfigService.update).not.toHaveBeenCalled();
        });

        it('turns an inactive cloud config on once the DNS record is published', async () => {
            const { useCase, ssoConfigService, ssoDomainVerificationService } =
                makeSut();
            ssoConfigService.findOne.mockResolvedValue(
                configProvenByEmail(false),
            );
            ssoDomainVerificationService.checkDomainVerification.mockResolvedValue(
                {
                    verified: true,
                    verifiedAt: new Date('2026-12-01T00:00:00.000Z'),
                },
            );
            ssoConfigService.update.mockResolvedValue(savedAs(true));

            await useCase.execute({
                organizationId: 'org-1',
                uuid: 'cfg-1',
                active: true,
                userEmail: 'admin@acme.com',
            });

            expect(ssoConfigService.update).toHaveBeenCalledWith(
                'cfg-1',
                expect.objectContaining({
                    active: true,
                    domainVerification: {
                        verifiedDomains: [
                            expect.objectContaining({
                                domain: 'acme.com',
                                method: 'dns',
                            }),
                        ],
                    },
                }),
            );
        });

        it('keeps a cloud config that is already on as it is', async () => {
            const { useCase, ssoConfigService, ssoDomainVerificationService } =
                makeSut();
            ssoConfigService.findOne.mockResolvedValue(
                configProvenByEmail(true),
            );
            ssoConfigService.update.mockResolvedValue(savedAs(true));

            await useCase.execute({
                organizationId: 'org-1',
                uuid: 'cfg-1',
                active: true,
            });

            expect(
                ssoDomainVerificationService.checkDomainVerification,
            ).not.toHaveBeenCalled();
            expect(ssoConfigService.update).toHaveBeenCalledWith(
                'cfg-1',
                expect.objectContaining({ active: true }),
            );
        });

        it('still turns an inactive self-hosted config on', async () => {
            (environment as any).API_CLOUD_MODE = false;
            const { useCase, ssoConfigService, ssoDomainVerificationService } =
                makeSut();
            ssoConfigService.findOne.mockResolvedValue(
                configProvenByEmail(false),
            );
            ssoConfigService.update.mockResolvedValue(savedAs(true));

            await useCase.execute({
                organizationId: 'org-1',
                uuid: 'cfg-1',
                active: true,
            });

            expect(
                ssoDomainVerificationService.checkDomainVerification,
            ).not.toHaveBeenCalled();
            expect(ssoConfigService.update).toHaveBeenCalledWith(
                'cfg-1',
                expect.objectContaining({ active: true }),
            );
        });
    });
});
