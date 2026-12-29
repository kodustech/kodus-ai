/**
 * An agent loop on Anthropic's own API must read every earlier step from cache.
 * That takes two things on the wire, and both are asserted on the request bodies
 * the real adapter writes: the automatic `cache_control` on every request, and
 * each request opening with an exact copy of the one before it. Offline: fetch
 * is intercepted, no provider is called.
 */
jest.mock('@libs/common/utils/crypto', () => ({
    decrypt: (value: string) => value,
    encrypt: (value: string) => value,
}));

import { tool } from 'ai';
import { z } from 'zod';
import type { NormalizedModel } from './byok-config';
import { LLM } from './llm';
import { CACHE_PREFIX_BOUNDARY } from './prompt-cache-boundary';

const EPHEMERAL = { type: 'ephemeral' };

describe('agent loop conversation cache on the wire', () => {
    it('caches the whole conversation of a custom agent on every step', async () => {
        const bodies = await runLoop({
            slot: { provider: 'anthropic', model: 'claude-opus-5-6' },
            system: `shared rules${CACHE_PREFIX_BOUNDARY}agent rules`,
            toolSteps: 3,
        });

        expect(bodies).toHaveLength(4);
        for (const body of bodies) {
            expect(body.cache_control).toEqual(EPHEMERAL);
            // The automatic breakpoint takes a slot too, so only the system
            // parts are marked.
            expect(markedBlocks(body)).toEqual([
                {
                    type: 'text',
                    text: 'shared rules',
                    cache_control: EPHEMERAL,
                },
                { type: 'text', text: 'agent rules', cache_control: EPHEMERAL },
            ]);
        }
        for (let i = 1; i < bodies.length; i++) {
            const previous = promptBlocks(bodies[i - 1]);
            const current = promptBlocks(bodies[i]);
            expect(current.length).toBeGreaterThan(previous.length);
            expect(current.slice(0, previous.length)).toEqual(previous);
        }
    });

    it('marks a single-part system prompt once', async () => {
        const [body] = await runLoop({
            slot: { provider: 'anthropic', model: 'claude-opus-5-6' },
            system: 'review rules',
            toolSteps: 0,
        });

        expect(body.cache_control).toEqual(EPHEMERAL);
        expect(markedBlocks(body)).toEqual([
            { type: 'text', text: 'review rules', cache_control: EPHEMERAL },
        ]);
    });

    it("keeps the slot's thinking, effort and own cacheControl", async () => {
        const [body] = await runLoop({
            slot: {
                provider: 'anthropic',
                model: 'claude-opus-5-6',
                reasoningConfigOverride: JSON.stringify({
                    thinking: { type: 'adaptive' },
                    effort: 'medium',
                    cacheControl: { type: 'ephemeral', ttl: '5m' },
                }),
            },
            system: 'review rules',
            toolSteps: 0,
        });

        expect(body.thinking).toEqual({
            type: 'adaptive',
            // The adapter's own default for this model.
            block_binding: { prefix_mismatch_behavior: 'drop_block' },
        });
        expect(body.output_config).toEqual({ effort: 'medium' });
        expect(body.cache_control).toEqual({ type: 'ephemeral', ttl: '5m' });
    });

    it('keeps thinking and effort passed by the caller', async () => {
        const [body] = await runLoop({
            slot: { provider: 'anthropic', model: 'claude-opus-5-6' },
            system: 'review rules',
            toolSteps: 0,
            providerOptions: {
                anthropic: { thinking: { type: 'adaptive' }, effort: 'low' },
            },
        });

        expect(body.thinking).toEqual({
            type: 'adaptive',
            // The adapter's own default for this model.
            block_binding: { prefix_mismatch_behavior: 'drop_block' },
        });
        expect(body.output_config).toEqual({ effort: 'low' });
        expect(body.cache_control).toEqual(EPHEMERAL);
    });

    it.each([
        [
            'a slot override that clears the vendor options',
            { reasoningConfigOverride: '{"anthropic":null}' },
            undefined,
        ],
        [
            'a caller that clears cacheControl',
            {},
            { anthropic: { cacheControl: undefined } },
        ],
    ])(
        'keeps the per-block markers under %s',
        async (_name, override, providerOptions) => {
            const [body] = await runLoop({
                slot: {
                    provider: 'anthropic',
                    model: 'claude-opus-5-6',
                    ...override,
                },
                system: 'review rules',
                toolSteps: 0,
                providerOptions,
            });

            expect(body.cache_control).toBeUndefined();
            expect(
                markedBlocks(body).map((block) => block.name ?? block.text),
            ).toEqual(['read', 'review rules', 'the task']);
        },
    );

    it('sends no cache marker on a single-step call', async () => {
        const [body] = await runLoop({
            slot: { provider: 'anthropic', model: 'claude-opus-5-6' },
            system: 'review rules',
            toolSteps: 0,
            maxSteps: 1,
        });

        expect(body.cache_control).toBeUndefined();
        expect(markedBlocks(body)).toEqual([]);
    });

    it.each([
        [
            'an anthropic_compatible endpoint',
            {
                provider: 'anthropic_compatible',
                model: 'kimi-k2-code',
                baseURL: 'https://llm.example.test',
            },
        ],
        [
            'an anthropic slot behind a proxy',
            {
                provider: 'anthropic',
                model: 'claude-opus-5-6',
                baseURL: 'https://llm.example.test/v1',
            },
        ],
    ])('keeps the per-block markers on %s', async (_name, slot) => {
        const [body] = await runLoop({
            slot,
            system: 'review rules',
            toolSteps: 0,
        });

        expect(body.cache_control).toBeUndefined();
        expect(markedBlocks(body)).toEqual([
            {
                name: 'read',
                input_schema: {
                    $schema: 'http://json-schema.org/draft-07/schema#',
                    type: 'object',
                    properties: { path: { type: 'string' } },
                    required: ['path'],
                    additionalProperties: false,
                },
                cache_control: EPHEMERAL,
            },
            { type: 'text', text: 'review rules', cache_control: EPHEMERAL },
            { type: 'text', text: 'the task', cache_control: EPHEMERAL },
        ]);
    });
});

/** Run one agent loop that reads a file on each of its first `toolSteps` steps
 *  and then answers; returns the request bodies in order. */
async function runLoop(input: {
    slot: Partial<Record<keyof NormalizedModel, string>>;
    system: string;
    toolSteps: number;
    maxSteps?: number;
    providerOptions?: Record<string, unknown>;
}): Promise<any[]> {
    const bodies: any[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (_url: unknown, init?: { body?: unknown }) => {
        bodies.push(JSON.parse(String(init?.body)));
        const step = bodies.length;
        const done = step > input.toolSteps;
        return new Response(
            JSON.stringify({
                id: `msg_${step}`,
                type: 'message',
                role: 'assistant',
                model: input.slot.model,
                content: done
                    ? [{ type: 'text', text: 'done' }]
                    : [
                          {
                              type: 'thinking',
                              thinking: `thought ${step}`,
                              signature: `signature ${step}`,
                          },
                          {
                              type: 'tool_use',
                              id: `call_${step}`,
                              name: 'read',
                              input: { path: `file-${step}.ts` },
                          },
                      ],
                stop_reason: done ? 'end_turn' : 'tool_use',
                usage: { input_tokens: 1, output_tokens: 1 },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
        );
    }) as typeof fetch;

    try {
        await LLM.run({
            byokConfig: {
                apiKey: 'test-key',
                ...input.slot,
            } as unknown as NormalizedModel,
            system: input.system,
            messages: [{ role: 'user', content: 'the task' }],
            loop: {
                tools: {
                    grep: tool({
                        inputSchema: z.object({ pattern: z.string() }),
                        execute: async () => 'no match',
                    }),
                    read: tool({
                        inputSchema: z.object({ path: z.string() }),
                        execute: async ({ path }) => `contents of ${path}`,
                    }),
                },
                maxSteps: input.maxSteps ?? 10,
                // The runner's policies append step notes like this one.
                prepareStep: ({ messages, stepNumber }) =>
                    stepNumber === 1
                        ? {
                              messages: [
                                  ...messages,
                                  { role: 'user', content: 'step note' },
                              ],
                          }
                        : {},
            },
            providerOptions: input.providerOptions,
            runName: 'conversation-cache',
        });
    } finally {
        globalThis.fetch = realFetch;
    }
    return bodies;
}

/** Every block of the prompt, in the order Anthropic caches it. */
const wireBlocks = (body: any): any[] => [
    ...body.tools,
    ...body.system,
    ...body.messages.flatMap((message: any) => message.content),
];

const markedBlocks = (body: any): any[] =>
    wireBlocks(body).filter((block) => block.cache_control);

/** The prompt without its markers, each message block with its role. */
const promptBlocks = (body: any): any[] =>
    [
        ...body.tools,
        ...body.system,
        ...body.messages.flatMap((message: any) =>
            message.content.map((block: any) => ({
                role: message.role,
                ...block,
            })),
        ),
    ].map(({ cache_control: _marker, ...block }) => block);
