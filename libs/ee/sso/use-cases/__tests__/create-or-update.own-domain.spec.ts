jest.mock('@libs/ee/configs/environment', () => ({
    environment: { API_CLOUD_MODE: true },
}));

import { environment } from '@libs/ee/configs/environment';

import { SSOProtocol } from '../../domain/interfaces/ssoConfig.interface';
import { CreateOrUpdateSSOConfigUseCase } from '../create-or-update.use-case';

/**
 * On cloud the admin's own email domain goes through the same DNS
 * verification as any other SSO domain; self-hosted trusts it.
 */
describe('CreateOrUpdateSSOConfigUseCase — the admin’s own domain', () => {
    const makeSut = (found: { first?: string; active?: unknown[] } = {}) => {
        const ssoDomainVerificationService = {
            getDomainVerificationStatus: jest.fn().mockResolvedValue(null),
            // No TXT record published unless a test says so.
            checkDomainVerification: jest
                .fn()
                .mockResolvedValue({ verified: false, reason: 'not_found' }),
        };
        const useCase = new CreateOrUpdateSSOConfigUseCase(
            {
                find: jest.fn().mockResolvedValue(found.active ?? []),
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
            {
                findFirstOrganizationIdByEmailDomain: jest
                    .fn()
                    .mockResolvedValue(found.first),
            } as any,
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

    it('on cloud, still asks for the domain’s verification', async () => {
        const { useCase } = makeSut();

        await expect(enable(useCase)).rejects.toMatchObject({
            response: expect.objectContaining({
                code: 'SSO_DOMAIN_VERIFICATION_REQUIRED',
            }),
        });
    });

    it('on cloud, reads the DNS record again when the save lands on a replica that did not run the check', async () => {
        const { useCase, ssoDomainVerificationService } = makeSut();
        ssoDomainVerificationService.checkDomainVerification.mockResolvedValue({
            verified: true,
            domain: 'acme.example',
            verifiedAt: new Date(),
        });

        // The domain passes, so the next gate (the connection test) answers.
        await expect(enable(useCase)).rejects.toMatchObject({
            response: { code: 'SSO_TEST_REQUIRED' },
        });
        expect(
            ssoDomainVerificationService.checkDomainVerification,
        ).toHaveBeenCalledWith({
            organizationId: 'org-other',
            domain: 'acme.example',
            requestedBy: 'admin@acme.example',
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

    it.each([
        ['another organization’s people were on it first', { first: 'org-1' }],
        [
            'another organization’s active SSO holds it',
            { active: [{ active: true, organization: { uuid: 'org-1' } }] },
        ],
    ])('on self-hosted, refuses a domain when %s', async (_, found) => {
        (environment as any).API_CLOUD_MODE = false;
        const { useCase } = makeSut(found);

        await expect(enable(useCase)).rejects.toMatchObject({
            response: { code: 'SSO_DOMAIN_ALREADY_CLAIMED' },
        });
    });

    it('on self-hosted, accepts the domain its own people were on first', async () => {
        (environment as any).API_CLOUD_MODE = false;
        const { useCase } = makeSut({ first: 'org-other' });

        await expect(enable(useCase)).rejects.toMatchObject({
            response: { code: 'SSO_TEST_REQUIRED' },
        });
    });
});
