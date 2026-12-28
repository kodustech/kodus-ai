import { SpecCompliantMCPClient } from './client';

describe('SpecCompliantMCPClient.disconnect', () => {
    const newClient = () =>
        new SpecCompliantMCPClient({
            clientInfo: { name: 'test', version: '1.0.0' },
            transport: { type: 'http', url: 'http://127.0.0.1:9/mcp' },
            capabilities: {},
        } as any);

    it('resolves and leaves no session manager for a client that never connected', async () => {
        const client = newClient();

        await expect(client.disconnect()).resolves.toBeUndefined();

        expect((client as any).sessionManager).toBeUndefined();
    });

    it('resolves and leaves no session manager after a failed connect', async () => {
        const client = newClient();
        (client as any).client = {
            connect: jest.fn(async () => {
                throw new Error('connection refused');
            }),
            close: jest.fn(async () => undefined),
        };
        jest.spyOn(client as any, 'createTransport').mockReturnValue({});

        await expect(client.connect()).rejects.toThrow('connection refused');
        await expect(client.disconnect()).resolves.toBeUndefined();

        expect((client as any).sessionManager).toBeUndefined();
    });

    // An SSE transport whose start failed re-dials on a 3 s timer until closed, which kept the process alive.
    it('closes the transport of a connect that failed', async () => {
        const client = newClient();
        const close = jest.fn(async () => undefined);
        (client as any).client = {
            connect: jest.fn(async () => {
                throw new Error('SSE error: 500');
            }),
            close: jest.fn(async () => undefined),
        };
        jest.spyOn(client as any, 'createTransport').mockReturnValue({ close });

        await expect(client.connect()).rejects.toThrow('SSE error: 500');

        expect(close).toHaveBeenCalledTimes(1);
        expect((client as any).transport).toBeNull();
        await client.disconnect();
    });

    // The metrics timer starts in the constructor: a client whose connect failed must not keep it (and the process) alive.
    it('stops the metrics timer of a client that never connected', async () => {
        const client = new SpecCompliantMCPClient({
            clientInfo: { name: 'test', version: '1.0.0' },
            transport: { type: 'http', url: 'http://127.0.0.1:9/mcp' },
            capabilities: {},
            observability: { enableMetrics: true, metricsInterval: 60_000 },
        } as any);
        expect((client as any).metricsIntervalId).toBeDefined();

        await client.disconnect();

        expect((client as any).metricsIntervalId).toBeUndefined();
    });

    it('stops the session cleanup timer of a connected client on disconnect', async () => {
        const client = newClient();
        (client as any).client = {
            connect: jest.fn(async () => undefined),
            close: jest.fn(async () => undefined),
        };
        jest.spyOn(client as any, 'createTransport').mockReturnValue({});
        jest.spyOn(client, 'listRoots').mockResolvedValue({ roots: [] });
        await client.connect();
        const sessionManager = (client as any).sessionManager;
        const destroy = jest.spyOn(sessionManager, 'destroy');

        await client.disconnect();

        expect(destroy).toHaveBeenCalledTimes(1);
        expect(sessionManager.cleanupTimer).toBeUndefined();
        expect((client as any).sessionManager).toBeUndefined();
    });
});
