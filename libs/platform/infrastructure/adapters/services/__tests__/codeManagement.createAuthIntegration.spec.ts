import { CodeManagementService } from '../codeManagement.service';
import { PlatformIntegrationFactory } from '../platformIntegration.factory';
import { PlatformType } from '@libs/core/domain/enums/platform-type.enum';
import { ICodeManagementService } from '@libs/platform/domain/platformIntegrations/interfaces/code-management.interface';

jest.mock('@libs/core/log/logger', () => ({
    createLogger: () => ({
        log: jest.fn(),
        error: jest.fn(),
        warn: jest.fn(),
    }),
}));

describe('CodeManagementService.createAuthIntegration', () => {
    const workspace = { organizationId: 'org-1', teamId: 'team-1' };
    const existing = { uuid: 'gh-existing', platform: PlatformType.GITHUB };

    let service: CodeManagementService;
    let integrationService: { resolveCodeManagementConnection: jest.Mock };
    let provider: { createAuthIntegration: jest.Mock };

    beforeEach(() => {
        integrationService = {
            resolveCodeManagementConnection: jest.fn().mockResolvedValue({
                integration: existing,
                platform: PlatformType.GITHUB,
                ambiguous: false,
            }),
        };
        provider = {
            createAuthIntegration: jest
                .fn()
                .mockResolvedValue({ success: true, integrationId: 'gh-new' }),
        };
        const factory = new PlatformIntegrationFactory();
        factory.registerCodeManagementService(
            PlatformType.GITHUB,
            provider as unknown as ICodeManagementService,
        );
        service = new CodeManagementService(integrationService as any, factory);
    });

    it("adds a connection beside the workspace's only one of the platform instead of naming that one", async () => {
        await service.createAuthIntegration(
            {
                organizationAndTeamData: workspace,
                authMode: 'token',
                token: 'pat',
                newConnection: true,
            },
            PlatformType.GITHUB,
        );

        const sent = provider.createAuthIntegration.mock.calls[0][0];
        expect(sent.newConnection).toBe(true);
        expect(sent.organizationAndTeamData).toEqual(workspace);
        expect(sent.organizationAndTeamData.integrationId).toBeUndefined();
    });

    it('still names the only connection of the platform on a reconnect that asks for no new one', async () => {
        await service.createAuthIntegration(
            {
                organizationAndTeamData: workspace,
                authMode: 'token',
                token: 'pat',
            },
            PlatformType.GITHUB,
        );

        const sent = provider.createAuthIntegration.mock.calls[0][0];
        expect(sent.organizationAndTeamData.integrationId).toBe(existing.uuid);
    });

    it('keeps the connection the caller named', async () => {
        await service.createAuthIntegration(
            {
                organizationAndTeamData: {
                    ...workspace,
                    integrationId: 'gh-named',
                },
                authMode: 'token',
                token: 'pat',
            },
            PlatformType.GITHUB,
        );

        const sent = provider.createAuthIntegration.mock.calls[0][0];
        expect(sent.organizationAndTeamData.integrationId).toBe('gh-named');
        expect(
            integrationService.resolveCodeManagementConnection,
        ).not.toHaveBeenCalled();
    });
});
