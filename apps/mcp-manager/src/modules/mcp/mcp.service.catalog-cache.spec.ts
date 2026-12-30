import { McpService } from './mcp.service';

it('reads the integrations catalog once per organization, however it is asked for', async () => {
    const getIntegrations = jest.fn(async () => [
        { id: 'int-1', provider: 'custom' },
    ]);
    const service = new McpService(
        { getProviders: () => [{ getIntegrations }] } as never,
        { find: jest.fn(async () => []) } as never,
        {} as never,
        { get: jest.fn() } as never,
        {} as never,
    );
    const ask = (query: object, organizationId = 'org-1') =>
        service.getIntegrations(query as never, organizationId);

    const first = await ask({ page: 1, pageSize: 50 });
    for (let i = 0; i < 5; i++) {
        await expect(
            ask({ page: i + 1, pageSize: 50 + i, appName: `app-${i}` }),
        ).resolves.toEqual(first);
    }
    expect(getIntegrations).toHaveBeenCalledTimes(1);

    await ask({ page: 1, pageSize: 50 }, 'org-2');
    expect(getIntegrations).toHaveBeenCalledTimes(2);
});
