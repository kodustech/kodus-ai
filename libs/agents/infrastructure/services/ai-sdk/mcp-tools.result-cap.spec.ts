/**
 * An MCP tool answer reaches the model, the prompt and the context
 * compressor as it came. One of 157 MB froze a worker for 85s (2026-12-08):
 * the native tools cut theirs, MCP did not.
 */
import { connectMcpTools, MAX_MCP_TOOL_RESULT_CHARS } from './mcp-tools';

const mockExecuteTool = jest.fn();
const mockWarn = jest.fn();
jest.mock('@libs/core/log/logger', () => ({
    createLogger: () => ({
        warn: (...args: unknown[]) => mockWarn(...args),
        error: jest.fn(),
        log: jest.fn(),
        info: jest.fn(),
        debug: jest.fn(),
    }),
}));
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

async function run(
    result: unknown,
    opts: Parameters<typeof connectMcpTools>[1] = {},
): Promise<string> {
    mockExecuteTool.mockResolvedValue(result);
    const { tools } = await connectMcpTools([], opts);
    return (
        tools.BIG_TOOL as unknown as {
            execute: (a: unknown, o: unknown) => Promise<string>;
        }
    ).execute({}, {});
}

const noteFor = (hidden: number) =>
    `\n[output cut: ${hidden} more characters not shown. Narrow the call: a filter, a smaller page or a shorter range.]`;

beforeEach(() => {
    mockWarn.mockClear();
});

describe('connectMcpTools — tool result size', () => {
    it('cuts a string result to the cap and says how much was cut', async () => {
        const text = 'x '.repeat(MAX_MCP_TOOL_RESULT_CHARS * 5);
        expect(await run(text)).toBe(
            text.slice(0, MAX_MCP_TOOL_RESULT_CHARS) +
                noteFor(text.length - MAX_MCP_TOOL_RESULT_CHARS),
        );
    });

    it('cuts an object result serialized past the cap', async () => {
        const value = {
            rows: Array.from({ length: 200_000 }, (_, i) => ({ i, v: 'abc' })),
        };
        const text = JSON.stringify(value);
        expect(await run(value)).toBe(
            text.slice(0, MAX_MCP_TOOL_RESULT_CHARS) +
                noteFor(text.length - MAX_MCP_TOOL_RESULT_CHARS),
        );
    });

    it('leaves a result within the cap untouched', async () => {
        expect(await run('short answer')).toBe('short answer');
        expect(await run({ ok: true })).toBe('{"ok":true}');
        const atCap = 'y'.repeat(MAX_MCP_TOOL_RESULT_CHARS);
        expect(await run(atCap)).toBe(atCap);
        expect(mockWarn).not.toHaveBeenCalled();
    });

    it('returns null as before', async () => {
        expect(await run(undefined)).toBe('null');
    });
});

describe('connectMcpTools — the log of a cut answer', () => {
    it('names the tool, the server and who it ran for, never the text', async () => {
        const secret = 'sk-live-CANARY-0123456789abcdef';
        const text = `${secret} `.repeat(MAX_MCP_TOOL_RESULT_CHARS);
        await run(text, {
            logContext: { organizationId: 'org-1', teamId: 'team-1' },
        });
        expect(mockWarn).toHaveBeenCalledTimes(1);
        expect(mockWarn).toHaveBeenCalledWith({
            message: '[MCP-TOOLS] BIG_TOOL answer cut before the agent',
            context: 'connectMcpTools',
            metadata: {
                tool: 'BIG_TOOL',
                serverName: 'srv',
                organizationId: 'org-1',
                teamId: 'team-1',
                outputChars: text.length,
                shownChars: MAX_MCP_TOOL_RESULT_CHARS,
            },
        });
        expect(JSON.stringify(mockWarn.mock.calls)).not.toContain(secret);
    });
});
