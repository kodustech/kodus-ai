jest.mock('@libs/common/utils/crypto', () => ({
    decrypt: (v: string) => v,
    encrypt: (v: string) => v,
}));

import { generateText, Output } from 'ai';
import { z } from 'zod';

import { anthropicModule } from './index';
import { restoreForcedJsonToolChoice } from './forced-json-tool';

const SCHEMA = z.object({ violations: z.array(z.string()) });

/** Run one structured call through the module's real transport and return the
 *  Messages body that reached the network. */
async function structuredBody(
    provider: 'anthropic' | 'anthropic_compatible',
    model: string,
    thinking: { type: 'enabled'; budgetTokens: number } | undefined,
): Promise<any> {
    let body: any;
    const fetchStub = (async (_url: unknown, init?: { body?: unknown }) => {
        body = JSON.parse(String(init?.body));
        return new Response(
            JSON.stringify({
                id: 'msg',
                type: 'message',
                role: 'assistant',
                model,
                content: [
                    {
                        type: 'tool_use',
                        id: 'tu',
                        name: 'json',
                        input: { violations: [] },
                    },
                ],
                stop_reason: 'tool_use',
                usage: { input_tokens: 1, output_tokens: 1 },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
        );
    }) as unknown as typeof fetch;

    const built = anthropicModule.build(
        {
            provider,
            model,
            apiKey: 'k',
            baseURL:
                provider === 'anthropic_compatible'
                    ? 'https://api.deepseek.com/anthropic'
                    : undefined,
        } as any,
        { fetch: fetchStub },
    );
    await generateText({
        model: built,
        prompt: 'review',
        output: Output.object({ schema: SCHEMA }),
        providerOptions: thinking
            ? {
                  anthropic: {
                      thinking,
                      // Force the json tool route on every model, so the
                      // case under test does not depend on the SDK's catalog.
                      structuredOutputMode: 'jsonTool' as const,
                  },
              }
            : { anthropic: { structuredOutputMode: 'jsonTool' as const } },
    });
    return body;
}

describe('forced json tool on Anthropic-compatible thinking upstreams', () => {
    it('DeepSeek with budget thinking keeps the json tool forced (wire as before @ai-sdk/anthropic 40a4ce1)', async () => {
        const body = await structuredBody(
            'anthropic_compatible',
            'deepseek-v4-pro',
            { type: 'enabled', budgetTokens: 2048 },
        );

        expect(body.thinking).toEqual({ type: 'enabled', budget_tokens: 2048 });
        expect(body.tools.map((t: any) => t.name)).toEqual(['json']);
        expect(body.tool_choice).toEqual({
            type: 'any',
            disable_parallel_tool_use: true,
        });
    });

    it('without thinking the SDK already forces the tool, and nothing is rewritten', async () => {
        const body = await structuredBody(
            'anthropic_compatible',
            'deepseek-v4-pro',
            undefined,
        );

        expect(body.thinking).toBeUndefined();
        expect(body.tool_choice).toEqual({
            type: 'any',
            disable_parallel_tool_use: true,
        });
    });

    it('native Anthropic is left to the SDK: Claude rejects a forced tool while thinking', async () => {
        const body = await structuredBody('anthropic', 'claude-sonnet-4-5', {
            type: 'enabled',
            budgetTokens: 2048,
        });

        expect(body.tool_choice.type).toBe('auto');
    });
});

describe('restoreForcedJsonToolChoice', () => {
    const jsonTool = {
        name: 'json',
        description: 'Respond with a JSON object.',
        input_schema: {},
    };

    it('leaves auto alone when the only tools are the caller’s own', () => {
        expect(
            restoreForcedJsonToolChoice({
                thinking: { type: 'enabled', budget_tokens: 1024 },
                tool_choice: { type: 'auto' },
                tools: [{ name: 'readFile', description: 'Read a file' }],
            }),
        ).toBeUndefined();
    });

    it('leaves adaptive thinking alone', () => {
        expect(
            restoreForcedJsonToolChoice({
                thinking: { type: 'adaptive' },
                tool_choice: { type: 'auto' },
                tools: [jsonTool],
            }),
        ).toBeUndefined();
    });

    it('leaves a tool named json with another description alone', () => {
        expect(
            restoreForcedJsonToolChoice({
                thinking: { type: 'enabled', budget_tokens: 1024 },
                tool_choice: { type: 'auto' },
                tools: [{ ...jsonTool, description: 'Parse JSON' }],
            }),
        ).toBeUndefined();
    });
});
