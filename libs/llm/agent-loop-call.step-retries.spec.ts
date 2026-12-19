/**
 * The agent loop's step retries (#2130).
 *
 * A review's agent-loop calls (generalist, its verifiers, the Kody Rule
 * evidence checks) share one per-minute limit with the rest of the review.
 * The limit admits a few requests per window and tells the rest when a slot
 * frees, so a step can meet several 429s in a row and still be admitted. With
 * the AI SDK's four attempts, such steps gave up ("Failed after 4 attempts")
 * and the review failed or lost findings (QA of #2803, Failed 1). A step now
 * waits each named window, as a one-shot call does, up to 180 s of windows.
 *
 * Real `generateText`, real retries; only the model's request is a stub.
 */
jest.mock('@libs/llm/model-invocation', () => ({
    resolveModelConfig: jest.fn(),
}));
jest.mock('@libs/llm/prompt-cache', () => ({
    applyCacheBreakpoints: jest.fn((p: any) => ({
        systemArg: p.system,
        callMessages: p.messages,
        callTools: p.tools,
    })),
}));
jest.mock('@libs/llm/model-identity', () => ({
    agentModelIdentity: jest.fn(() => ({})),
}));
jest.mock('@libs/llm/llm-observability', () => ({
    getLlmObservability: jest.fn(() => undefined),
}));

import { KodusRouteCooling } from './providers/kodus/route-error';
import { z } from 'zod';
import { APICallError } from '@ai-sdk/provider';

import { runAgentLoopCall } from '@libs/llm/agent-loop-call';
import { retriesWereExhausted } from '@libs/llm/error-classifier';
import { resolveModelConfig } from '@libs/llm/model-invocation';
import { noteAnswered, rateLimitKey } from '@libs/llm/rate-limit-window';

const mockResolve = resolveModelConfig as unknown as jest.Mock;

const apiError = (
    statusCode: number,
    message: string,
    responseHeaders: Record<string, string> = {},
) =>
    new APICallError({
        message,
        url: 'https://llm.example.test/v1/chat/completions',
        requestBodyValues: {},
        statusCode,
        responseHeaders,
        responseBody: JSON.stringify({ error: { code: statusCode, message } }),
    });

/** Google's per-minute 429, naming its window in the message only. */
const perMinute = (seconds: number) =>
    apiError(
        429,
        `You exceeded your current quota, please check your plan and billing details. Please retry in ${seconds}s.`,
    );

const answered = {
    content: [{ type: 'text', text: 'done' }],
    finishReason: 'stop',
    usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
    warnings: [],
};

/** A model whose requests fail with `failures` in order, then answer. */
function model(failures: Array<() => Error>) {
    const at: number[] = [];
    const doGenerate = jest.fn(async () => {
        at.push(Date.now());
        const fail = failures[at.length - 1];
        if (fail) throw fail();
        return answered;
    });
    return {
        at,
        doGenerate,
        handle: {
            specificationVersion: 'v4',
            provider: 'openai-compatible.chat',
            modelId: 'gemini-3.8-flash',
            supportedUrls: {},
            doGenerate,
            doStream: jest.fn(),
        },
    };
}

function run(handle: unknown, signal?: AbortSignal, fallback = false) {
    mockResolve.mockReturnValue({
        model: handle,
        modelName: 'gemini-3.8-flash',
        callOptions: {},
        providerOptions: {},
    });
    return runAgentLoopCall({
        byokConfig: {
            ...(fallback
                ? { fallback: { provider: 'openai', model: 'other' } }
                : {}),
            provider: 'openai_compatible',
            model: 'gemini-3.8-flash',
        } as any,
        messages: [{ role: 'user', content: 'review' }],
        loop: { tools: {}, maxSteps: 1 },
        runName: 'code-review-generalist',
        organizationId: 'org-1',
        ...(signal ? { signal } : {}),
    });
}

/** Runs `call` under fake timers until it settles. */
async function settle<T>(call: () => Promise<T>, ms = 400_000) {
    jest.useFakeTimers({ now: 0 });
    try {
        const settled = call().then(
            (value) => ({ value }) as { value?: T; error?: any },
            (error) => ({ error }) as { value?: T; error?: any },
        );
        await jest.advanceTimersByTimeAsync(ms);
        return await settled;
    } finally {
        jest.useRealTimers();
    }
}

afterEach(() => jest.restoreAllMocks());

describe('agent loop step retries', () => {
    beforeEach(() => jest.spyOn(Math, 'random').mockReturnValue(0));

    // QA of #2803, L2: 5 and 6 consecutive 429s, each naming when a slot of
    // the shared limit frees, then admitted.
    it('a step held back by a shared per-minute limit waits each named window until admitted', async () => {
        const m = model([
            () => perMinute(20),
            () => perMinute(19.5),
            () => perMinute(17.25),
            () => perMinute(0.24),
            () => perMinute(19.56),
        ]);

        const { value, error } = await settle(() => run(m.handle));

        expect(error).toBeUndefined();
        expect(value?.text).toBe('done');
        expect(m.at).toEqual([0, 20_000, 39_500, 56_750, 56_990, 76_550]);
    });

    it('stops at 180 s of named windows and hands the failover an exhausted error', async () => {
        const m = model(Array.from({ length: 20 }, () => () => perMinute(20)));

        const { error } = await settle(() => run(m.handle));

        expect(m.doGenerate).toHaveBeenCalledTimes(9);
        expect(error?.name).toBe('AI_RetryError');
        expect(error?.reason).toBe('maxRetriesExceeded');
        expect(error?.message).toMatch(/^Failed after 9 attempts/);
        expect(retriesWereExhausted(error)).toBe(true);
    });

    // QA of #2792, Observations: a spent key made 4 attempts (+0/+2/+6/+14 s)
    // before the fallback served.
    it('asks a spent key once, so the fallback serves at once', async () => {
        const spent = apiError(
            429,
            'You exceeded your current quota, please check your plan and billing details.',
        );
        const m = model([() => spent, () => spent, () => spent, () => spent]);

        const { error } = await settle(() => run(m.handle));

        expect(m.doGenerate).toHaveBeenCalledTimes(1);
        expect(error).toBe(spent);
    });

    it('retries a 5xx three times, 2, 4 and 8 s apart, as the AI SDK did', async () => {
        const down = () => apiError(503, 'Service Unavailable');
        const m = model([down, down, down, down, down]);

        const { error } = await settle(() => run(m.handle));

        expect(m.at).toEqual([0, 2_000, 6_000, 14_000]);
        expect(error?.reason).toBe('maxRetriesExceeded');
        expect(retriesWereExhausted(error)).toBe(true);
    });

    it.each([true, false])(
        'waits for a pre-dispatch cooldown only when a fallback is unavailable (fallback %s)',
        async (fallback) => {
            const cooling = new KodusRouteCooling(60000);
            const m = model([() => cooling]);
            const { error, value } = await settle(() =>
                run(m.handle, undefined, fallback),
            );
            expect(m.at).toEqual(fallback ? [0] : [0, 60000]);
            if (fallback) expect(error).toBe(cooling);
            else expect(value?.text).toBe('done');
        },
    );

    it('keeps completed tool work through a cooldown even with a fallback', async () => {
        const m = model([]);
        const tool = jest.fn(async () => 'read once');
        m.doGenerate
            .mockResolvedValueOnce({
                ...answered,
                finishReason: { unified: 'tool-calls', raw: 'tool-calls' },
                content: [
                    {
                        type: 'tool-call',
                        toolCallId: 'read-1',
                        toolName: 'read',
                        input: '{}',
                    },
                ],
            } as any)
            .mockRejectedValueOnce(new KodusRouteCooling(60000));
        mockResolve.mockReturnValue({
            model: m.handle,
            modelName: 'glm-5.3-flash',
            callOptions: {},
            providerOptions: {},
        });
        const { value, error } = await settle(() =>
            runAgentLoopCall({
                byokConfig: {
                    provider: 'kodus',
                    model: 'glm-5.3-flash',
                    fallback: { model: 'other' },
                } as any,
                messages: [{ role: 'user', content: 'review' }],
                loop: {
                    tools: {
                        read: { inputSchema: z.object({}), execute: tool },
                    },
                    maxSteps: 2,
                },
                runName: 'code-review-generalist',
                organizationId: 'org-1',
            }),
        );
        expect(error).toBeUndefined();
        expect(value?.text).toBe('done');
        expect(tool).toHaveBeenCalledTimes(1);
        expect(m.doGenerate).toHaveBeenCalledTimes(3);
        expect(m.at).toEqual([60000]);
    });

    it('preserves a gateway refusal after waiting out a 429', async () => {
        const refusal = Object.assign(new Error('route down'), {
            name: 'KodusRouteUnavailable',
        });
        const m = model([
            () => apiError(429, 'Too many requests'),
            () => refusal,
        ]);
        const { error } = await settle(() => run(m.handle));
        expect(error).toBe(refusal);
        expect(m.at).toEqual([0, 2000]);
    });

    it('keeps the 2 s backoff for a 429 that names no window', async () => {
        const plain = () => apiError(429, 'Too many requests');
        const m = model([plain, plain]);

        const { value } = await settle(() => run(m.handle));

        expect(value?.text).toBe('done');
        expect(m.at).toEqual([0, 2_000, 6_000]);
    });

    it('waits a window named only in a retry-after header', async () => {
        const headerOnly = () =>
            apiError(429, 'Rate limit reached for requests', {
                'retry-after': '30',
            });
        const m = model([headerOnly, headerOnly]);

        const { value } = await settle(() => run(m.handle));

        expect(value?.text).toBe('done');
        expect(m.at).toEqual([0, 30_000, 60_000]);
    });

    it('waits a window again after a 5xx in between', async () => {
        const m = model([
            () => perMinute(20),
            () => apiError(500, 'Internal server error'),
            () => perMinute(20),
        ]);

        const { value } = await settle(() => run(m.handle));

        expect(value?.text).toBe('done');
        expect(m.at).toEqual([0, 20_000, 22_000, 42_000]);
    });

    it('does not retry a 400', async () => {
        const bad = apiError(400, 'Invalid parameter: temperature');
        const m = model([() => bad]);

        const { error } = await settle(() => run(m.handle));

        expect(m.doGenerate).toHaveBeenCalledTimes(1);
        expect(error).toBe(bad);
    });

    // #2831 review: the 15 minutes a busy queue may hold a step would hold
    // back the failover too. With a fallback, a step keeps the 180 s budget.
    it.each([
        ['with a fallback', true, 4],
        ['with no fallback', false, 16],
    ])(
        'a busy queue holds a step %s for at most its budget',
        async (_, fallback, requests) => {
            const slot = {
                provider: 'openai_compatible',
                model: 'gemini-3.8-flash',
                ...(fallback
                    ? { fallback: { provider: 'openai', model: 'other' } }
                    : {}),
            };
            const organizationId = `org-busy-${requests}`;
            const key = rateLimitKey(slot, organizationId);
            const doGenerate = jest.fn(async () => {
                noteAnswered(key); // the limit answers other calls meanwhile
                throw perMinute(60);
            });
            mockResolve.mockReturnValue({
                model: {
                    specificationVersion: 'v4',
                    provider: 'openai-compatible.chat',
                    modelId: 'gemini-3.8-flash',
                    supportedUrls: {},
                    doGenerate,
                    doStream: jest.fn(),
                },
                modelName: 'gemini-3.8-flash',
                callOptions: {},
                providerOptions: {},
            });

            const { error } = await settle(
                () =>
                    runAgentLoopCall({
                        byokConfig: slot as any,
                        messages: [{ role: 'user', content: 'review' }],
                        loop: { tools: {}, maxSteps: 1 },
                        runName: 'code-review-generalist',
                        organizationId,
                    }),
                1_200_000,
            );

            expect(doGenerate).toHaveBeenCalledTimes(requests);
            expect(retriesWereExhausted(error)).toBe(true);
        },
    );

    it('stops waiting when the caller aborts', async () => {
        const m = model(Array.from({ length: 5 }, () => () => perMinute(20)));
        const controller = new AbortController();

        const { error } = await settle(() => {
            setTimeout(() => controller.abort(), 5_000);
            return run(m.handle, controller.signal);
        });

        expect(m.doGenerate).toHaveBeenCalledTimes(1);
        expect(error?.name).toBe('AbortError');
    });
});
