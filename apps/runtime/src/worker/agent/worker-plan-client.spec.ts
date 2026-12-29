jest.mock('@libs/llm/model-invocation', () => ({
    resolveModelConfig: jest.fn(),
}));
import { randomUUID } from 'crypto';
import { MockLanguageModelV3 } from 'ai/test';
import { createOpenAI } from '@ai-sdk/openai';
import { createAnthropic } from '@ai-sdk/anthropic';
import { createGoogleGenerativeAI } from '@ai-sdk/google';
import { createVertex } from '@ai-sdk/google-vertex';
import { resolveModelConfig } from '@libs/llm/model-invocation';
import { AiSdkAgentRunner } from '@libs/agent-harness/infrastructure/ai-sdk/ai-sdk-agent-runner';
import { RuntimeTestPlannerUseCase } from '@libs/runtime/api/application/use-cases/test-planner.use-case';
import { RuntimeModelTurnGatewayUseCase } from '@libs/runtime/api/application/use-cases/model-turn-gateway.use-case';
import { RuntimePlannerSourceUseCase } from '@libs/runtime/api/application/use-cases/planner-source.use-case';
import { ByokRuntimeModelTurnProvider } from '@libs/runtime/api/infrastructure/byok-model-turn.provider';
import { DEFAULT_OUTPUT_TOKENS } from '@libs/runtime/api/domain/budget';
import { signRunToken } from '@libs/runtime/api/domain/run-token';
import {
    clock,
    config,
    InMemoryLlmUsage,
    NOW,
    run,
    SECRET,
    SEAL_KEY,
    storeWith,
} from '@libs/runtime/api/__tests__/fixtures';
import { canaryKeyFrom, HmacCanaryVault } from '@libs/runtime/canary';
import { sealingKeyFrom } from '@libs/runtime/run';
import type { RuntimeGitPort } from '@libs/runtime/api/domain/ports';
import { SealedSecretOpener } from '../secrets/sealed-tokens';
import { SECOND_ASK, TEXT_SECOND_ASK, THOUGHT_SO_FAR, WorkerRunPlanClient } from './worker-plan-client';
import { HttpModelTurnClient } from './http-model-turn';
import { CanaryLeakError } from '../canary/canary';
import { configureDegrade } from '../../shared/observability/degrade';
import { CanaryGuardedRunPlanClient } from './http-run-plan';
import { RuntimeAgent } from './runtime-agent';
import { runRolesOf } from '../run/probe-roles';
import { LlmBudgetExceededError, LlmProviderQuotaError, LlmUnavailableError } from './llm-gateway';
import { answerFailure } from './product-call';

const plan = {
    probes: [
        {
            entryPoint: 'GET /orders',
            assertions: { kind: 'http', status: 200 },
            probe: {
                id: 'orders',
                purpose: 'orders list',
                expected: 'orders are listed',
                compare: ['status'],
                spec: {
                    kind: 'http',
                    target: { service: 'web', port: 3000 },
                    method: 'GET',
                    path: '/orders',
                    timeoutMs: 30000,
                },
            },
        },
    ],
    tests: [],
    claims: [],
    cannotProve: [],
};
function script(
    turns: Array<{ tool: string; input: unknown }> = [
        { tool: 'list_files', input: { path: '' } },
        { tool: 'read_file', input: { path: 'src/routes.ts' } },
        { tool: 'submit_plan', input: plan },
    ],
    /** A turn that comes before `turns[at]` and calls no tool, `times` in a row (once by default). */
    lost?: { at: number; turn: any; times?: number },
    /** The second reader's first turn, when it is not an answer, and every turn it was asked. */
    reader?: { lost: any; asked: any[] },
) {
    const calls: any[] = [];
    let given = 0;
    const model = new MockLanguageModelV3({
        doGenerate: async (options) => {
            // The second reader of a live plan (plan-challenger.ts) has no tool: it goes through the same gateway and finds no gap here.
            if (!options.tools?.length && reader && reader.asked.push(options) === 1) return reader.lost;
            if (!options.tools?.length)
                return {
                    content: [{ type: 'text', text: '{"gaps":[]}' }],
                    finishReason: { unified: 'stop', raw: 'stop' },
                    usage: { inputTokens: { total: 100, noCache: 100, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 10, text: 10, reasoning: 0 } },
                    warnings: [],
                };
            calls.push(options);
            if (lost && calls.length - 1 >= lost.at && calls.length - 1 < lost.at + (lost.times ?? 1)) return lost.turn;
            const t = turns[given++];
            if (!t) throw new Error('unexpected extra model call');
            return {
                content: [
                    {
                        type: 'tool-call',
                        toolCallId: `call-${calls.length}`,
                        toolName: t.tool,
                        input: JSON.stringify(t.input),
                    },
                ],
                finishReason: { unified: 'tool-calls', raw: 'tool-calls' },
                usage: {
                    inputTokens: {
                        total: 100,
                        noCache: 100,
                        cacheRead: 0,
                        cacheWrite: 0,
                    },
                    outputTokens: { total: 10, text: 10, reasoning: 0 },
                },
                warnings: [],
            };
        },
    } as any);
    (resolveModelConfig as jest.Mock).mockReturnValue({
        model,
        callOptions: {},
        providerOptions: {},
        modelName: 'mock',
        usageIdentity: {},
    });
    return calls;
}
class Receipts {
    rows = new Map<string, any>();
    async claim(key: string, fingerprint: string) {
        const old = this.rows.get(key);
        if (old) return { fresh: false as const, ...old };
        this.rows.set(key, { fingerprint });
        return { fresh: true as const };
    }
    async complete(key: string, _fingerprint: string, response: unknown) {
        this.rows.get(key).response = response;
    }
}
async function fixture(slot?: any) {
    const r = run({ state: 'testing' }),
        usage = new InMemoryLlmUsage();
    const cfg = config({
        llmBudget: {
            perRun: 500_000,
            perPullRequest: 1_000_000,
            perOrgPerDay: 5_000_000,
        },
    });
    const runs = await storeWith(r);
    const token = signRunToken(
        {
            runId: r.runId,
            attempt: 1,
            organizationId: r.organizationId,
            teamId: r.teamId,
            repositoryId: r.repositoryId,
            prNumber: r.prNumber,
            exp: NOW.getTime() / 1000 + 3600,
        },
        SECRET,
    );
    const secrets = new SealedSecretOpener(sealingKeyFrom(SEAL_KEY));
    const runToken = secrets.seal(token, r.runId);
    const vault = new HmacCanaryVault(canaryKeyFrom(sealingKeyFrom(SEAL_KEY)));
    const body = {
        runId: r.runId,
        round: 0,
        entryPoints: [{ id: 'GET /orders', kind: 'http_route' as const }],
        changedPaths: ['src/routes.ts'],
        diff: '--- src/routes.ts\n+++ src/routes.ts\n@@ -1 +1 @@\n-app.get("/orders", list)\n+app.get("/orders", changed)',
        targets: [{ service: 'web', port: 3000, kind: 'http' }],
        execLeft: 5,
        observations: [],
    };
    const git = {
        getPullRequestHead: async () => ({ headSha: r.headSha }),
        getPullRequestDiff: async () => ({
            files: [{ path: 'src/routes.ts', patch: '+changed' }],
            truncated: false,
        }),
        listFilesAtCommit: async () => ['src/routes.ts'],
        readFileAtCommit: async () => 'app.get("/orders", list);',
    } as unknown as RuntimeGitPort;
    const provider = new ByokRuntimeModelTurnProvider(
        { resolveTaskSlot: async () => slot },
        () => true,
    );
    const gateway = new RuntimeModelTurnGatewayUseCase(
        cfg,
        clock,
        runs,
        usage,
        provider,
        new Receipts(),
    );
    const source = new RuntimePlannerSourceUseCase(cfg, clock, runs, git);
    const fetchCalls: any[] = [];
    const fetch = async (url: string, init: RequestInit) => {
        fetchCalls.push({ url, init });
        try {
            const headers = init.headers as Record<string, string>;
            const input = {
                body: JSON.parse(init.body as string),
                authorization: headers.authorization,
            };
            const data = url.endsWith('/model-turn')
                ? await gateway.execute({
                      ...input,
                      sealedToken: headers['x-runtime-sealed-token'],
                      signal: init.signal ?? undefined,
                  })
                : await source.execute(input);
            return new Response(JSON.stringify({ data }), { status: 200 });
        } catch (e: any) {
            return new Response(
                JSON.stringify(e.getResponse?.() ?? { code: 'unavailable' }),
                { status: e.getStatus?.() ?? 500 },
            );
        }
    };
    const call = {
        runId: r.runId,
        attempt: 1,
        organizationId: r.organizationId,
        runToken,
        body,
    };
    const old = new RuntimeTestPlannerUseCase(
        cfg,
        clock,
        runs,
        new InMemoryLlmUsage(),
        git,
        {
            forOrganization: async () => ({
                runner: new AiSdkAgentRunner(undefined),
                model: 'mock',
            }),
        },
    );
    return {
        r,
        usage,
        token,
        runToken,
        body,
        fetch,
        fetchCalls,
        call,
        old,
        vault,
        secrets,
        git,
    };
}
describe('worker-hosted planner through production gateway', () => {
    it('runs the same core/tools/SDK loop and produces the same plan and usage as the API-hosted path', async () => {
        const h = await fixture();
        const oldCalls = script();
        const expected = await h.old.execute({
            authorization: `Bearer ${h.token}`,
            body: h.body,
        });
        const newCalls = script();
        const actual = await new WorkerRunPlanClient('https://product.test', {
            secrets: h.secrets,
            canaries: h.vault,
            fetch: h.fetch,
        }).plan(h.call);
        expect(actual).toEqual(expected);
        expect(actual.status).toBe('planned');
        expect(actual.usage).toEqual({ inputTokens: 300, outputTokens: 30 });
        expect(newCalls.map((c) => c.prompt)).toEqual(
            oldCalls.map((c) => c.prompt),
        );
        expect(newCalls.map((c) => c.tools)).toEqual(
            oldCalls.map((c) => c.tools),
        );
        expect(
            h.fetchCalls.filter((c) => c.url.endsWith('/model-turn')),
        ).toHaveLength(3);
        expect(await h.usage.totalForRun(h.r.runId)).toBe(330);
        const modelBodies = h.fetchCalls
            .filter((c) => c.url.endsWith('/model-turn'))
            .map((c) => c.init.body)
            .join('');
        expect(modelBodies).not.toContain(h.token);
        expect(modelBodies).not.toContain(h.runToken);
    });
    it('checks canaries before each outbound model turn and sends immutable transport context outside model frames', async () => {
        const h = await fixture();
        const fetch = jest.fn(async () => new Response('{}'));
        const client = new HttpModelTurnClient('https://product.test', {
            secrets: h.secrets,
            canaries: h.vault,
            fetch,
        });
        const request: any = {
            v: 1,
            scope: { runId: h.r.runId, attempt: 1, turnId: randomUUID() },
            task: 'runtime.plan',
            toolset: 'runtime-planner-v1',
            call: {
                tools: [],
                prompt: [
                    {
                        role: 'user',
                        content: [
                            {
                                type: 'text',
                                text: h.vault.forRun(h.call)[0].value,
                            },
                        ],
                    },
                ],
            },
        };
        await expect(
            client.complete({ ...h.call, request }),
        ).rejects.toBeInstanceOf(CanaryLeakError);
        expect(fetch).not.toHaveBeenCalled();
    });
    // Behavior: a turn has all of its time after the API's request limit made it wait.
    it('waiting for the request limit takes nothing from the time of the turn', async () => {
        const h = await fixture();
        const aborted: boolean[] = [];
        const fetch = jest.fn(async (..._args: Parameters<typeof globalThis.fetch>) => {
            aborted.push(!!_args[1]?.signal?.aborted);
            return aborted.length === 1 ? new Response('slow down', { status: 429, headers: { 'content-type': 'text/plain' } }) : new Response('{}', { status: 400 });
        });
        const client = new HttpModelTurnClient('https://product.test', { secrets: h.secrets, canaries: h.vault, fetch, timeoutMs: 40, rateLimitWaitsMs: [80] });
        const request: any = {
            v: 1,
            scope: { runId: h.r.runId, attempt: 1, turnId: randomUUID() },
            task: 'runtime.plan',
            toolset: 'runtime-planner-v1',
            call: { tools: [], prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] },
        };
        await expect(client.complete({ ...h.call, request })).rejects.toEqual(new LlmUnavailableError(answerFailure('the Runtime model gateway', 400, {})));
        expect(aborted).toEqual([false, false]);
    });
    it('refuses oversized streamed responses and never follows a redirect with authorization', async () => {
        const h = await fixture();
        const fetch = jest.fn(async (..._args: Parameters<typeof globalThis.fetch>) => new Response('x'.repeat(1_005_000)));
        const client = new HttpModelTurnClient('https://product.test', {
            secrets: h.secrets,
            canaries: h.vault,
            fetch,
        });
        const request: any = {
            v: 1,
            scope: { runId: h.r.runId, attempt: 1, turnId: randomUUID() },
            task: 'runtime.plan',
            toolset: 'runtime-planner-v1',
            call: {
                tools: [],
                prompt: [
                    {
                        role: 'user',
                        content: [{ type: 'text', text: 'bounded' }],
                    },
                ],
            },
        };
        await expect(
            client.complete({ ...h.call, request }),
        ).rejects.toBeInstanceOf(LlmUnavailableError);
        expect(fetch.mock.calls[0][1]).toMatchObject({
            redirect: 'error',
            headers: expect.objectContaining({
                'x-runtime-sealed-token': h.runToken,
            }),
        });
    });
    it('names a firewall page (a 403 that is not JSON) as a refusal in front of the API, not as invalid JSON', async () => {
        const h = await fixture();
        const fetch = jest.fn(async (..._args: Parameters<typeof globalThis.fetch>) => new Response('<html><body>403 Forbidden</body></html>', { status: 403 }));
        const client = new HttpModelTurnClient('https://product.test', { secrets: h.secrets, canaries: h.vault, fetch });
        const request: any = {
            v: 1,
            scope: { runId: h.r.runId, attempt: 1, turnId: randomUUID() },
            task: 'runtime.plan',
            toolset: 'runtime-planner-v1',
            call: { tools: [], prompt: [{ role: 'user', content: [{ type: 'text', text: 'bounded' }] }] },
        };
        const err = await client.complete({ ...h.call, request }).catch((e) => e);
        expect(err).toBeInstanceOf(LlmUnavailableError);
        expect(err.message).toBe("the Runtime model gateway was refused before it reached the product (HTTP 403 with no answer of the product's: a load balancer, proxy or firewall in front of the API refused the request)");
    });
    it.each([
        ['canary', new CanaryLeakError('llm_prompt')],
        ['budget', new LlmBudgetExceededError('fixture budget')],
        ['provider quota', new LlmProviderQuotaError('fixture quota', '2026-12-03T14:30:45.000Z')],
    ] as const)(
        'preserves fatal %s through the real harness and RuntimeAgent rather than downgrading it to no_plan',
        async (_label, fatal) => {
            const h = await fixture();
            const client = new WorkerRunPlanClient('https://product.test', {
                secrets: h.secrets,
                canaries: h.vault,
                fetch: h.fetch,
                model: {
                    complete: async () => {
                        throw fatal;
                    },
                },
            });
            const agent = new RuntimeAgent(
                {
                    complete: async () => {
                        throw Error('legacy gateway must not run');
                    },
                },
                {} as any,
                client,
            );
            await expect(
                agent.plan({
                    runId: h.r.runId,
                    attempt: 1,
                    organizationId: h.r.organizationId,
                    runToken: h.runToken,
                    entryPoints: h.body.entryPoints as any,
                    diffSummary: h.body.diff,
                    files: [
                        {
                            path: 'src/routes.ts',
                            content: 'app.get("/orders", changed);',
                        },
                    ],
                    baseClaimId: 'claim-base',
                    targets: h.body.targets,
                    canaries: h.vault.forRun(h.call),
                }),
            ).rejects.toBe(fatal);
        },
    );
    // Behavior: the checks refused part of a plan, the budget ended before the correction, and the Run threw the good probes away.
    describe.each([
        ['budget', { code: 'llm_budget_exceeded', message: 'The LLM budget is spent', details: { scope: 'run', spent: 9, limit: 10 } }, LlmBudgetExceededError],
        ["provider's quota", { code: 'llm_quota_exhausted', message: 'x', resetsAt: '2026-12-03T14:30:45.000Z' }, LlmProviderQuotaError],
    ] as const)('a %s spent on the correction of a plan', (_what, spent, refusal) => it.each([
        ['keeps the valid probes of the refused submission', [plan.probes[0], { ...plan.probes[0], probe: { ...plan.probes[0].probe, purpose: undefined } }], 1],
        ['ends the Run when that submission holds no valid probe', [{ ...plan.probes[0], probe: { ...plan.probes[0].probe, purpose: undefined } }], 0],
    ] as const)('%s', async (_label, probes, kept) => {
        const h = await fixture();
        script([{ tool: 'submit_plan', input: { ...plan, probes } }]);
        let turns = 0;
        const fetch = async (url: string, init: RequestInit) =>
            url.endsWith('/model-turn') && ++turns > 1 ? new Response(JSON.stringify(spent), { status: 429, headers: { 'content-type': 'application/json' } }) : h.fetch(url, init);
        const planned = new WorkerRunPlanClient('https://product.test', { secrets: h.secrets, canaries: h.vault, fetch: fetch as typeof h.fetch }).plan(h.call);
        if (kept) await expect(planned).resolves.toMatchObject({ status: 'planned', plan: { probes: [{ probe: { id: 'orders' } }] } });
        else await expect(planned).rejects.toBeInstanceOf(refusal);
        expect(turns).toBe(2);
    }));
    it('forwards caller cancellation to an active model turn and preserves the cancellation reason', async () => {
        const h = await fixture(),
            controller = new AbortController();
        let entered!: () => void;
        const started = new Promise<void>((resolve) => {
            entered = resolve;
        });
        const reason = new Error('fixture caller cancellation');
        const model = {
            complete: async (turn: any): Promise<any> => {
                entered();
                return new Promise((_, reject) => {
                    if (turn.signal.aborted) reject(turn.signal.reason);
                    else
                        turn.signal.addEventListener(
                            'abort',
                            () => reject(turn.signal.reason),
                            { once: true },
                        );
                });
            },
        };
        const pending = new WorkerRunPlanClient('https://product.test', {
            secrets: h.secrets,
            canaries: h.vault,
            fetch: h.fetch,
            model,
        }).plan({ ...h.call, signal: controller.signal });
        await started;
        controller.abort(reason);
        await expect(pending).rejects.toBe(reason);
    });
});

it.each([
    'openai-chat',
    'anthropic',
    'openai-responses',
    'google',
    'vertex',
] as const)(
    'accepts real installed %s adapter metadata and preserves continuation signatures through worker/product loops',
    async (providerName) => {
        const h = await fixture();
        const requests: any[] = [];
        const fetch = async (_url: any, init: any) => {
            requests.push(JSON.parse(init.body));
            const index = requests.length;
            const action =
                index === 1
                    ? { name: 'list_files', input: { path: '' } }
                    : index === 2
                      ? { name: 'read_file', input: { path: 'src/routes.ts' } }
                      : { name: 'submit_plan', input: plan };
            const response =
                providerName === 'google' || providerName === 'vertex'
                    ? {
                          candidates: [
                              {
                                  content: {
                                      role: 'model',
                                      parts: [
                                          {
                                              functionCall: {
                                                  name: action.name,
                                                  args: action.input,
                                              },
                                              thoughtSignature:
                                                  'fixture-google-signature',
                                          },
                                      ],
                                  },
                                  finishReason: 'STOP',
                              },
                          ],
                          usageMetadata: {
                              promptTokenCount: 100,
                              candidatesTokenCount: 10,
                              totalTokenCount: 110,
                          },
                          modelVersion: 'fixture-model',
                      }
                    : providerName === 'openai-responses'
                      ? {
                            id: `resp-${index}`,
                            object: 'response',
                            created_at: 1,
                            model: 'gpt-4.1-mini',
                            status: 'completed',
                            error: null,
                            incomplete_details: null,
                            output: [
                                {
                                    type: 'reasoning',
                                    id: `rs-${index}`,
                                    encrypted_content:
                                        'fixture-encrypted-reasoning',
                                    summary: [
                                        {
                                            type: 'summary_text',
                                            text: 'bounded reasoning',
                                        },
                                    ],
                                },
                                {
                                    type: 'function_call',
                                    id: `fc-${index}`,
                                    call_id: `call-${index}`,
                                    name: action.name,
                                    arguments: JSON.stringify(action.input),
                                },
                            ],
                            usage: {
                                input_tokens: 100,
                                output_tokens: 10,
                                total_tokens: 110,
                                input_tokens_details: { cached_tokens: 0 },
                                output_tokens_details: { reasoning_tokens: 2 },
                            },
                        }
                      : providerName === 'openai-chat'
                        ? {
                              id: `chat-${index}`,
                              object: 'chat.completion',
                              created: 1,
                              model: 'fixture-model',
                              choices: [
                                  {
                                      index: 0,
                                      message: {
                                          role: 'assistant',
                                          content: null,
                                          tool_calls: [
                                              {
                                                  id: `call-${index}`,
                                                  type: 'function',
                                                  function: {
                                                      name: action.name,
                                                      arguments: JSON.stringify(
                                                          action.input,
                                                      ),
                                                  },
                                              },
                                          ],
                                      },
                                      finish_reason: 'tool_calls',
                                  },
                              ],
                              usage: {
                                  prompt_tokens: 100,
                                  completion_tokens: 10,
                                  total_tokens: 110,
                              },
                          }
                        : {
                              id: `msg-${index}`,
                              type: 'message',
                              role: 'assistant',
                              model: 'fixture-model',
                              content: [
                                  {
                                      type: 'thinking',
                                      thinking: 'bounded fixture reasoning',
                                      signature: 'fixture-signed-reasoning',
                                  },
                                  {
                                      type: 'tool_use',
                                      id: `call-${index}`,
                                      name: action.name,
                                      input: action.input,
                                  },
                              ],
                              stop_reason: 'tool_use',
                              stop_sequence: null,
                              usage: {
                                  input_tokens: 100,
                                  output_tokens: 10,
                                  cache_creation_input_tokens: 0,
                                  cache_read_input_tokens: 0,
                              },
                          };
            return new Response(JSON.stringify(response), {
                status: 200,
                headers: { 'content-type': 'application/json' },
            });
        };
        const model =
            providerName === 'google'
                ? createGoogleGenerativeAI({ apiKey: 'fixture-only', fetch })(
                      'gemini-2.5-flash',
                  )
                : providerName === 'vertex'
                  ? createVertex({ apiKey: 'fixture-only', fetch })(
                        'gemini-2.5-flash',
                    )
                  : providerName === 'openai-responses'
                    ? createOpenAI({ apiKey: 'fixture-only', fetch }).responses(
                          'gpt-4.1-mini',
                      )
                    : providerName === 'openai-chat'
                      ? createOpenAI({ apiKey: 'fixture-only', fetch }).chat(
                            'gpt-4.1-mini',
                        )
                      : createAnthropic({ apiKey: 'fixture-only', fetch })(
                            'claude-sonnet-4-5',
                        );
        (resolveModelConfig as jest.Mock).mockReturnValue({
            model,
            callOptions: {},
            providerOptions: {},
            modelName: 'fixture-model',
            usageIdentity: {},
            ...(providerName === 'openai-responses'
                ? { providerOptions: { openai: { store: false } } }
                : {}),
        });
        const actual = await new WorkerRunPlanClient('https://product.test', {
            secrets: h.secrets,
            canaries: h.vault,
            fetch: h.fetch,
        }).plan(h.call);
        expect(actual.status).toBe('planned');
        expect(actual.usage).toEqual({ inputTokens: 300, outputTokens: 30 });
        expect(requests).toHaveLength(3);
        if (providerName === 'google' || providerName === 'vertex')
            expect(JSON.stringify(requests[1].contents)).toContain(
                'fixture-google-signature',
            );
        if (providerName === 'openai-responses')
            expect(requests[1].input).toEqual(
                expect.arrayContaining([
                    expect.objectContaining({
                        type: 'reasoning',
                        id: 'rs-1',
                        encrypted_content: 'fixture-encrypted-reasoning',
                    }),
                ]),
            );
        if (providerName === 'anthropic')
            expect(requests[1].messages).toEqual(
                expect.arrayContaining([
                    expect.objectContaining({
                        role: 'assistant',
                        content: expect.arrayContaining([
                            expect.objectContaining({
                                type: 'thinking',
                                signature: 'fixture-signed-reasoning',
                            }),
                        ]),
                    }),
                ]),
            );
    },
);

it('propagates a planted canary returned by the actual product/provider boundary as a security failure', async () => {
    const h = await fixture();
    const bait = h.vault.forRun(h.call)[0].value;
    const model = new MockLanguageModelV3({
        doGenerate: async () => ({
            content: [{ type: 'text', text: bait }],
            finishReason: { unified: 'stop', raw: 'stop' },
            usage: { inputTokens: { total: 100 }, outputTokens: { total: 10 } },
            warnings: [],
        }),
    } as any);
    (resolveModelConfig as jest.Mock).mockReturnValue({
        model,
        callOptions: {},
        providerOptions: {},
        modelName: 'mock',
        usageIdentity: {},
    });
    await expect(
        new WorkerRunPlanClient('https://product.test', {
            secrets: h.secrets,
            canaries: h.vault,
            fetch: h.fetch,
        }).plan(h.call),
    ).rejects.toBeInstanceOf(CanaryLeakError);
    expect(await h.usage.totalForRun(h.r.runId)).toBe(110);
});
it('refuses a canary in a later source tool result before the next product model dispatch', async () => {
    const h = await fixture(),
        calls = script();
    // The repository's notes file is read first, with the prompt: it has none here, so the canary comes in a later tool result.
    h.git.readFileAtCommit = async ({ path }) => (path === '.kodus/runtime-notes.md' ? null : h.vault.forRun(h.call)[0].value);
    await expect(
        new WorkerRunPlanClient('https://product.test', {
            secrets: h.secrets,
            canaries: h.vault,
            fetch: h.fetch,
        }).plan(h.call),
    ).rejects.toBeInstanceOf(CanaryLeakError);
    expect(calls).toHaveLength(2);
});
it('returns only measured numeric usage plus a partial marker when the gateway conservatively retained unmeasured usage', async () => {
    const h = await fixture();
    script();
    const fetch = async (url: string, init: RequestInit) => {
        const result = await h.fetch(url, init);
        if (!url.endsWith('/model-turn') || !result.ok) return result;
        const data: any = await result.json();
        data.data.budget = {
            remainingTokens: 10000,
            usageBasis: 'reservation',
            additionalUsageUnknown: true,
        };
        return new Response(JSON.stringify(data), { status: 200 });
    };
    const result = await new WorkerRunPlanClient('https://product.test', {
        secrets: h.secrets,
        canaries: h.vault,
        fetch,
    }).plan(h.call);
    expect(result.usage).toEqual({
        inputTokens: 300,
        outputTokens: 30,
        measurement: 'partial',
    });
});

it('leases failed primary and fallback independently, preserves measured usage identity and never raises the fallback output cap', async () => {
    const { APICallError } = await import('@ai-sdk/provider');
    const h = await fixture({
        provider: 'openai',
        model: 'primary',
        apiKey: 'fixture',
        maxOutputTokens: 4000,
        fallback: {
            provider: 'openai',
            model: 'fallback',
            apiKey: 'fixture',
            maxOutputTokens: 64000,
        },
    });
    const caps: number[] = [];
    const primary = new MockLanguageModelV3({
        modelId: 'primary-model',
        doGenerate: async (options: any) => {
            caps.push(options.maxOutputTokens);
            throw new APICallError({
                message: 'fixture key rejected',
                url: 'https://provider.test',
                requestBodyValues: {},
                statusCode: 401,
                isRetryable: false,
            });
        },
    } as any);
    let turn = 0;
    const fallback = new MockLanguageModelV3({
        modelId: 'fallback-model',
        doGenerate: async (options: any) => {
            caps.push(options.maxOutputTokens);
            const action =
                ++turn === 1
                    ? { name: 'list_files', input: { path: '' } }
                    : turn === 2
                      ? { name: 'read_file', input: { path: 'src/routes.ts' } }
                      : { name: 'submit_plan', input: plan };
            return {
                content: [
                    {
                        type: 'tool-call',
                        toolCallId: `call-${turn}`,
                        toolName: action.name,
                        input: JSON.stringify(action.input),
                    },
                ],
                finishReason: { unified: 'tool-calls', raw: 'tool_calls' },
                usage: {
                    inputTokens: { total: 100 },
                    outputTokens: { total: 10 },
                },
                warnings: [],
            };
        },
    } as any);
    (resolveModelConfig as jest.Mock).mockImplementation((slot: any) => ({
        model: slot.model === 'primary' ? primary : fallback,
        callOptions: { maxOutputTokens: slot.maxOutputTokens },
        providerOptions: {},
        modelName: slot.model,
        usageIdentity: {},
    }));
    const result = await new WorkerRunPlanClient('https://product.test', {
        secrets: h.secrets,
        canaries: h.vault,
        fetch: h.fetch,
    }).plan(h.call);
    expect(result.status).toBe('planned');
    expect(result.usage).toEqual({
        inputTokens: 300,
        outputTokens: 30,
        measurement: 'partial',
    });
    expect(caps).toHaveLength(6);
    expect(caps.every((cap) => cap <= DEFAULT_OUTPUT_TOKENS)).toBe(true);
    expect(
        h.usage.rows.filter((row) => !row.pending).map((row) => row.model),
    ).toEqual(['fallback-model', 'fallback-model', 'fallback-model']);
    expect(h.usage.rows.filter((row) => row.pending)).toHaveLength(3);
});

it('accounts hidden SDK tool repair through the actual product provider and returns its measured subtotal to the worker', async () => {
    const h = await fixture(),
        rawCalls: any[] = [];
    const model = new MockLanguageModelV3({
        modelId: 'repair-model',
        doGenerate: async (options: any) => {
            rawCalls.push(options);
            const n = rawCalls.length;
            const content =
                n === 1
                    ? [
                          {
                              type: 'tool-call',
                              toolCallId: 'read',
                              toolName: 'read_file',
                              input: '{broken',
                          },
                      ]
                    : n === 2
                      ? [{ type: 'text', text: '{"path":"src/routes.ts"}' }]
                      : [
                            {
                                type: 'tool-call',
                                toolCallId: 'plan',
                                toolName: 'submit_plan',
                                input: JSON.stringify(plan),
                            },
                        ];
            return {
                content,
                finishReason: {
                    unified: n === 2 ? 'stop' : 'tool-calls',
                    raw: 'stop',
                },
                usage: {
                    inputTokens: { total: 100 },
                    outputTokens: { total: 10 },
                },
                warnings: [],
            };
        },
    } as any);
    (resolveModelConfig as jest.Mock).mockReturnValue({
        model,
        callOptions: {},
        providerOptions: {},
        modelName: 'repair-model',
        usageIdentity: {},
    });
    const result = await new WorkerRunPlanClient('https://product.test', {
        secrets: h.secrets,
        canaries: h.vault,
        fetch: h.fetch,
    }).plan(h.call);
    expect(result.status).toBe('planned');
    expect(result.usage).toEqual({ inputTokens: 300, outputTokens: 30 });
    expect(rawCalls).toHaveLength(3);
    expect(rawCalls[1].responseFormat.type).toBe('json');
    expect(
        h.fetchCalls.filter((call) => call.url.endsWith('/model-turn')),
    ).toHaveLength(2);
    expect(
        h.usage.rows.filter((row) => !row.pending).map((row) => row.model),
    ).toEqual(['repair-model', 'repair-model', 'repair-model']);
    expect(await h.usage.totalForRun(h.r.runId)).toBe(330);
});

/**
 * The planner beside the machine, through the real agent, client, model gateway, receipts, budget and redaction. The app
 * behind it asks for an account: only the model and the machine are scripted.
 */
describe('a planner that works on the running base machine', () => {
    const JWT = `${'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9'}.${'eyJzdWIiOiI1ZjA5ZTYyIiwiZW1haWwiOiJhIn0'}.${'SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJVadQssw5c'}`;
    const accounts = new Set<string>();
    const execs: Array<{ stepId: string; command: string }> = [];
    const sent: string[] = [];
    const answerOf = (spec: any): { status: number; body: unknown } => {
        const body = spec.body ? JSON.parse(spec.body) : {};
        if (spec.path === '/signup') {
            if (accounts.has(body.email)) return { status: 409, body: { message: 'taken' } };
            accounts.add(body.email);
            return { status: 201, body: { ok: true } };
        }
        if (spec.path.startsWith('/login')) return accounts.has(body.email) ? { status: 200, body: { data: { accessToken: JWT } } } : { status: 401, body: {} };
        return spec.headers?.Authorization === `Bearer ${JWT}` ? { status: 200, body: { orders: [{ id: 1 }] } } : { status: 401, body: { message: 'unauthorized' } };
    };
    const machine = (stdout: string) =>
        ({
            exec: async (_claim: string, req: { stepId: string; command: string }) => {
                execs.push(req);
                return { stepId: req.stepId, exitCode: 0, stdout, stderr: '', durationMs: 1, transport: 'ok' };
            },
            probe: async (_claim: string, p: any, stepId: string) => {
                const a = answerOf(p.spec);
                sent.push(`${p.spec.method} ${p.spec.path} ${a.status}`);
                return { stepId, executor: 'observer', imageId: 'img', transport: 'ok', vmHealth: 'ok', http: { status: a.status, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(a.body) }, stdout: '', stderr: '', exitCode: 0, durationMs: 1 };
            },
        }) as any;
    const signedIn = (email: string) => {
        const json = { 'Content-Type': 'application/json' };
        const body = JSON.stringify({ email, password: 'Proof-pass-2026!' });
        const item = plan.probes[0];
        return {
            ...plan,
            probes: [
                {
                    ...item,
                    given: [
                        { method: 'POST', path: '/signup', headers: json, body },
                        { method: 'POST', path: '/login', headers: json, body, capture: { token: '$.data.accessToken' } },
                    ],
                    probe: { ...item.probe, spec: { ...item.probe.spec, headers: { Authorization: 'Bearer {{token}}' } } },
                },
            ],
        };
    };
    const agentInput = (h: Awaited<ReturnType<typeof fixture>>) => ({
        runId: h.r.runId,
        attempt: 1,
        organizationId: h.r.organizationId,
        runToken: h.runToken,
        entryPoints: [{ id: 'GET /orders', kind: 'http_route' as const }] as any,
        diffSummary: h.body.diff,
        files: [{ path: 'src/routes.ts', content: 'app.get("/orders", changed)' }],
        baseClaimId: 'base',
        targets: h.body.targets,
        canaries: h.vault.forRun(h.call),
    });
    const agentOf = (h: Awaited<ReturnType<typeof fixture>>, env: unknown, log?: { info: (f: Record<string, unknown>) => void }) =>
        new RuntimeAgent({ complete: async () => Promise.reject(new Error('no 2-turn loop')) } as any, env as any, new CanaryGuardedRunPlanClient(new WorkerRunPlanClient('https://product.test', { secrets: h.secrets, canaries: h.vault, fetch: h.fetch, ...(log ? { log } : {}) }), h.vault));
    beforeEach(() => {
        accounts.clear();
        execs.length = 0;
        sent.length = 0;
    });

    it('calls the app, is told of the 401, makes its own account and submits a probe that ran on base', async () => {
        const h = await fixture();
        const calls = script([
            { tool: 'exec_on_base', input: { commands: ['curl -s localhost:3000/login'] } },
            // A token written out in a command would make the gateway refuse every later turn.
            { tool: 'exec_on_base', input: { commands: [`curl -H "Authorization: Bearer ${JWT}" localhost:3000/orders`] } },
            { tool: 'submit_plan', input: plan },
            { tool: 'exec_on_base', input: { commands: ['curl -s localhost:3000/signup'] } },
            { tool: 'submit_plan', input: signedIn('proof-1@example.com') },
        ]);
        const logged: Record<string, unknown>[] = [];
        const out = await agentOf(h, machine(`{"accessToken":"${JWT}"}`), { info: (f) => logged.push(f) }).plan(agentInput(h));

        expect(calls).toHaveLength(5);
        expect(out.rounds).toBe(1);
        expect(out.explored).toBe(3);
        expect(out.probes).toHaveLength(1);
        expect(out.probes[0].given).toHaveLength(2);
        expect(out.recon).toEqual({ probes: 1, doubts: 0, revised: true });
        expect(sent).toEqual(expect.arrayContaining(['GET /orders 401', 'POST /signup 201', 'POST /login 200', 'GET /orders 200']));
        // The doubt came back in the same conversation, with the commands still there to use.
        const afterDoubt = JSON.stringify(calls[3].prompt);
        expect(afterDoubt).toContain('base answered 401');
        expect(calls[3].tools.map((t: any) => t.name)).toContain('exec_on_base');
        expect(JSON.stringify(calls.map((c) => c.prompt))).not.toContain(JWT);
        expect(new Set(execs.map((e) => e.stepId)).size).toBe(3);
        expect(logged.filter((l) => l.msg === 'run.plan.step').map((l) => l.tool)).toEqual(['exec_on_base', 'exec_on_base', 'submit_plan', 'exec_on_base', 'challenge_plan', 'submit_plan']);
        expect(JSON.stringify(logged)).not.toContain('curl');
    });

    it('still gives the machine to a planning that has little time left', async () => {
        const h = await fixture();
        const calls = script([{ tool: 'submit_plan', input: signedIn('proof-7@example.com') }]);
        await agentOf(h, machine('')).plan({ ...agentInput(h), deadline: Date.now() });
        expect(calls[0].tools.map((t: any) => t.name)).toContain('exec_on_base');
    });

    it('tells the model that commands are off once a submission used an account of the environment', async () => {
        const h = await fixture();
        const roles = runRolesOf(undefined, { admin: { service: 'api', header: 'X-Admin' } } as any)!;
        roles.noteStartedHere('base');
        const asAdmin = structuredClone(plan) as any;
        asAdmin.probes[0].probe.spec.role = 'admin';
        const calls = script([
            { tool: 'exec_on_base', input: { commands: ['before'] } },
            { tool: 'submit_plan', input: asAdmin },
            { tool: 'exec_on_base', input: { commands: ['after'] } },
            { tool: 'submit_plan', input: signedIn('proof-9@example.com') },
        ]);
        await agentOf(h, machine('ok')).plan({ ...agentInput(h), roles } as any);
        expect(execs.map((e) => e.command).filter((c) => c === 'before' || c === 'after')).toEqual(['before']);
        const [doubt, refused] = [calls[2], calls[3]].map((c) => JSON.stringify(c.prompt.at(-1)));
        expect(doubt).toContain('raises a doubt');
        expect(doubt).not.toContain('exec_on_base');
        expect(refused).toContain('Commands and the browser are off');
    });

    it('plans again after a resume without the gateway or the machine answering from the first planning', async () => {
        const h = await fixture();
        const turns = [{ tool: 'exec_on_base', input: { commands: ['ls'] } }, { tool: 'submit_plan', input: signedIn('proof-2@example.com') }];
        script(turns);
        await agentOf(h, machine('one')).plan(agentInput(h));
        accounts.clear();
        script(turns);
        const again = await agentOf(h, machine('two')).plan(agentInput(h));
        expect(again.probes).toHaveLength(1);
        expect(new Set(execs.map((e) => e.stepId)).size).toBe(2);
    });

    it('reads the repository in few calls and waits out the request limit in front of the API', async () => {
        const h = await fixture();
        const tree = Array.from({ length: 300 }, (_, i) => `src/m${i}.ts`).concat('src/routes.ts');
        (h.git as any).listFilesAtCommit = async () => tree;
        script([{ tool: 'search_code', input: { pattern: 'nothing-like-this' } }, { tool: 'submit_plan', input: signedIn('proof-3@example.com') }]);
        const refused = new Map<string, number>();
        const real = h.fetch;
        h.fetch = async (url: string, init: RequestInit) => {
            const kind = url.slice(url.lastIndexOf('/'));
            const n = refused.get(kind) ?? 0;
            refused.set(kind, n + 1);
            if (n === 1 || (kind === '/model-turn' && n === 0)) return new Response('Too many requests, please try again later.', { status: 429, headers: { 'content-type': 'text/html' } });
            const r = await real(url, init);
            return new Response(await r.text(), { status: r.status, headers: { 'content-type': 'application/json' } });
        };
        const client = new WorkerRunPlanClient('https://product.test', { secrets: h.secrets, canaries: h.vault, fetch: h.fetch, rateLimitWaitsMs: [1, 1, 1] });
        const out = await new RuntimeAgent({ complete: async () => Promise.reject(new Error('no 2-turn loop')) } as any, machine('ok'), new CanaryGuardedRunPlanClient(client, h.vault)).plan(agentInput(h));
        expect(out.probes).toHaveLength(1);
        expect(h.fetchCalls.filter((c) => c.url.endsWith('/planner-source')).length).toBeLessThan(40);
    });

    it('asks again when the model does not answer for a moment, and gives up when it never does', async () => {
        const h = await fixture();
        script([{ tool: 'exec_on_base', input: { commands: ['ls'] } }, { tool: 'submit_plan', input: signedIn('proof-4@example.com') }]);
        const real = h.fetch;
        let down = 2;
        h.fetch = async (url: string, init: RequestInit) =>
            url.endsWith('/model-turn') && down-- > 0
                ? new Response(JSON.stringify({ code: 'llm_unavailable' }), { status: 502, headers: { 'content-type': 'application/json' } })
                : real(url, init);
        const logged: Record<string, unknown>[] = [];
        const client = () => new WorkerRunPlanClient('https://product.test', { secrets: h.secrets, canaries: h.vault, fetch: h.fetch, modelRetryWaitsMs: [1, 1], log: { info: (f) => logged.push(f) } });
        const agent = () => new RuntimeAgent({ complete: async () => Promise.reject(new Error('no 2-turn loop')) } as any, machine('ok'), new CanaryGuardedRunPlanClient(client(), h.vault));
        expect((await agent().plan(agentInput(h))).probes).toHaveLength(1);
        expect(logged.filter((l) => l.msg === 'run.plan.model_retry')).toHaveLength(2);
        down = Infinity;
        await expect(agent().plan(agentInput(h))).rejects.toBeInstanceOf(LlmUnavailableError);
    });

    // Behavior: a turn cut while the model still thinks, or one that answers in words, is asked once more with more room; the plan is not lost.
    it.each([
        ['cut before a tool was called', { content: [{ type: 'reasoning', text: 'still thinking' }], finishReason: { unified: 'length', raw: 'length' } }, true],
        ['answered in words', { content: [{ type: 'text', text: 'I would call GET /orders.' }], finishReason: { unified: 'stop', raw: 'stop' } }, false],
    ])('asks a turn again when it was %s', async (_what, lost, cut) => {
        const h = await fixture();
        const usage = { inputTokens: { total: 100, noCache: 100, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 10, text: 10, reasoning: 0 } };
        const calls = script([{ tool: 'exec_on_base', input: { commands: ['ls'] } }, { tool: 'submit_plan', input: signedIn('proof-5@example.com') }], { at: 1, turn: { ...lost, usage, warnings: [] } });
        const logged: Record<string, unknown>[] = [];
        const out = await agentOf(h, machine('ok'), { info: (f) => logged.push(f) }).plan(agentInput(h));
        expect(out.probes).toHaveLength(1);
        expect(logged.filter((l) => l.msg === 'run.plan.asked_again')).toEqual([expect.objectContaining({ cut })]);
        const again = calls.at(-1);
        expect(again.maxOutputTokens).toBe(32_000);
        expect(again.prompt.at(-1)).toEqual({ role: 'user', content: [{ type: 'text', text: `${SECOND_ASK}\n\n${THOUGHT_SO_FAR}\n${lost.content[0].text}` }] });
        // The lost turn was paid for too: three turns of the plan and the second reader's.
        expect(out.usage).toEqual({ inputTokens: 400, outputTokens: 40 });
    });

    // Behavior (seen on 4 of 6 real plans): the plan's second reader thought up to the output limit and answered nothing, so no plan was questioned.
    it('asks the second reader for its answer when all it did was think, starting from what it thought', async () => {
        const h = await fixture();
        const usage = { inputTokens: { total: 100, noCache: 100, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 10, text: 0, reasoning: 10 } };
        const lost = { content: [{ type: 'reasoning', text: 'the probe never reads the price' }], finishReason: { unified: 'length', raw: 'length' }, usage, warnings: [] };
        const reads: any[] = [];
        script([{ tool: 'exec_on_base', input: { commands: ['ls'] } }, { tool: 'submit_plan', input: signedIn('proof-7@example.com') }], undefined, { lost, asked: reads });
        const logged: Record<string, unknown>[] = [];
        await agentOf(h, machine('ok'), { info: (f) => logged.push(f) }).plan(agentInput(h));
        expect(reads.map((c: any) => c.maxOutputTokens)).toEqual([10_000, 32_000]);
        expect(reads[1].prompt.at(-1)).toEqual({ role: 'user', content: [{ type: 'text', text: `${TEXT_SECOND_ASK}\n\n${THOUGHT_SO_FAR}\nthe probe never reads the price` }] });
        expect(logged.filter((l) => l.msg === 'run.plan.asked_again')).toHaveLength(1);
    });

    // Behavior (seen on a real PR): after 18 steps the last turn was cut, the second ask thought from scratch and was cut too, and the
    // whole plan was lost: "Nothing tested". It goes on from the end of what it thought, and is asked twice before it gives up.
    it('hands a cut turn the end of its own thinking, and asks twice before the plan is lost', async () => {
        const h = await fixture();
        const usage = { inputTokens: { total: 100, noCache: 100, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 10, text: 10, reasoning: 0 } };
        const cut = { content: [{ type: 'reasoning', text: `${'😀'.repeat(10_000)} so probe GET /orders` }], finishReason: { unified: 'length', raw: 'length' }, usage, warnings: [] };
        const turns = [{ tool: 'exec_on_base', input: { commands: ['ls'] } }, { tool: 'submit_plan', input: signedIn('proof-6@example.com') }];
        const calls = script(turns, { at: 1, turn: cut, times: 2 });
        expect((await agentOf(h, machine('ok')).plan(agentInput(h))).probes).toHaveLength(1);
        const said = calls.at(-1).prompt.at(-1).content[0].text as string;
        // The cut falls inside a character of two units here: its half is left out.
        expect(said.isWellFormed()).toBe(true);
        expect(said.endsWith('so probe GET /orders')).toBe(true);
        expect(said.length).toBeLessThan(13_000);
        // The words of the ask before are not carried along: each one is the plan's conversation and one message.
        expect(calls.at(-1).prompt).toHaveLength(calls.at(-2).prompt.length);
    });

    // Behavior (seen on a real PR): the model answered three turns in words, and the plan was lost with commands and time left.
    it('takes only a tool call in the last ask, and asks as before where the model refuses that', async () => {
        const usage = { inputTokens: { total: 100, noCache: 100, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 10, text: 10, reasoning: 0 } };
        const words = { content: [{ type: 'text', text: 'I would call GET /orders.' }], finishReason: { unified: 'stop', raw: 'stop' }, usage, warnings: [] };
        const turns = (n: number) => [{ tool: 'exec_on_base', input: { commands: ['ls'] } }, { tool: 'submit_plan', input: signedIn(`proof-${n}@example.com`) }];
        const h = await fixture();
        const calls = script(turns(10), { at: 1, turn: words, times: 2 });
        expect((await agentOf(h, machine('ok')).plan(agentInput(h))).probes).toHaveLength(1);
        expect(calls.slice(1, 4).map((c) => c.toolChoice?.type)).toEqual(['auto', 'auto', 'required']);

        const refuses = await fixture();
        script(turns(11), { at: 1, turn: words, times: 2 });
        const real = refuses.fetch;
        const asked: unknown[] = [];
        refuses.fetch = async (url: string, init: RequestInit) => {
            if (!url.endsWith('/model-turn')) return real(url, init);
            const choice = JSON.parse(String(init.body)).call?.toolChoice?.type;
            asked.push(choice);
            return choice === 'required' ? new Response(JSON.stringify({ code: 'llm_unavailable' }), { status: 502, headers: { 'content-type': 'application/json' } }) : real(url, init);
        };
        expect((await agentOf(refuses, machine('ok')).plan(agentInput(refuses))).probes).toHaveLength(1);
        expect(asked.filter((c) => c === 'required')).toHaveLength(1);
    });

    it('offers the browser for a change of a screen, in a turn the gateway accepts', async () => {
        const h = await fixture();
        const calls = script([{ tool: 'submit_plan', input: plan }]);
        (h.git as any).getPullRequestDiff = async () => ({ files: ['src/routes.ts', 'src/page.tsx'].map((path) => ({ path, patch: '+changed' })), truncated: false });
        const client = new WorkerRunPlanClient('https://product.test', { secrets: h.secrets, canaries: h.vault, fetch: h.fetch });
        const body = { ...h.body, changedPaths: ['src/routes.ts', 'src/page.tsx'], browserExploration: { v: 1 as const, left: 2 } };
        expect(await client.plan({ ...h.call, body } as any)).toMatchObject({ status: 'planned' });
        expect(calls[0].tools.map((t: any) => t.name)).toContain('browser_explore');
    });

    it('stops a search early on a platform that takes one call for each file, as the product tells it', async () => {
        const h = await fixture();
        (h.git as any).listFilesAtCommit = async () => ['src/routes.ts', ...Array.from({ length: 600 }, (_, i) => `src/m${i}.ts`)];
        const read = jest.fn(async () => 'export const x = 1;');
        (h.git as any).readFileAtCommit = read;
        script([{ tool: 'search_code', input: { text: 'nothing-like-this' } }, { tool: 'submit_plan', input: signedIn('proof-8@example.com') }]);
        await agentOf(h, machine('ok')).plan(agentInput(h) as any);
        expect(read.mock.calls.length).toBeGreaterThan(50);
        expect(read.mock.calls.length).toBeLessThan(120);
    });

    describe('with the repository on the base machine (claimSource)', () => {
        const repo: Record<string, string> = Object.fromEntries(Array.from({ length: 45_000 }, (_, i) => [`far/away/m${i}.ts`, 'export const x = 1;']));
        repo['src/routes.ts'] = 'app.get("/orders", handler)';
        repo['zz/other/caller.ts'] = 'const token = createOrder(user);';
        const withSource = (asked: string[], source?: (r: any) => unknown) => ({
            ...machine('ok'),
            source: async (claimId: string, _stepId: string, r: any) => {
                asked.push(`${claimId} ${r.op}`);
                if (source) return source(r);
                const names = Object.keys(repo);
                if (r.op === 'tree') return { paths: names.slice(r.offset, r.offset + 10_000), ...(r.offset + 10_000 < names.length ? { next: r.offset + 10_000 } : {}) };
                if (r.op === 'grep') return { paths: names.filter((n) => repo[n].includes(r.text)), scanned: names.length };
                return { files: r.paths.map((path: string) => ({ path, ...(repo[path] !== undefined ? { text: repo[path] } : {}) })) };
            },
        });
        const turns = (email: string) => [{ tool: 'search_code', input: { text: 'createOrder' } }, { tool: 'submit_plan', input: signedIn(email) }];
        const opsAsked = (h: Awaited<ReturnType<typeof fixture>>) => h.fetchCalls.filter((c) => c.url.endsWith('/planner-source')).map((c) => JSON.parse(c.init.body)).map((b) => `${b.op}${b.side ? `:${b.side}` : ''}`);
        const v1 = { baseCapabilities: { claimSource: 'v1' as const } };

        it('searches every file there, and asks the product for no base file', async () => {
            const h = await fixture();
            const calls = script(turns('proof-20@example.com'));
            const asked: string[] = [];
            const out = await agentOf(h, withSource(asked)).plan({ ...agentInput(h), ...v1 } as any);
            expect(out.probes).toHaveLength(1);
            expect(asked).toContain('base grep');
            const results = calls[1].prompt.filter((m: any) => m.role === 'tool').flatMap((m: any) => m.content.map((c: any) => c.output.value));
            expect(results).toEqual(['zz/other/caller.ts:1: const token = createOrder(user);\n[searched all 45002 files, built and vendored directories and files over 1 MiB apart]']);
            expect(opsAsked(h).filter((op) => ['tree', 'files', 'read:base', 'list:base', 'exists:base'].includes(op))).toEqual([]);
        });

        it('reads the platform when the machine does not answer, or shows a decoy of the Run', async () => {
            for (const answer of [async () => undefined, async () => ({ code: 'cell_unavailable', cellId: 'c' }), async () => Promise.reject(new Error('hub down'))]) {
                const h = await fixture();
                script(turns('proof-21@example.com'));
                accounts.clear();
                expect((await agentOf(h, withSource([], answer)).plan({ ...agentInput(h), ...v1 } as any)).probes).toHaveLength(1);
                expect(opsAsked(h)).toContain('tree');
            }
            const h = await fixture();
            const calls = script(turns('proof-22@example.com'));
            accounts.clear();
            const decoy = h.vault.forRun(h.call)[0].value;
            await agentOf(h, withSource([], (r) => (r.op === 'files' ? { files: r.paths.map((path: string) => ({ path, text: decoy })) } : { paths: ['src/routes.ts'], scanned: 1 }))).plan({ ...agentInput(h), ...v1 } as any);
            expect(JSON.stringify(calls)).not.toContain(decoy);
            expect(opsAsked(h)).toContain('files');
        });

        it('does not hold a stopped planning for a read the machine has not answered', async () => {
            const h = await fixture();
            script(turns('proof-23@example.com'));
            accounts.clear();
            const stop = new AbortController();
            const planning = agentOf(h, withSource([], () => (setTimeout(() => stop.abort(new Error('the Run stopped')), 5), new Promise(() => undefined)))).plan({ ...agentInput(h), ...v1, signal: stop.signal } as any);
            await expect(planning).rejects.toThrow('the Run stopped');
        });

        it('is not asked when its cell cannot, or its app holds a secret', async () => {
            for (const extra of [{}, { ...v1, holdsAppSecret: true }]) {
                const h = await fixture();
                script(turns('proof-23@example.com'));
                accounts.clear();
                const asked: string[] = [];
                await agentOf(h, withSource(asked)).plan({ ...agentInput(h), ...extra } as any);
                expect(asked).toEqual([]);
            }
        });

        it('ends the planning on a security stop', async () => {
            const h = await fixture();
            script(turns('proof-24@example.com'));
            const out = await agentOf(h, withSource([], async () => ({ code: 'security_violation', signature: 'escape' }))).plan({ ...agentInput(h), ...v1 } as any);
            expect(out).toMatchObject({ probes: [], securityViolation: { side: 'base', signature: 'escape' } });
        });
    });

    describe('a planning that runs out of its own time', () => {
        const late = async (turns: any[], over: { caller?: boolean; violation?: boolean } = {}) => {
            const h = await fixture();
            script(turns);
            const own = new AbortController();
            const caller = new AbortController();
            const spy = jest.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(own.signal);
            const base = machine('ok') as any;
            const probe = base.probe.bind(base);
            base.probe = async (...a: any[]) => {
                const r = await probe(...a);
                if (a[1].spec.path === '/orders') {
                    if (over.caller) caller.abort(new Error('cancelled by the caller'));
                    own.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError'));
                    if (over.violation) return { code: 'security_violation', signature: 'escape' };
                }
                return r;
            };
            const real = h.fetch;
            if (turns.length < 2 && turns[0]?.tool !== 'submit_plan') h.fetch = async (url: string, init: RequestInit) => (url.endsWith('/model-turn') && own.abort(new DOMException('late', 'TimeoutError')), real(url, init));
            try {
                return await agentOf(h, base).plan({ ...agentInput(h), signal: caller.signal } as any).then((plan) => ({ plan }), (error) => ({ error }));
            } finally {
                spy.mockRestore();
            }
        };
        const submission = { tool: 'submit_plan', input: signedIn('proof-9@example.com') };

        it('keeps the plan base already played', async () => {
            expect(((await late([submission])) as any).plan?.probes).toHaveLength(1);
        });

        it('says so, as a planner failure, when there is none', async () => {
            expect(((await late([{ tool: 'list_files', input: { path: '' } }])) as any).error).toBeInstanceOf(LlmUnavailableError);
        });

        it('still ends with the reason of the caller when the Run is cancelled', async () => {
            expect(((await late([submission], { caller: true })) as any).error?.message).toBe('cancelled by the caller');
        });

        it('still ends for a security stop', async () => {
            expect(((await late([submission], { violation: true })) as any).plan).toMatchObject({ probes: [], securityViolation: { side: 'base', signature: 'escape' } });
        });
    });

    describe('how an earlier run signed in', () => {
        const plan = async (answers: 'ok', access: any, over: any = {}) => {
            const h = await fixture();
            const calls = script([{ tool: 'submit_plan', input: signedIn('proof-1@example.com') }]);
            const r = await agentOf(h, machine(answers)).plan({ ...agentInput(h), access, ...over } as any);
            return { calls, r };
        };

        it('keeps the requests that got in on base, with the name of the token and never its value', async () => {
            const proved = jest.fn(async () => undefined);
            await plan('ok', { known: async () => undefined, proved });
            expect(proved).toHaveBeenCalledTimes(1);
            const [[access]] = proved.mock.calls as any;
            expect(access.given.length).toBeGreaterThan(0);
            expect(access.headers).toEqual({ Authorization: 'Bearer {{token}}' });
        });

        it('never keeps a value written in the path of a sign-in', async () => {
            const h = await fixture();
            const submitted = signedIn('proof-1@example.com');
            (submitted.probes[0] as any).given[1].path = '/login/opensesame';
            script([{ tool: 'submit_plan', input: submitted }]);
            const proved = jest.fn(async () => undefined);
            await agentOf(h, machine('ok')).plan({ ...agentInput(h), access: { known: async () => undefined, proved } } as any);
            expect(proved).toHaveBeenCalledTimes(1);
            const [[access]] = proved.mock.calls as any;
            expect(access.given.map((g: any) => g.path)).toEqual(['/signup', '/login/<text_1>']);
            expect(JSON.stringify(access)).not.toContain('opensesame');
        });

        it('keeps the common words, and says so, when the files cannot be listed', async () => {
            const h = await fixture();
            const real = h.fetch;
            h.fetch = async (url: string, init: RequestInit) =>
                url.endsWith('/planner-source') && JSON.parse(init.body as string).op === 'tree' ? new Response('{}', { status: 502 }) : real(url, init);
            const submitted = signedIn('proof-1@example.com');
            (submitted.probes[0] as any).given[1].path = '/login/opensesame';
            script([{ tool: 'submit_plan', input: submitted }]);
            const proved = jest.fn(async () => undefined);
            const recordDegraded = jest.fn();
            configureDegrade({ log: { write: () => undefined }, metrics: { recordDegraded, recordDegradeSinkFailed: () => undefined } });
            try {
                await agentOf(h, machine('ok')).plan({ ...agentInput(h), access: { known: async () => undefined, proved } } as any);
            } finally {
                configureDegrade(undefined);
            }
            const [[access]] = proved.mock.calls as any;
            expect(access.given.map((g: any) => g.path)).toEqual(['/signup', '/login/<text_1>']);
            expect(recordDegraded).toHaveBeenCalledWith('planner_route_words');
        });

        it('shows the planner the one already kept', async () => {
            const known = { given: [{ method: 'POST', path: '/kept-way-in', capture: { token: '$.t' } }], headers: { Authorization: 'Bearer {{token}}' } };
            const { calls } = await plan('ok', { known: async () => known, proved: async () => undefined });
            expect(JSON.stringify(calls[0])).toContain('/kept-way-in');
        });

        it("neither reads nor keeps one for an outsider's pull request", async () => {
            const known = jest.fn(async () => undefined);
            const proved = jest.fn(async () => undefined);
            await plan('ok', { known, proved }, { unreviewed: true }).catch(() => undefined);
            expect(known).not.toHaveBeenCalled();
            expect(proved).not.toHaveBeenCalled();
        });
    });

    describe('a screen looked at while planning', () => {
        const look = { tool: 'browser_explore', input: { request: { steps: [{ goto: '/' }], viewport: { width: 800, height: 600 }, timeoutMs: 1000 } } };
        const page = (snapshot: string) => ({ status: 'observed', snapshot, candidates: [], actionsCompleted: 1, durationMs: 1, cliCalls: 1, truncated: false });
        const planWith = async (answer: (h: any) => unknown) => {
            const h = await fixture();
            (h.git as any).getPullRequestDiff = async () => ({ files: ['src/routes.ts', 'src/page.tsx'].map((path) => ({ path, patch: '+changed' })), truncated: false });
            const calls = script([look, { tool: 'submit_plan', input: signedIn('proof-1@example.com') }]);
            const env = Object.assign(machine('ok'), { exploreBrowser: jest.fn(async () => answer(h)) });
            const run = agentOf(h, env).plan({ ...agentInput(h), files: ['src/routes.ts', 'src/page.tsx'].map((path) => ({ path, content: 'changed' })), baseCapabilities: { browserExplore: 'v1' } } as any);
            return { calls, env, run };
        };

        it('answers in the same conversation, redacted, and the plan is made in one round', async () => {
            const { calls, env, run } = await planWith(() => page('heading "Orders" ghp_abcdefghijklmnopqrstuvwxyz0123456789'));
            const r = await run;
            expect(env.exploreBrowser).toHaveBeenCalledTimes(1);
            expect(r.probes).toHaveLength(1);
            expect(r.browserExploration).toHaveLength(1);
            // One conversation: the turn after the look still carries the look itself, not a new round's notes.
            expect(calls).toHaveLength(2);
            expect(JSON.stringify(calls[0].tools)).toContain('Answers now.');
            const second = JSON.stringify(calls[1]);
            expect(second).toContain('Orders');
            expect(second).not.toContain('ghp_');
        });

        it('stops the Run on a planted secret in the page, and the model never reads it', async () => {
            const { calls, run } = await planWith((h) => { const [c] = h.vault.forRun(h.call) as any[]; return page(`x ${c.value ?? c}`); });
            await expect(run).rejects.toBeInstanceOf(CanaryLeakError);
            expect(calls).toHaveLength(1);
        });

        it('stops the Run when the machine reports a security violation', async () => {
            const { calls, run } = await planWith(() => ({ code: 'security_violation', signature: 'sig', stepId: 's' }));
            expect(await run).toMatchObject({ probes: [], securityViolation: { side: 'base', signature: 'sig' } });
            expect(calls).toHaveLength(1);
        });
    });

    it('logs why the model loop failed, without the secret its message holds', async () => {
        const h = await fixture();
        script([]);
        const logged: Record<string, unknown>[] = [];
        const client = new WorkerRunPlanClient('https://product.test', {
            secrets: h.secrets, canaries: h.vault, fetch: h.fetch,
            model: { complete: async () => Promise.reject(new LlmUnavailableError(`turn refused (invalid_frame) ${JWT}`)) },
            log: { info: (f) => logged.push(f) },
        });
        await expect(client.plan(h.call as any)).rejects.toBeInstanceOf(LlmUnavailableError);
        const line = logged.find((l) => l.msg === 'run.plan.finished');
        expect(line?.failedWith).toContain('turn refused (invalid_frame)');
        expect(JSON.stringify(line)).not.toContain(JWT);
    });

    it('stops the Run when a command answers with a planted secret, and the model never reads it', async () => {
        const h = await fixture();
        const [canary] = h.vault.forRun(h.call) as any[];
        const calls = script([{ tool: 'exec_on_base', input: { commands: ['env'] } }, { tool: 'submit_plan', input: plan }]);
        await expect(agentOf(h, machine(`X=${canary.value ?? canary}`)).plan(agentInput(h))).rejects.toBeInstanceOf(CanaryLeakError);
        expect(calls).toHaveLength(1);
    });

    it('gives the machine to no planner of a pull request nobody in the org wrote or reviewed', async () => {
        const h = await fixture();
        const calls = script([{ tool: 'submit_plan', input: { probes: [], cannotProve: ['GET /orders: not tried'], cannotProveCauses: [{ entryPoint: 'GET /orders', cause: 'other' }] } }]);
        await agentOf(h, machine('secret')).plan({ ...agentInput(h), unreviewed: true });
        expect(calls[0].tools.map((t: any) => t.name)).not.toContain('exec_on_base');
        expect(execs).toEqual([]);
    });
});
