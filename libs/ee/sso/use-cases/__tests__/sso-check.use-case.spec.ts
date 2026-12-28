jest.mock('@libs/ee/configs/environment', () => ({
    environment: { API_CLOUD_MODE: true },
}));

import { environment } from '@libs/ee/configs/environment';

import { SSOProtocol } from '../../domain/interfaces/ssoConfig.interface';
import { SSOCheckUseCase } from '../sso-check.use-case';

const config = (organizationId: string) => ({
    active: true,
    toJson: () => ({ organization: { uuid: organizationId } }),
});

describe('SSOCheckUseCase', () => {
    const makeSut = (found: unknown, all: unknown[] = []) => {
        const ssoConfigService = {
            findOne: jest.fn().mockResolvedValue(found),
            find: jest.fn().mockResolvedValue(all),
        };
        return {
            useCase: new SSOCheckUseCase(ssoConfigService as any),
            ssoConfigService,
        };
    };

    afterEach(() => {
        (environment as any).API_CLOUD_MODE = true;
    });

    describe('cloud', () => {
        it('looks only at active configurations, so a switched-off one cannot hide an active one', async () => {
            const { useCase, ssoConfigService } = makeSut(null);

            await useCase.execute('acme.example');

            expect(ssoConfigService.find).toHaveBeenCalledWith({
                protocol: SSOProtocol.SAML,
                domains: ['acme.example'],
                active: true,
            });
        });

        it('offers the active configuration’s organization', async () => {
            const { useCase } = makeSut(null, [config('org-1')]);

            await expect(useCase.execute('acme.example')).resolves.toEqual({
                active: true,
                organizationId: 'org-1',
            });
        });

        it('offers nothing when no active configuration has the domain', async () => {
            const { useCase } = makeSut(null, []);

            await expect(useCase.execute('acme.example')).resolves.toEqual({
                active: false,
                organizationId: null,
            });
        });

        it('offers nothing when two organizations hold the domain', async () => {
            const { useCase } = makeSut(null, [
                config('org-1'),
                config('org-2'),
            ]);

            await expect(useCase.execute('acme.example')).resolves.toEqual({
                active: false,
                organizationId: null,
            });
        });
    });

    describe('self-hosted', () => {
        beforeEach(() => {
            (environment as any).API_CLOUD_MODE = false;
        });

        it('keeps reading a single active configuration', async () => {
            const { useCase, ssoConfigService } = makeSut(config('org-1'), [
                config('org-1'),
                config('org-2'),
            ]);

            await expect(useCase.execute('acme.example')).resolves.toEqual({
                active: true,
                organizationId: 'org-1',
            });
            expect(ssoConfigService.findOne).toHaveBeenCalledWith({
                protocol: SSOProtocol.SAML,
                domains: ['acme.example'],
                active: true,
            });
            expect(ssoConfigService.find).not.toHaveBeenCalled();
        });

        it('offers nothing when no active configuration has the domain', async () => {
            const { useCase } = makeSut(null);

            await expect(useCase.execute('acme.example')).resolves.toEqual({
                active: false,
                organizationId: null,
            });
        });
    });
});
