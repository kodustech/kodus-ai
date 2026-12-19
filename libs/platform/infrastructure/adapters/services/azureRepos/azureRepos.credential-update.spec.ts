import { decrypt } from '@libs/common/utils/crypto';
import { AuthMode } from '@libs/platform/domain/platformIntegrations/enums/codeManagement/authMode.enum';

import { AzureReposService } from './azureRepos.service';

describe('AzureReposService: updating the credential of an existing connection', () => {
    const organizationAndTeamData = {
        organizationId: 'org-1',
        teamId: 'team-1',
        integrationId: 'conn-1',
    };
    const storedDetails = {
        authMode: AuthMode.TOKEN,
        token: 'stored-ciphertext',
        orgName: 'stored-org',
        orgUrl: 'https://dev.azure.com/stored-org',
        organization: { id: 'org-id', name: 'Stored Org' },
    };

    let authIntegrationService: { findOne: jest.Mock; update: jest.Mock };
    let service: AzureReposService;

    beforeEach(() => {
        const connection = {
            uuid: 'conn-1',
            authIntegration: { uuid: 'auth-1' },
        };
        const integrationService = {
            connectionToUpdate: jest.fn().mockResolvedValue(connection),
            findOne: jest.fn().mockResolvedValue(connection),
        };
        authIntegrationService = {
            findOne: jest.fn().mockResolvedValue({
                uuid: 'auth-1',
                authDetails: storedDetails,
            }),
            update: jest.fn().mockResolvedValue(undefined),
        };
        const requestHelper = {
            getProjects: jest.fn().mockResolvedValue([{ id: 'project-1' }]),
            getRepositories: jest.fn().mockResolvedValue([{ id: 'repo-1' }]),
        };
        service = new AzureReposService(
            integrationService as any,
            {} as any,
            authIntegrationService as any,
            requestHelper as any,
            {} as any,
            undefined,
        );
    });

    const storedAfterUpdate = () => {
        expect(authIntegrationService.update).toHaveBeenCalledTimes(1);
        const [where, changes] = authIntegrationService.update.mock.calls[0];
        expect(where).toEqual({ uuid: 'auth-1' });
        return changes.authDetails;
    };

    it('stores the new token and keeps the organization the connection reads', async () => {
        const result = await service.authenticateWithToken({
            organizationAndTeamData,
            token: 'new-pat',
            orgName: 'stored-org',
            orgUrl: 'https://dev.azure.com/stored-org',
        });

        expect(result).toEqual(
            expect.objectContaining({ success: true, integrationId: 'conn-1' }),
        );
        const { token, ...rest } = storedAfterUpdate();
        expect(decrypt(token)).toBe('new-pat');
        expect(rest).toEqual({
            authMode: AuthMode.TOKEN,
            orgName: 'stored-org',
            orgUrl: 'https://dev.azure.com/stored-org',
            organization: { id: 'org-id', name: 'Stored Org' },
        });
    });

    it('keeps a stored field the new credential leaves out', async () => {
        await service.authenticateWithToken({
            organizationAndTeamData,
            token: 'new-pat',
            orgName: 'stored-org',
            orgUrl: undefined as unknown as string,
        });

        const { token, ...rest } = storedAfterUpdate();
        expect(decrypt(token)).toBe('new-pat');
        expect(rest).toEqual({
            authMode: AuthMode.TOKEN,
            orgName: 'stored-org',
            orgUrl: 'https://dev.azure.com/stored-org',
            organization: { id: 'org-id', name: 'Stored Org' },
        });
    });

    it('keeps the stored organization when the given one is blank', async () => {
        await service.updateAuthIntegration({
            organizationAndTeamData,
            authDetails: { organization: { id: ' ', name: '' } },
        });

        expect(storedAfterUpdate().organization).toEqual({
            id: 'org-id',
            name: 'Stored Org',
        });
    });
});
