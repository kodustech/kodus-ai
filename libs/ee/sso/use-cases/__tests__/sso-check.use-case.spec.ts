import { SSOProtocol } from '../../domain/interfaces/ssoConfig.interface';
import { SSOCheckUseCase } from '../sso-check.use-case';

describe('SSOCheckUseCase', () => {
    const makeSut = (found: unknown) => {
        const ssoConfigService = {
            findOne: jest.fn().mockResolvedValue(found),
        };
        return {
            useCase: new SSOCheckUseCase(ssoConfigService as any),
            ssoConfigService,
        };
    };

    it('looks only at active configurations, so a switched-off one cannot hide an active one', async () => {
        const { useCase, ssoConfigService } = makeSut(null);

        await useCase.execute('acme.example');

        expect(ssoConfigService.findOne).toHaveBeenCalledWith({
            protocol: SSOProtocol.SAML,
            domains: ['acme.example'],
            active: true,
        });
    });

    it('offers the active configuration’s organization', async () => {
        const { useCase } = makeSut({
            active: true,
            toJson: () => ({ organization: { uuid: 'org-1' } }),
        });

        await expect(useCase.execute('acme.example')).resolves.toEqual({
            active: true,
            organizationId: 'org-1',
        });
    });

    it('offers nothing when no active configuration has the domain', async () => {
        const { useCase } = makeSut(null);

        await expect(useCase.execute('acme.example')).resolves.toEqual({
            active: false,
            organizationId: null,
        });
    });
});
