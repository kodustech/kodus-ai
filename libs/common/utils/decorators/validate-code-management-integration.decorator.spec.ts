import { ConfigurationMissingException } from '@libs/core/infrastructure/filters/configuration-missing.exception';

import { ValidateCodeManagementIntegration } from './validate-code-management-integration.decorator';

const workspace = { organizationId: 'org-1', teamId: 'team-1' };
const repository = { id: 'repo-b', name: 'billing' };

class ConfigReader {
    constructor(
        readonly codeManagementService: { verifyConnection: jest.Mock },
        readonly logger = { warn: jest.fn() },
    ) {}

    @ValidateCodeManagementIntegration({ repositoryArgIndex: 1 })
    async getConfig(
        _organizationAndTeamData: typeof workspace,
        _repository: typeof repository,
    ) {
        return 'config';
    }

    @ValidateCodeManagementIntegration()
    async getWorkspaceConfig(_organizationAndTeamData: typeof workspace) {
        return 'workspace-config';
    }
}

const connected = {
    hasConnection: true,
    isSetupComplete: true,
};

describe('ValidateCodeManagementIntegration', () => {
    it('checks the connection of the repository the call is about', async () => {
        const verifyConnection = jest.fn().mockResolvedValue(connected);
        const reader = new ConfigReader({ verifyConnection });

        await expect(reader.getConfig(workspace, repository)).resolves.toBe(
            'config',
        );
        expect(verifyConnection).toHaveBeenCalledWith({
            organizationAndTeamData: workspace,
            repository,
        });
    });

    it('checks the workspace connection when the call names no repository', async () => {
        const verifyConnection = jest.fn().mockResolvedValue(connected);
        const reader = new ConfigReader({ verifyConnection });

        await reader.getWorkspaceConfig(workspace);

        expect(verifyConnection).toHaveBeenCalledWith({
            organizationAndTeamData: workspace,
        });
    });

    it('still refuses a workspace without a Git connection', async () => {
        const reader = new ConfigReader({
            verifyConnection: jest.fn().mockResolvedValue(null),
        });

        await expect(
            reader.getConfig(workspace, repository),
        ).rejects.toBeInstanceOf(ConfigurationMissingException);
    });
});
