/**
 * conversationAgent wiring — proves the harness migration end-to-end with a
 * mocked model (zero real LLM): resolveAgentModel -> AiSdkAgentRunner ->
 * finalText extraction -> recordAgentRunUsage. Guards the migration from silent
 * regressions (spec building, output extraction, cost emission, fallback).
 */
import { mockTextModel } from '../__test-utils__/mock-model';

// The runner resolves the model via LLM.run -> resolveModelConfig; mock it to
// return our mock model so the agent's real loop runs without touching BYOK.
const modelRef: { model: any } = { model: null };
jest.mock('@libs/llm/model-invocation', () => ({
    declaredAnswerTokens: async (_slot: unknown, answer: number) => answer,
    resolveModelConfig: () => ({
        model: modelRef.model,
        callOptions: {},
        providerOptions: {},
        modelName: 'mock',
        usageIdentity: {},
    }),
}));

// Captures the Langfuse TRACE-level attributes the run propagates. Real
// `propagateAttributes` only sets OTel context, so there is nothing to assert
// on without intercepting it here.
const propagated: { params: any[] } = { params: [] };
const rootUpdates: { name: string; arg: any }[] = [];
jest.mock('@langfuse/tracing', () => ({
    propagateAttributes: (params: any, fn: () => unknown) => {
        propagated.params.push(params);
        return fn();
    },
    startActiveObservation: (name: string, cb: (o: any) => unknown) =>
        cb({ update: (arg: any) => rootUpdates.push({ name, arg }) }),
}));

import { setLlmObservability } from '@libs/llm/llm-observability';
import { estimateTextTokens } from '@libs/llm/token-estimate';
import { openOnFirstUse } from '@libs/sandbox/domain/open-on-first-use';
import { jsonSchema, tool } from 'ai';
import { MockLanguageModelV3 } from 'ai/test';

import { ConversationAgentProvider } from './conversationAgent';
import {
    CONVERSATION_FALLBACK_MESSAGE,
    CONVERSATION_TIMEOUT_MESSAGE,
    CONVERSATION_PROVIDER_ERROR_MESSAGE,
} from './conversation-response.util';

const makeModel = (text: string) => mockTextModel(text);

/**
 * A model whose generation always throws — stands in for a network/timeout
 * error or a fired abort signal. The harness runner CATCHES this and returns a
 * RunState{status:'error'}, so `execute` must degrade to the provider-error
 * message and NEVER let the exception cross its boundary.
 */
function mockThrowingModel(
    err: Error = new Error('provider down'),
): MockLanguageModelV3 {
    return new MockLanguageModelV3({
        doGenerate: async () => {
            throw err;
        },
    });
}

/**
 * A model that answers a different text per successive call. Lets one spec
 * exercise the main run (call 0) and the never-empty `forceAnswer` retry
 * (call 1) with distinct outputs, since both share the one resolved model.
 */
function mockSequenceModel(texts: string[]): MockLanguageModelV3 {
    let call = 0;
    return new MockLanguageModelV3({
        doGenerate: async () => {
            const text = texts[Math.min(call, texts.length - 1)] ?? '';
            call++;
            return {
                content: text ? [{ type: 'text', text }] : [],
                finishReason: { unified: 'stop', raw: 'stop' },
                usage: {
                    inputTokens: {
                        total: 10,
                        noCache: 10,
                        cacheRead: 0,
                        cacheWrite: 0,
                    },
                    outputTokens: { total: 5, text: 5, reasoning: 0 },
                },
                warnings: [],
            } as any;
        },
    });
}

afterEach(() => setLlmObservability(undefined));

function build(slot: Record<string, unknown> | null = null) {
    // Cost is recorded by LLM.run's observability span (the port), not by the
    // agent. Register a spy port to assert the span carries the conversation attrs.
    const runAiSdkLLMInSpan = jest.fn((p: any) => p.exec());
    setLlmObservability({ runAiSdkLLMInSpan } as any);
    const parametersService = {
        findByKey: jest.fn().mockResolvedValue({ configValue: 'en-US' }),
    };
    const permissionValidationService = {
        // native: the agent asks the service for the conversation slot;
        // null → the env/managed default. resolveAgentModel is mocked, so the
        // harness wiring runs regardless of the resolved slot.
        resolveTaskSlot: jest.fn().mockResolvedValue(slot),
    };
    const mcpManagerService = {
        getConnections: jest.fn().mockResolvedValue([]),
    };
    const provider = new ConversationAgentProvider(
        parametersService as any,
        permissionValidationService as any,
        mcpManagerService as any,
    );
    return { provider, runAiSdkLLMInSpan, mcpManagerService };
}

const ctx = {
    organizationAndTeamData: { organizationId: 'org1', teamId: 't1' },
    thread: { id: 'th1' },
} as any;

describe('ConversationAgentProvider (harness wiring)', () => {
    it('runs on the harness and returns the model answer', async () => {
        modelRef.model = makeModel('here is your answer');
        const { provider, runAiSdkLLMInSpan } = build();

        const res = await provider.execute('hi', ctx);

        expect(res).toContain('here is your answer');
        // cost recorded by LLM.run's span, tagged with the conversation attrs.
        expect(runAiSdkLLMInSpan).toHaveBeenCalledWith(
            expect.objectContaining({
                attrs: expect.objectContaining({
                    agentName: 'ConversationalAgent',
                    phase: 'conversation',
                }),
            }),
        );
    });

    it("keeps what it sends the model within the slot's window (#2233)", async () => {
        const prompts: unknown[] = [];
        modelRef.model = new MockLanguageModelV3({
            doGenerate: async (options: any) => {
                prompts.push(options.prompt);
                return {
                    content: [{ type: 'text', text: 'reviewed' }],
                    finishReason: { unified: 'stop', raw: 'stop' },
                    usage: {
                        inputTokens: {
                            total: 10,
                            noCache: 10,
                            cacheRead: 0,
                            cacheWrite: 0,
                        },
                        outputTokens: { total: 5, text: 5, reasoning: 0 },
                    },
                    warnings: [],
                } as any;
            },
        });
        const { provider } = build({
            provider: 'openai_compatible',
            model: 'local-open-weights',
            apiKey: '',
            maxInputTokens: 32_000,
            maxOutputTokens: 4_000,
        });
        const diff = Array.from(
            { length: 6_000 },
            (_, line) => `+export const value${line} = compute('${line}');`,
        ).join('\n');
        expect(estimateTextTokens(diff)).toBeGreaterThan(60_000);

        const res = await provider.execute(`Review this diff:\n${diff}`, ctx);

        expect(res).toContain('reviewed');
        expect(prompts.length).toBeGreaterThan(0);
        for (const prompt of prompts) {
            // What the model receives, with the 4k answer it may write.
            expect(
                estimateTextTokens(JSON.stringify(prompt), {
                    worstCase: true,
                }) + 4_000,
            ).toBeLessThanOrEqual(32_000);
        }
    });

    // Review of #2793, round 2: on a small slot a question written above a
    // pasted stack trace was dropped, the long PR description kept.
    it('sends the developer question whole beside a PR description far over a small window', async () => {
        const prompts: unknown[] = [];
        modelRef.model = new MockLanguageModelV3({
            doGenerate: async (options: any) => {
                prompts.push(options.prompt);
                return {
                    content: [{ type: 'text', text: 'answered' }],
                    finishReason: { unified: 'stop', raw: 'stop' },
                    usage: {
                        inputTokens: {
                            total: 10,
                            noCache: 10,
                            cacheRead: 0,
                            cacheWrite: 0,
                        },
                        outputTokens: { total: 5, text: 5, reasoning: 0 },
                    },
                    warnings: [],
                } as any;
            },
        });
        const { provider } = build({
            provider: 'openai_compatible',
            model: 'local-open-weights',
            apiKey: '',
            maxInputTokens: 12_000,
        });
        const question = 'Why does the second sibling pay full price?';
        const trace = Array.from(
            { length: 500 },
            (_, i) => `    at fee.service.ts:${i + 10}:17`,
        ).join('\n');

        await provider.execute(`${question}\n\n${trace}`, {
            ...ctx,
            prepareContext: {
                pullRequest: { pullRequestNumber: 37 },
                repository: { id: 'r1', name: 'school' },
                pullRequestDescription:
                    'The fee applies a sibling discount. '.repeat(3_000),
            },
        });

        expect(prompts.length).toBeGreaterThan(0);
        const sent = JSON.stringify(prompts[0]);
        expect(sent).toContain(question);
        expect(
            estimateTextTokens(sent, { worstCase: true }),
        ).toBeLessThanOrEqual(12_000);
    });

    it('falls back when the model produces no usable text', async () => {
        modelRef.model = makeModel('');
        const { provider } = build();

        const res = await provider.execute('hi', ctx);

        expect(res).toBe(CONVERSATION_FALLBACK_MESSAGE);
    });

    it('groups the run under a Langfuse session so a thread reads as one conversation', async () => {
        // Trace-level attributes are only emitted when tracing is on — the same
        // gate `buildLangfuseTelemetry` uses for the observation payload.
        process.env.LANGFUSE_TRACING = 'true';
        process.env.LANGFUSE_PUBLIC_KEY = 'pk-test';
        process.env.LANGFUSE_SECRET_KEY = 'sk-test';
        propagated.params = [];
        rootUpdates.length = 0;
        modelRef.model = makeModel('answer');
        const { provider } = build();

        await provider.execute('hi', ctx);

        // Langfuse v4 reads the trace input from the root observation: the
        // developer's raw message, not the assembled context block.
        expect(rootUpdates[0]).toEqual({
            name: 'conversationAgent',
            arg: { input: 'hi' },
        });
        expect(rootUpdates[1]).toEqual({
            name: 'conversationAgent',
            arg: { output: 'answer' },
        });
        expect(propagated.params).toHaveLength(1);
        expect(propagated.params[0]).toMatchObject({
            traceName: 'conversationAgent',
            // A thread IS the session: every turn of the same conversation
            // lands under one Langfuse session instead of N orphan traces.
            sessionId: 'th1',
            // Org-level filtering in the Langfuse UI (parity with code-review).
            userId: 'org1',
            metadata: { organizationId: 'org1', teamId: 't1', threadId: 'th1' },
        });
    });

    it('does not propagate trace attributes when tracing is disabled', async () => {
        delete process.env.LANGFUSE_TRACING;
        propagated.params = [];
        modelRef.model = makeModel('answer');
        const { provider } = build();

        await provider.execute('hi', ctx);

        expect(propagated.params).toHaveLength(0);
    });

    it('replays only the tail of a long thread', async () => {
        const { provider } = build();
        const load = jest.fn().mockResolvedValue(
            Array.from({ length: 30 }, (_, i) => ({
                role: i % 2 === 0 ? 'user' : 'assistant',
                content: `turn-${i}`,
            })),
        );
        (provider as any).conversationStore = {
            load,
            append: jest.fn().mockResolvedValue(undefined),
        };

        const history = await (provider as any).loadThreadHistory(
            { id: 'th1' },
            { organizationId: 'org-1', teamId: 'team-1' },
        );

        // The record of the asking organization, not any record of the thread.
        expect(load).toHaveBeenCalledWith('th1', { organizationId: 'org-1' });
        expect(history).toHaveLength(10);
        expect(history.at(0).content).toBe('turn-20');
        expect(history.at(-1).content).toBe('turn-29');
    });

    it('reads a conversation stored under the earlier thread id, within the organization, before the current turns', async () => {
        const { provider } = build();
        const records: Record<
            string,
            Array<{ role: string; content: string }>
        > = {
            'TR-old': [
                { role: 'user', content: 'offer?' },
                { role: 'assistant', content: 'shall I?' },
            ],
            'th1': [{ role: 'user', content: 'yes' }],
        };
        const load = jest.fn(async (id: string) => records[id] ?? []);
        (provider as any).conversationStore = {
            load,
            append: jest.fn().mockResolvedValue(undefined),
        };

        const history = await (provider as any).loadThreadHistory(
            { id: 'th1', metadata: { legacyThreadId: 'TR-old' } },
            { organizationId: 'org-1', teamId: 'team-1' },
        );

        expect(load).toHaveBeenCalledWith('TR-old', {
            organizationId: 'org-1',
        });
        expect(history.map((m: { content: string }) => m.content)).toEqual([
            'offer?',
            'shall I?',
            'yes',
        ]);
    });

    it('does not read the earlier thread id without an organization', async () => {
        const { provider } = build();
        const load = jest.fn().mockResolvedValue([]);
        (provider as any).conversationStore = {
            load,
            append: jest.fn().mockResolvedValue(undefined),
        };

        await (provider as any).loadThreadHistory(
            { id: 'th1', metadata: { legacyThreadId: 'TR-old' } },
            {},
        );

        expect(load).toHaveBeenCalledTimes(1);
        expect(load).not.toHaveBeenCalledWith('TR-old', expect.anything());
    });

    it('answers without history when the store fails', async () => {
        const { provider } = build();
        modelRef.model = makeModel('answer');
        (provider as any).conversationStore = {
            load: jest.fn().mockRejectedValue(new Error('mongo down')),
            append: jest.fn().mockResolvedValue(undefined),
        };

        await expect(provider.execute('hi', ctx)).resolves.toBe('answer');
    });

    it('requires organization data and a thread', async () => {
        modelRef.model = makeModel('x');
        const { provider } = build();

        await expect(provider.execute('hi', {} as any)).rejects.toThrow();
        await expect(
            provider.execute('hi', {
                organizationAndTeamData: { organizationId: 'o' },
            } as any),
        ).rejects.toThrow();
    });
});

describe("ConversationAgentProvider — the organization's MCP servers", () => {
    it('connects to none of them when the caller grants no access', async () => {
        modelRef.model = makeModel('answer');
        const { provider, mcpManagerService } = build();

        await expect(provider.execute('hi', ctx)).resolves.toContain('answer');

        expect(mcpManagerService.getConnections).not.toHaveBeenCalled();
    });

    it('connects for the repositories the caller grants', async () => {
        modelRef.model = makeModel('answer');
        const { provider, mcpManagerService } = build();
        const repositories = [{ id: '42', names: ['api', 'acme/api'] }];

        await provider.execute('hi', {
            ...ctx,
            organizationAccess: { repositories },
        });

        expect(mcpManagerService.getConnections).toHaveBeenCalledWith(
            ctx.organizationAndTeamData,
            true,
            { repositories },
        );
    });

    it('connects for every repository when the caller grants the organization', async () => {
        modelRef.model = makeModel('answer');
        const { provider, mcpManagerService } = build();

        await provider.execute('hi', { ...ctx, organizationAccess: {} });

        expect(mcpManagerService.getConnections).toHaveBeenCalledWith(
            ctx.organizationAndTeamData,
            true,
            { repositories: undefined },
        );
    });
});

/**
 * The PR's checkout opens on the first repository tool call, not before the
 * run (#2629): the tools and their prompt line are offered either way.
 */
describe('ConversationAgentProvider — sandbox opened on first read', () => {
    const usage = {
        inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
        outputTokens: { total: 5, text: 5, reasoning: 0 },
    };

    /** Step 1 greps and reads in parallel; step 2 answers. */
    function mockParallelReadsModel(): MockLanguageModelV3 {
        let call = 0;
        return new MockLanguageModelV3({
            doGenerate: async () =>
                (call++ === 0
                    ? {
                          content: [
                              {
                                  type: 'tool-call',
                                  toolCallId: 'c1',
                                  toolName: 'grep',
                                  input: JSON.stringify({ pattern: 'total' }),
                              },
                              {
                                  type: 'tool-call',
                                  toolCallId: 'c2',
                                  toolName: 'readFile',
                                  input: JSON.stringify({
                                      path: 'a.ts',
                                      start: 1,
                                      end: 2,
                                  }),
                              },
                          ],
                          finishReason: {
                              unified: 'tool-calls',
                              raw: 'tool_calls',
                          },
                          usage,
                          warnings: [],
                      }
                    : {
                          content: [{ type: 'text', text: 'it is on line 1' }],
                          finishReason: { unified: 'stop', raw: 'stop' },
                          usage,
                          warnings: [],
                      }) as any,
        });
    }

    it('offers the repository tools without opening the sandbox for a reply that reads nothing', async () => {
        modelRef.model = makeModel('thanks!');
        const { provider } = build();
        const openSandbox = jest.fn();

        await provider.execute('thanks', { ...ctx, openSandbox });

        const call = modelRef.model.doGenerateCalls[0];
        expect(call.tools.map((t: any) => t.name)).toEqual(
            expect.arrayContaining(['grep', 'readFile', 'listDir', 'exec']),
        );
        expect(JSON.stringify(call.prompt)).toContain('grep / readFile');
        expect(openSandbox).not.toHaveBeenCalled();
    });

    it('opens one sandbox for the parallel first reads', async () => {
        modelRef.model = mockParallelReadsModel();
        const { provider } = build();
        const remoteCommands = {
            grep: jest.fn().mockResolvedValue('a.ts:1:total'),
            read: jest.fn().mockResolvedValue('const total = 1;'),
            listDir: jest.fn(),
        };
        const open = jest.fn().mockResolvedValue({
            type: 'e2b',
            remoteCommands,
        });

        const res = await provider.execute('where is total?', {
            ...ctx,
            openSandbox: openOnFirstUse(open).open,
        });

        expect(res).toContain('it is on line 1');
        expect(open).toHaveBeenCalledTimes(1);
        expect(remoteCommands.grep).toHaveBeenCalledWith(
            'total',
            '.',
            undefined,
        );
        expect(remoteCommands.read).toHaveBeenCalledWith('a.ts', 1, 2);
    });

    it('offers no repository tools without an opener', async () => {
        modelRef.model = makeModel('hi');
        const { provider } = build();

        await provider.execute('hi', ctx);

        const call = modelRef.model.doGenerateCalls[0];
        expect(call.tools?.map((t: any) => t.name) ?? []).not.toContain('grep');
        expect(JSON.stringify(call.prompt)).not.toContain('grep / readFile');
    });
});

/**
 * LLM.run I/O contract matrix — the DETERMINISTIC parse + fail-safe layer of
 * this boundary. This agent emits FREE TEXT (no structured `resultToolName`,
 * no json_schema call): the LLM answer flows
 *   runner.run -> finalText(state) [string] -> normalizeConversationResponse
 *   -> withVerifiedOutcome / fallback -> ALWAYS a string.
 *
 * The declared payload `D` is therefore "the plain-text reply to post", and the
 * parse boundary is `normalizeConversationResponse`, whose documented contract
 * is: the ONLY recognized wrapper is a `{ content }` envelope (object or
 * JSON-string, up to 4 levels deep); every other value is either returned as
 * literal prose (a legitimate answer) or nulls out so the caller surfaces an
 * OBSERVABLE fallback message — never a silent wrong answer.
 *
 * Rows 21-25 (typed value coercion: boolean/enum/index) are N/A — the payload
 * has no typed value fields, it is prose. Row 41 (off-by-one batch) is N/A —
 * the conversation is a single-turn ReAct loop with no input batching. Row 42
 * (permutation -> equivalent decision) is N/A — decision equivalence is
 * conversation QUALITY (the eval track), out of scope here; the parse and
 * return-shape are trivially order-independent. Dimension E (N-model
 * strict/json_object gate) does not apply: there is no structured-output-gate
 * at this boundary, so the same envelope parse runs provider-agnostically. The
 * parse layer itself is covered in conversation-response.util.spec.ts.
 */
describe('ConversationAgentProvider — fail-safe & return-shape contract (execute boundary)', () => {
    // ── C. Transport / fail-safe at the run boundary ───────────────────────

    it('[C30] a model/provider throw never crosses the boundary — it degrades to the provider-error message', async () => {
        modelRef.model = mockThrowingModel(new Error('ECONNRESET'));
        const { provider } = build();

        await expect(provider.execute('hi', ctx)).resolves.toBe(
            CONVERSATION_PROVIDER_ERROR_MESSAGE,
        );
    });

    it('never-empty guard: an empty main run recovers via the single forceAnswer retry', async () => {
        // call 0 (main) -> empty; call 1 (forceAnswer) -> real text.
        modelRef.model = mockSequenceModel(['', 'recovered on retry']);
        const { provider } = build();

        await expect(provider.execute('hi', ctx)).resolves.toBe(
            'recovered on retry',
        );
    });

    it('tells the forceAnswer retry which host the thread is on', async () => {
        const prompts: string[] = [];
        const texts = ['', 'recovered on retry'];
        modelRef.model = new MockLanguageModelV3({
            doGenerate: async (options: any) => {
                const user = options.prompt.find((m: any) => m.role === 'user');
                prompts.push(
                    user.content.map((part: any) => part.text).join(''),
                );
                const text = texts[prompts.length - 1] ?? '';
                return {
                    content: text ? [{ type: 'text', text }] : [],
                    finishReason: { unified: 'stop', raw: 'stop' },
                    usage: {
                        inputTokens: {
                            total: 10,
                            noCache: 10,
                            cacheRead: 0,
                            cacheWrite: 0,
                        },
                        outputTokens: { total: 5, text: 5, reasoning: 0 },
                    },
                    warnings: [],
                } as any;
            },
        });
        const { provider } = build();

        await expect(
            provider.execute('hi', {
                ...ctx,
                prepareContext: { platformType: 'FORGEJO' },
            }),
        ).resolves.toBe('recovered on retry');
        expect(prompts).toHaveLength(2);
        expect(prompts[1]).toBe(
            "Reply to the user's message below. Write your reply in en-US — do NOT switch to the language the user wrote in:\n\nThis thread is on FORGEJO.\n\nhi",
        );
    });

    it('return-shape invariant: every path returns a non-empty string', async () => {
        const cases = ['plain answer', '', '{"content":""}'];
        for (const text of cases) {
            modelRef.model = makeModel(text);
            const { provider } = build();
            const res = await provider.execute('hi', ctx);
            expect(typeof res).toBe('string');
            expect(res.length).toBeGreaterThan(0);
        }
    });

    // ── D. Input variants ──────────────────────────────────────────────────

    it('[D39] null/undefined optional fields (no thread id, no prepareContext) still return a string', async () => {
        modelRef.model = makeModel('answer without ids');
        const { provider } = build();

        const res = await provider.execute('hi', {
            organizationAndTeamData: { organizationId: 'org1' },
            // thread present (required) but with no id; no prepareContext.
            thread: {},
        } as any);

        expect(res).toBe('answer without ids');
    });
});

describe('ConversationAgentProvider with member operations', () => {
    it('offers those tools instead of the decision tool, and answers after using one', async () => {
        const seen: any[] = [];
        let call = 0;
        modelRef.model = new MockLanguageModelV3({
            doGenerate: async (options: any) => {
                seen.push(options);
                const first = call++ === 0;
                return {
                    content: first
                        ? [
                              {
                                  type: 'tool-call',
                                  toolCallId: 'c1',
                                  toolName: 'kodusCallOperation',
                                  input: '{"operation":"x"}',
                              },
                          ]
                        : [{ type: 'text', text: 'Two are open.' }],
                    finishReason: first
                        ? { unified: 'tool-calls', raw: 'tool-calls' }
                        : { unified: 'stop', raw: 'stop' },
                    usage: {
                        inputTokens: {
                            total: 10,
                            noCache: 10,
                            cacheRead: 0,
                            cacheWrite: 0,
                        },
                        outputTokens: { total: 5, text: 5, reasoning: 0 },
                    },
                    warnings: [],
                } as any;
            },
        });
        const execute = jest.fn().mockResolvedValue('[1,2]');
        const { provider } = build();

        const reply = await provider.execute('which PRs are open?', {
            ...ctx,
            memberOperations: {
                guidance: 'GUIDANCE-MARK',
                tools: {
                    kodusCallOperation: tool({
                        description: 'call',
                        inputSchema: jsonSchema({
                            type: 'object',
                            properties: { operation: { type: 'string' } },
                        }),
                        execute,
                    }),
                },
            },
        });

        expect(reply).toContain('Two are open.');
        expect(execute).toHaveBeenCalledTimes(1);
        expect(seen[0].tools.map((t: any) => t.name)).toEqual([
            'kodusCallOperation',
        ]);
        expect(JSON.stringify(seen[0].prompt)).toContain('GUIDANCE-MARK');
    });

    it('never answers from nothing when the run reads until its last step', async () => {
        const calls: any[] = [];
        modelRef.model = new MockLanguageModelV3({
            doGenerate: async (options: any) => {
                calls.push(options);
                return {
                    content: [
                        {
                            type: 'tool-call',
                            toolCallId: `c${calls.length}`,
                            toolName: 'kodusCallOperation',
                            input: `{"operation":"x${calls.length}"}`,
                        },
                    ],
                    finishReason: { unified: 'tool-calls', raw: 'tool-calls' },
                    usage: {
                        inputTokens: {
                            total: 10,
                            noCache: 10,
                            cacheRead: 0,
                            cacheWrite: 0,
                        },
                        outputTokens: { total: 5, text: 5, reasoning: 0 },
                    },
                    warnings: [],
                } as any;
            },
        });
        const { provider } = build();

        const reply = await provider.execute('how did it go?', {
            ...ctx,
            memberOperations: {
                guidance: '',
                tools: {
                    kodusCallOperation: tool({
                        description: 'call',
                        inputSchema: jsonSchema({
                            type: 'object',
                            properties: { operation: { type: 'string' } },
                        }),
                        execute: async () => '[]',
                    }),
                },
            },
        });

        expect(reply).toContain(CONVERSATION_FALLBACK_MESSAGE);
        // The last step is told to answer, and has no tool to call.
        expect(JSON.stringify(calls.at(-1).prompt)).toContain(
            'your answer to the person',
        );
        expect(calls.at(-1).tools ?? []).toEqual([]);
        expect(JSON.stringify(calls[0].prompt)).not.toContain('Forgejo');
    });

    it('stops waiting for a model that hangs, and says so', async () => {
        jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
        try {
            let called = () => undefined as void;
            const asked = new Promise<void>((resolve) => (called = resolve));
            modelRef.model = new MockLanguageModelV3({
                doGenerate: ({ abortSignal }: any) => {
                    called();
                    return new Promise((_, reject) =>
                        abortSignal.addEventListener('abort', () =>
                            reject(abortSignal.reason),
                        ),
                    );
                },
            });
            const reply = build().provider.execute('hi', {
                ...ctx,
                memberOperations: { guidance: '', tools: {} },
            });
            await asked;
            await jest.advanceTimersByTimeAsync(3 * 60 * 1000);
            expect(await reply).toContain(CONVERSATION_TIMEOUT_MESSAGE);
        } finally {
            jest.useRealTimers();
        }
    });
});
