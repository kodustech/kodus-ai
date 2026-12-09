import { McpService } from '../../src/modules/mcp/mcp.service';

/**
 * A deleted Kodus organization leaves nothing in mcp-manager: every
 * connection is closed with its provider and deleted (soft-deleted rows
 * too), and its OAuth states and integrations go.
 */
function make(providerDelete = jest.fn().mockResolvedValue(undefined)) {
    const connections = [
        { id: 'c1', provider: 'composio', organizationId: 'org-1' },
        { id: 'c2', provider: 'kodusmcp', organizationId: 'org-1' },
    ];
    const connectionRepository = {
        find: jest.fn().mockResolvedValue(connections),
        delete: jest.fn().mockResolvedValue({ affected: 1 }),
    };
    const providerFactory = {
        getProvider: jest.fn(() => ({ deleteConnection: providerDelete })),
    };
    const integrationsService = {
        deleteAllOfOrganization: jest.fn().mockResolvedValue(3),
    };
    const integrationOAuthService = {
        deleteAllOfOrganization: jest.fn().mockResolvedValue(2),
    };
    const service = new McpService(
        providerFactory as any,
        connectionRepository as any,
        integrationsService as any,
        {} as any,
        integrationOAuthService as any,
    );
    return {
        service,
        connectionRepository,
        providerDelete,
        integrationsService,
        integrationOAuthService,
    };
}

describe('McpService.deleteOrganization', () => {
    it('closes and deletes every connection, then the OAuth states and integrations', async () => {
        const m = make();

        await expect(m.service.deleteOrganization('org-1')).resolves.toEqual({
            connections: 2,
            oauthStates: 2,
            integrations: 3,
        });

        expect(m.connectionRepository.find).toHaveBeenCalledWith({
            where: { organizationId: 'org-1' },
            withDeleted: true,
        });
        expect(m.providerDelete.mock.calls).toEqual([['c1'], ['c2']]);
        expect(m.connectionRepository.delete).toHaveBeenCalledWith({
            organizationId: 'org-1',
        });
        expect(
            m.integrationOAuthService.deleteAllOfOrganization,
        ).toHaveBeenCalledWith('org-1');
        expect(
            m.integrationsService.deleteAllOfOrganization,
        ).toHaveBeenCalledWith('org-1');
    });

    it('fails, deleting nothing locally, when a provider refuses to close a connection', async () => {
        const m = make(jest.fn().mockRejectedValue(new Error('provider 503')));

        await expect(m.service.deleteOrganization('org-1')).rejects.toThrow(
            'provider 503',
        );
        expect(m.connectionRepository.delete).not.toHaveBeenCalled();
        expect(
            m.integrationsService.deleteAllOfOrganization,
        ).not.toHaveBeenCalled();
    });
});
