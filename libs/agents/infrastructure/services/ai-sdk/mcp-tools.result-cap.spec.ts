/**
 * An MCP tool answer reaches the model, the prompt and the context
 * compressor as it came. One of 157 MB froze a worker for 85s (2026-12-08):
 * the native tools cut theirs, MCP did not.
 */
import { connectMcpTools, MAX_MCP_TOOL_RESULT_CHARS } from './mcp-tools';

const mockExecuteTool = jest.fn();
jest.mock('@libs/mcp-server/mcp-adapter', () => ({
    createMCPAdapter: () => ({
        connect: async () => undefined,
        disconnect: async () => undefined,
        getTools: async () => [
            {
                name: 'BIG_TOOL',
                serverName: 'srv',
                description: 'returns what the test says',
                inputSchema: { type: 'object', properties: {} },
            },
        ],
        executeTool: (...args: unknown[]) => mockExecuteTool(...args),
    }),
}));

async function run(result: unknown): Promise<string> {
    mockExecuteTool.mockResolvedValue(result);
    const { tools } = await connectMcpTools([]);
    const out = await (
        tools.BIG_TOOL as unknown as {
            execute: (a: unknown, o: unknown) => Promise<string>;
        }
    ).execute({}, {});
    return out;
}

describe('connectMcpTools — tool result size', () => {
    it('cuts a string result to the cap and says it was cut', async () => {
        const out = await run('x '.repeat(MAX_MCP_TOOL_RESULT_CHARS * 5));
        expect(out.length).toBeLessThan(MAX_MCP_TOOL_RESULT_CHARS + 1_000);
        expect(out).toContain('[output cut');
    });

    it('cuts an object result serialized past the cap', async () => {
        const out = await run({
            rows: Array.from({ length: 200_000 }, (_, i) => ({ i, v: 'abc' })),
        });
        expect(out.length).toBeLessThan(MAX_MCP_TOOL_RESULT_CHARS + 1_000);
        expect(out).toContain('[output cut');
    });

    it('leaves a result within the cap untouched', async () => {
        expect(await run('short answer')).toBe('short answer');
        expect(await run({ ok: true })).toBe('{"ok":true}');
        const atCap = 'y'.repeat(MAX_MCP_TOOL_RESULT_CHARS);
        expect(await run(atCap)).toBe(atCap);
    });

    it('returns null as before', async () => {
        expect(await run(undefined)).toBe('null');
    });
});
