/**
 * Cost metering reads token usage that each `@ai-sdk/*` provider builds from
 * its own wire response (`readAiSdkUsage` over the `generateText` result). The
 * conformance harness (providers/kernel/conformance.ts) replays usage through a
 * MOCK model, so it never runs that provider-side mapping — and that mapping is
 * exactly what a patch release of a provider can change without a type error
 * (input including or excluding cached tokens, cache writes reported or not,
 * reasoning nested or flat).
 *
 * This spec answers a real provider response, as the API sends it, through the
 * real provider package and pins what reaches the cost pipeline. A provider bump
 * that changes any of these numbers fails here instead of in the invoice.
 * Offline: `fetch` is stubbed per provider, nothing leaves the process.
 */
import { createAnthropic } from '@ai-sdk/anthropic';
import { createAmazonBedrock } from '@ai-sdk/amazon-bedrock';
import { createGoogleGenerativeAI } from '@ai-sdk/google';
import { createOpenAI } from '@ai-sdk/openai';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { generateText, type LanguageModel } from 'ai';

import { readAiSdkUsage, type AiSdkUsage } from './ai-sdk-usage';

function answering(body: unknown): typeof fetch {
    return (async () =>
        new Response(JSON.stringify(body), {
            status: 200,
            headers: { 'content-type': 'application/json' },
        })) as unknown as typeof fetch;
}

async function usageOf(model: LanguageModel): Promise<{
    step: AiSdkUsage;
    total: AiSdkUsage;
}> {
    const result = await generateText({ model, prompt: 'usage' });
    return {
        step: readAiSdkUsage(result.usage),
        total: readAiSdkUsage(result.totalUsage),
    };
}

describe('provider wire usage → cost pipeline fields', () => {
    it('Anthropic: input is the full prompt (uncached + cache read + cache write), writes and reads split out', async () => {
        const model = createAnthropic({
            apiKey: 'k',
            fetch: answering({
                id: 'msg_1',
                type: 'message',
                role: 'assistant',
                model: 'claude-sonnet-4-5',
                content: [{ type: 'text', text: 'ok' }],
                stop_reason: 'end_turn',
                usage: {
                    input_tokens: 100,
                    output_tokens: 50,
                    cache_creation_input_tokens: 30,
                    cache_read_input_tokens: 20,
                },
            }),
        })('claude-sonnet-4-5');

        const { step, total } = await usageOf(model);

        expect(step).toEqual({
            inputTokens: 150,
            outputTokens: 50,
            totalTokens: 200,
            // The Messages API bills thinking inside output_tokens and reports
            // no split, so there is none to read.
            reasoningTokens: undefined,
            cacheReadTokens: 20,
            cacheWriteTokens: 30,
        });
        expect(total).toEqual(step);
    });

    it('OpenAI Responses: cached input and reasoning output come from the *_details objects', async () => {
        const model = createOpenAI({
            apiKey: 'k',
            fetch: answering({
                id: 'resp_1',
                object: 'response',
                created_at: 0,
                status: 'completed',
                model: 'gpt-5.4',
                output: [
                    {
                        type: 'message',
                        id: 'msg_1',
                        role: 'assistant',
                        status: 'completed',
                        content: [
                            {
                                type: 'output_text',
                                text: 'ok',
                                annotations: [],
                            },
                        ],
                    },
                ],
                usage: {
                    input_tokens: 150,
                    input_tokens_details: { cached_tokens: 20 },
                    output_tokens: 50,
                    output_tokens_details: { reasoning_tokens: 10 },
                    total_tokens: 200,
                },
            }),
        })('gpt-5.4');

        const { step } = await usageOf(model);

        expect(step).toEqual({
            inputTokens: 150,
            outputTokens: 50,
            totalTokens: 200,
            reasoningTokens: 10,
            cacheReadTokens: 20,
            cacheWriteTokens: undefined,
        });
    });

    it('OpenAI-compatible Chat Completions: prompt/completion details map the same way', async () => {
        const model = createOpenAICompatible({
            name: 'openai-compatible',
            apiKey: 'k',
            baseURL: 'https://compatible.example/v1',
            fetch: answering({
                id: 'chat_1',
                object: 'chat.completion',
                created: 0,
                model: 'kimi-k2.6',
                choices: [
                    {
                        index: 0,
                        message: { role: 'assistant', content: 'ok' },
                        finish_reason: 'stop',
                    },
                ],
                usage: {
                    prompt_tokens: 150,
                    completion_tokens: 50,
                    total_tokens: 200,
                    prompt_tokens_details: { cached_tokens: 20 },
                    completion_tokens_details: { reasoning_tokens: 10 },
                },
            }),
        })('kimi-k2.6');

        const { step } = await usageOf(model);

        expect(step).toEqual({
            inputTokens: 150,
            outputTokens: 50,
            totalTokens: 200,
            reasoningTokens: 10,
            cacheReadTokens: 20,
            cacheWriteTokens: undefined,
        });
    });

    it('Gemini: thoughts are output, implicit cache is a read, tool-use prompt tokens are input', async () => {
        const model = createGoogleGenerativeAI({
            apiKey: 'k',
            fetch: answering({
                candidates: [
                    {
                        content: { parts: [{ text: 'ok' }], role: 'model' },
                        finishReason: 'STOP',
                    },
                ],
                usageMetadata: {
                    promptTokenCount: 150,
                    cachedContentTokenCount: 20,
                    toolUsePromptTokenCount: 5,
                    candidatesTokenCount: 40,
                    thoughtsTokenCount: 10,
                    totalTokenCount: 205,
                },
            }),
        })('gemini-2.5-pro');

        const { step } = await usageOf(model);

        // @ai-sdk/google >= 4.0.75 adds `toolUsePromptTokenCount` (prompt tokens
        // the model spent reading tool results it fetched itself) to input:
        // 150 + 5. Before, those 5 billed tokens never reached the meter.
        expect(step).toEqual({
            inputTokens: 155,
            // candidates + thoughts: Gemini bills thoughts as output.
            outputTokens: 50,
            totalTokens: 205,
            reasoningTokens: 10,
            cacheReadTokens: 20,
            cacheWriteTokens: undefined,
        });
    });

    it('Bedrock Converse: cache read and write are reported on top of uncached input', async () => {
        const model = createAmazonBedrock({
            region: 'us-east-1',
            apiKey: 'k',
            fetch: answering({
                output: {
                    message: { role: 'assistant', content: [{ text: 'ok' }] },
                },
                stopReason: 'end_turn',
                usage: {
                    inputTokens: 100,
                    outputTokens: 50,
                    totalTokens: 200,
                    cacheReadInputTokens: 20,
                    cacheWriteInputTokens: 30,
                },
            }),
        })('us.anthropic.claude-sonnet-4-5-20250929-v1:0');

        const { step } = await usageOf(model);

        expect(step).toEqual({
            inputTokens: 150,
            outputTokens: 50,
            totalTokens: 200,
            reasoningTokens: undefined,
            cacheReadTokens: 20,
            cacheWriteTokens: 30,
        });
    });
});
