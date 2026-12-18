jest.mock('@libs/ee/configs/environment', () => ({
    environment: { API_CLOUD_MODE: true },
}));

import { environment } from '@libs/ee/configs/environment';

import { SSOProtocol } from '../../domain/interfaces/ssoConfig.interface';
import { CreateOrUpdateSSOConfigUseCase } from '../create-or-update.use-case';

/**
 * On cloud the admin's own email domain goes through the same emailed
 * verification as any other SSO domain; self-hosted trusts it.
 */
describe('CreateOrUpdateSSOConfigUseCase — the admin’s own domain', () => {
    const makeSut = () => {
        const ssoDomainVerificationService = {
            getDomainVerificationStatus: jest.fn().mockResolvedValue(null),
        };
        const useCase = new CreateOrUpdateSSOConfigUseCase(
            {
                find: jest.fn().mockResolvedValue([]),
                findOne: jest.fn(),
                create: jest.fn(),
                update: jest.fn(),
            } as any,
            {
                getSession: jest.fn(),
                toConnectionTestMetadata: jest.fn(),
            } as any,
            ssoDomainVerificationService as any,
            { ssoConfigured: jest.fn() } as any,
        );
        return { useCase, ssoDomainVerificationService };
    };

    const enable = (useCase: CreateOrUpdateSSOConfigUseCase) =>
        useCase.execute({
            organizationId: 'org-other',
            protocol: SSOProtocol.SAML,
            providerConfig: {
                idpIssuer: 'idp',
                entryPoint: 'https://idp.other.example/sso',
                cert: 'cert',
                issuer: 'kodus-orchestrator',
            } as any,
            active: true,
            domains: ['acme.example'],
            userId: 'u-1',
            userEmail: 'admin@acme.example',
        });

    afterEach(() => {
        (environment as any).API_CLOUD_MODE = true;
    });

    it('on cloud, still asks for the emailed verification', async () => {
        const { useCase } = makeSut();

        await expect(enable(useCase)).rejects.toMatchObject({
            response: expect.objectContaining({
                code: 'SSO_DOMAIN_VERIFICATION_REQUIRED',
            }),
        });
    });

    it('on self-hosted, keeps trusting the admin’s own domain', async () => {
        (environment as any).API_CLOUD_MODE = false;
        const { useCase, ssoDomainVerificationService } = makeSut();

        // The domain check passes, so the next gate (the connection test)
        // is the one that answers.
        await expect(enable(useCase)).rejects.toMatchObject({
            response: { code: 'SSO_TEST_REQUIRED' },
        });
        expect(
            ssoDomainVerificationService.getDomainVerificationStatus,
        ).not.toHaveBeenCalled();
    });
});
