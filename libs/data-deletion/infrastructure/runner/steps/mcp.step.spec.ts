import { McpStep } from './mcp.step';

describe('McpStep', () => {
    it('deletes the organization in mcp-manager and records what went', async () => {
        const counts = { connections: 2, oauthStates: 1, integrations: 1 };
        const mcp = { deleteOrganization: jest.fn().mockResolvedValue(counts) };
        const context = { organizationId: 'org-1', report: {} } as any;

        await expect(new McpStep(mcp as any).run(context)).resolves.toEqual({
            status: 'done',
        });
        expect(mcp.deleteOrganization).toHaveBeenCalledWith('org-1');
        expect(context.report.mcp).toEqual(counts);
    });

    it('fails, to retry, when mcp-manager does not answer', async () => {
        const mcp = {
            deleteOrganization: jest
                .fn()
                .mockRejectedValue(new Error('ECONNREFUSED')),
        };
        await expect(
            new McpStep(mcp as any).run({
                organizationId: 'org-1',
                report: {},
            } as any),
        ).rejects.toThrow('ECONNREFUSED');
    });
});
