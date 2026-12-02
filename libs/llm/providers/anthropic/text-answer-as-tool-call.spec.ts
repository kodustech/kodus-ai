/**
 * Proves the anthropic-compatible text-answer repair (issue #2867): when a
 * request FORCES a tool and the provider answers with the JSON object as plain
 * text instead of a `tool_use` block, the answer is rewritten into the tool
 * call the AI SDK reads — and nothing else is touched.
 *
 * The last two cases drive the REAL `@ai-sdk/anthropic` + `generateText` path
 * against a stubbed transport, so the proof is about what the SDK does with the
 * rewritten body (which tool name, which id shape), not about our reader alone.
 */
import { createAnthropic } from '@ai-sdk/anthropic';
import { generateText, NoObjectGeneratedError, Output } from 'ai';
import { z } from 'zod';
import {
    answerAsToolUse,
    forcedToolName,
    withTextAnswerAsToolCall,
} from './text-answer-as-tool-call';
import { anthropicModule } from './index';

const jsonResponse = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json; charset=utf-8' },
    });

/** The body a compatible upstream sends when it ignores `tool_choice`. */
const textAnswerBody = (answer: string) => ({
    id: 'msg_01',
    type: 'message',
    role: 'assistant',
    model: 'step-5',
    content: [{ type: 'text', text: answer }],
    stop_reason: 'end_turn',
    stop_sequence: null,
    usage: { input_tokens: 12, output_tokens: 34 },
});

/** The request the SDK sends for a structured call: one tool, forced. */
const forcedRequest = (choice: unknown, tools = [{ name: 'json' }]) =>
    JSON.stringify({ tools, tool_choice: choice });

/** A fetch stub that records the request body it was handed. */
const capturingFetch = (body: unknown) => {
    const seen: { body?: unknown } = {};
    const stub = (async (_input: unknown, init?: RequestInit) => {
        seen.body = init?.body;
        return jsonResponse(body);
    }) as typeof fetch;
    return { stub, seen };
};

interface ToolUseBlock {
    type: string;
    id: string;
    name: string;
    input: unknown;
}

describe('forcedToolName', () => {
    it('reads the tool name out of a `tool` choice', () => {
        expect(
            forcedToolName(forcedRequest({ type: 'tool', name: 'json' })),
        ).toBe('json');
    });

    it('resolves an `any` choice to the one declared tool', () => {
        expect(forcedToolName(forcedRequest({ type: 'any' }))).toBe('json');
    });

    it('refuses an `any` choice that names no single tool', () => {
        expect(
            forcedToolName(
                forcedRequest({ type: 'any' }, [
                    { name: 'json' },
                    { name: 'other' },
                ]),
            ),
        ).toBeNull();
    });

    it('forces nothing for auto, none, a missing choice or a bad body', () => {
        expect(forcedToolName(forcedRequest({ type: 'auto' }))).toBeNull();
        expect(forcedToolName(forcedRequest({ type: 'none' }))).toBeNull();
        expect(forcedToolName(JSON.stringify({ tools: [] }))).toBeNull();
        expect(forcedToolName('not json')).toBeNull();
        expect(forcedToolName(undefined)).toBeNull();
        // A streamed request body is left alone rather than consumed.
        expect(forcedToolName(new ReadableStream())).toBeNull();
    });
});

describe('answerAsToolUse', () => {
    it('turns a text answer that is one JSON object into a tool_use block', () => {
        const payload = textAnswerBody('{"duplicates":[{"a":1,"b":2}]}');
        const repaired = answerAsToolUse(payload, 'json') as {
            content: ToolUseBlock[];
            stop_reason: string;
        };

        expect(repaired.content).toHaveLength(1);
        expect(repaired.content[0]).toMatchObject({
            type: 'tool_use',
            name: 'json',
            input: { duplicates: [{ a: 1, b: 2 }] },
        });
        expect(repaired.content[0].id).toMatch(/^toolu_kodus_[0-9a-f]{16}$/);
        expect(repaired.stop_reason).toBe('tool_use');
    });

    it('joins every text block before parsing, as the SDK does', () => {
        const payload = {
            content: [
                { type: 'text', text: '{"duplica' },
                { type: 'text', text: 'tes":[]}' },
            ],
        };
        const repaired = answerAsToolUse(payload, 'json') as {
            content: ToolUseBlock[];
        };
        expect(repaired.content[0].input).toEqual({ duplicates: [] });
    });

    it('keeps a thinking block and drops only the text it replaces', () => {
        const payload = {
            content: [
                { type: 'thinking', thinking: 'reasoning', signature: '' },
                { type: 'text', text: '{"duplicates":[]}' },
            ],
        };
        const repaired = answerAsToolUse(payload, 'json') as {
            content: ToolUseBlock[];
        };
        expect(repaired.content.map((block) => block.type)).toEqual([
            'thinking',
            'tool_use',
        ]);
    });

    it('leaves a response that already has a tool_use untouched', () => {
        const payload = {
            content: [
                { type: 'text', text: 'thinking out loud' },
                { type: 'tool_use', id: 'toolu_real', name: 'json', input: {} },
            ],
        };
        expect(answerAsToolUse(payload, 'json')).toBe(payload);
    });

    it('leaves prose, a fenced answer, an array and a primitive untouched', () => {
        for (const answer of [
            'The two comments are duplicates.',
            '```json\n{"duplicates":[]}\n```',
            '[{"a":1}]',
            '"just a string"',
            'null',
            '   ',
        ]) {
            const payload = textAnswerBody(answer);
            expect(answerAsToolUse(payload, 'json')).toBe(payload);
        }
    });
});

describe('withTextAnswerAsToolCall', () => {
    it('rewrites a forced call answered in text', async () => {
        const { stub } = capturingFetch(
            textAnswerBody('{"duplicates":[{"a":1,"b":2}]}'),
        );
        const wrapped = withTextAnswerAsToolCall(stub);

        const res = await wrapped(
            'https://api.stepfun.ai/step_plan/v1/messages',
            {
                method: 'POST',
                body: forcedRequest({ type: 'any' }),
            },
        );
        const parsed = (await res.json()) as { content: ToolUseBlock[] };

        expect(parsed.content[0]).toMatchObject({
            type: 'tool_use',
            name: 'json',
            input: { duplicates: [{ a: 1, b: 2 }] },
        });
    });

    it('keeps every other field of the message (usage, model, id)', async () => {
        const { stub } = capturingFetch(textAnswerBody('{"a":1}'));
        const wrapped = withTextAnswerAsToolCall(stub);

        const res = await wrapped('https://api.stepfun.ai/v1/messages', {
            method: 'POST',
            body: forcedRequest({ type: 'any' }),
        });
        const parsed = (await res.json()) as Record<string, unknown>;

        expect(parsed).toMatchObject({
            id: 'msg_01',
            type: 'message',
            role: 'assistant',
            model: 'step-5',
            usage: { input_tokens: 12, output_tokens: 34 },
        });
    });

    it('passes a request that forces no tool through byte-for-byte', async () => {
        const body = textAnswerBody('{"a":1}');
        const { stub } = capturingFetch(body);
        const wrapped = withTextAnswerAsToolCall(stub);

        const res = await wrapped('https://api.stepfun.ai/v1/messages', {
            method: 'POST',
            body: forcedRequest({ type: 'auto' }),
        });
        await expect(res.json()).resolves.toEqual(body);
    });

    it('passes a non-JSON (streaming) body and an error response through', async () => {
        const sse = 'event: content_block_delta\ndata: {}\n\n';
        const streaming = withTextAnswerAsToolCall(
            (async () =>
                new Response(sse, {
                    status: 200,
                    headers: { 'content-type': 'text/event-stream' },
                })) as unknown as typeof fetch,
        );
        const streamed = await streaming('https://x/v1/messages', {
            method: 'POST',
            body: forcedRequest({ type: 'any' }),
        });
        expect(await streamed.text()).toBe(sse);

        const failing = withTextAnswerAsToolCall((async () =>
            jsonResponse(
                { error: { message: 'tool_choice is not supported' } },
                400,
            )) as unknown as typeof fetch);
        const failed = await failing('https://x/v1/messages', {
            method: 'POST',
            body: forcedRequest({ type: 'any' }),
        });
        expect(failed.status).toBe(400);
        await expect(failed.json()).resolves.toEqual({
            error: { message: 'tool_choice is not supported' },
        });
    });
});

describe('the real SDK path (issue #2867)', () => {
    const schema = z.object({
        duplicates: z.array(z.object({ a: z.number(), b: z.number() })),
    });
    const answer = '{"duplicates":[{"a":1,"b":2},{"a":3,"b":4}]}';

    const askSdk = (transport: typeof fetch) =>
        generateText({
            model: createAnthropic({
                apiKey: 'test-key',
                baseURL: 'https://api.stepfun.ai/step_plan/v1',
                fetch: transport,
            })('step-5'),
            output: Output.object({ schema }),
            prompt: 'Which pairs are duplicates? Respond with a JSON object.',
        });

    it('reads the answer once the transport rewrites it', async () => {
        const { stub, seen } = capturingFetch(textAnswerBody(answer));
        const result = await askSdk(withTextAnswerAsToolCall(stub));

        // The SDK's own request really is a forced single-tool call named
        // `json` — the premise this repair reads the tool name from.
        expect(forcedToolName(seen.body)).toBe('json');
        expect(result.output).toEqual({
            duplicates: [
                { a: 1, b: 2 },
                { a: 3, b: 4 },
            ],
        });
    });

    it('fails on the same answer without the rewrite', async () => {
        const { stub } = capturingFetch(textAnswerBody(answer));
        await expect(askSdk(stub)).rejects.toBeInstanceOf(
            NoObjectGeneratedError,
        );
    });

    it('is what the anthropic_compatible module composes into its transport', async () => {
        // The wiring itself: the module builds the compatible model from the
        // user's baseURL, and the repair is inside the transport it gets.
        const { stub, seen } = capturingFetch(textAnswerBody(answer));
        const model = anthropicModule.build(
            {
                provider: 'anthropic_compatible',
                model: 'step-5',
                apiKey: 'test-key',
                baseURL: 'https://api.stepfun.ai/step_plan',
            } as never,
            { fetch: stub },
        );

        const result = await generateText({
            model,
            output: Output.object({ schema }),
            prompt: 'Which pairs are duplicates? Respond with a JSON object.',
        });

        expect(forcedToolName(seen.body)).toBe('json');
        expect(result.output).toEqual({
            duplicates: [
                { a: 1, b: 2 },
                { a: 3, b: 4 },
            ],
        });
    });
});
