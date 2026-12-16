/**
 * A per-minute 429 names its window ("Please retry in 17s", Google puts it in
 * the body, with no retry header). The agent loop retries through the AI SDK,
 * whose backoff (2 s, 4 s, 8 s) gave up inside a 20 s window (#2130 QA). The
 * wrapper hands the SDK the provider's delay as `retry-after-ms`, which the
 * SDK waits for under a minute.
 */
import { APICallError } from '@ai-sdk/provider';
import { generateText } from 'ai';

import { BYOKProvider } from '@libs/llm/model-providers';
import type { NormalizedModel } from '@libs/llm/byok-config';
import { wrapByokModel } from './byok-model-wrapper';
import {
    KodusRouteCooling,
    KodusRouteUnavailable,
} from './providers/kodus/route-error';
import { runWithUsageMeter } from './usage-meter';
import {
    reportRateLimitOnlyIfFinal,
    retryThroughNamedWindows,
} from './rate-limit-window';

const googlePerMinute = (seconds: string) =>
    new APICallError({
        message:
            'You exceeded your current quota, please check your plan and billing details.',
        url: 'https://generativelanguage.googleapis.com/v1beta/models/x:generateContent',
        requestBodyValues: {},
        statusCode: 429,
        responseHeaders: {},
        responseBody: JSON.stringify({
            error: {
                code: 429,
                message: `Quota exceeded for metric: generate_content_paid_tier_input_token_count. Please retry in ${seconds}s.`,
                details: [
                    {
                        '@type': 'type.googleapis.com/google.rpc.RetryInfo',
                        'retryDelay': `${seconds.split('.')[0]}s`,
                    },
                ],
            },
        }),
        isRetryable: true,
    });

function flakyModel(first?: () => Error) {
    const at: number[] = [];
    const doGenerate = jest.fn(async () => {
        at.push(Date.now());
        if (first && at.length === 1) throw first();
        return {
            content: [{ type: 'text', text: 'ok' }],
            finishReason: 'stop',
            usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
            warnings: [],
        };
    });
    const model = {
        specificationVersion: 'v4',
        provider: 'test-provider',
        modelId: 'gemini-3.8-flash',
        supportedUrls: {},
        doGenerate,
        doStream: jest.fn(),
    } as any;
    return { model, at };
}

const slot = {
    provider: BYOKProvider.GOOGLE_GEMINI,
    apiKey: 'fake-key-retry-delay',
    model: 'gemini-3.8-flash',
} as NormalizedModel;

const wrap = (model: unknown) =>
    wrapByokModel(model as never, {
        byokConfig: slot,
        organizationId: 'org-retry-delay',
        provider: 'google_gemini',
    });

describe('a per-minute 429 retried by the agent loop', () => {
    it("waits the provider's window, not the SDK's 2 s first backoff", async () => {
        const { model, at } = flakyModel(() => googlePerMinute('0.3'));
        await generateText({
            model: wrap(model) as never,
            prompt: 'hi',
            maxRetries: 1,
        });
        const gap = at[1] - at[0];
        expect(gap).toBeGreaterThanOrEqual(250);
        expect(gap).toBeLessThan(1500);
    });

    it('keeps a retry header the provider sent', async () => {
        const { model } = flakyModel(() => {
            const err = googlePerMinute('20');
            (
                err as { responseHeaders: Record<string, string> }
            ).responseHeaders = { 'retry-after': '1' };
            return err;
        });
        const thrown = await Promise.resolve(
            wrap(model).doGenerate({
                prompt: [
                    { role: 'user', content: [{ type: 'text', text: 'x' }] },
                ],
            } as never),
        ).catch(
            (e: unknown) => e as { responseHeaders: Record<string, string> },
        );
        expect(
            (thrown as { responseHeaders: Record<string, string> })
                .responseHeaders,
        ).toEqual({ 'retry-after': '1' });
    });

    // The SDK honors a retry header only under 60 s (`getRetryDelayInMs`):
    // "retry in 60s" handed over as 60000 fell back to its 2 s backoff,
    // inside the window (#2792 review).
    it('hands a full minute as just under it, which the SDK still honors', async () => {
        const { model } = flakyModel(() => googlePerMinute('60'));
        const thrown = await Promise.resolve(
            wrap(model).doGenerate({
                prompt: [
                    { role: 'user', content: [{ type: 'text', text: 'x' }] },
                ],
            } as never),
        ).catch(
            (e: unknown) => e as { responseHeaders: Record<string, string> },
        );
        expect(
            (thrown as { responseHeaders: Record<string, string> })
                .responseHeaders['retry-after-ms'],
        ).toBe('59999');
    });

    it('hands no delay past a minute: that is a daily cap, not a window', async () => {
        const { model } = flakyModel(() => googlePerMinute('3600'));
        const thrown = await Promise.resolve(
            wrap(model).doGenerate({
                prompt: [
                    { role: 'user', content: [{ type: 'text', text: 'x' }] },
                ],
            } as never),
        ).catch(
            (e: unknown) => e as { responseHeaders: Record<string, string> },
        );
        expect(
            (thrown as { responseHeaders: Record<string, string> })
                .responseHeaders['retry-after-ms'],
        ).toBeUndefined();
    });
});

// #2130 QA of #2792: a review whose every call recovered from its 429s still
// sent the org "returned 5 errors … Reviews may be impacted". The call holds
// the reports of the 429s it meets and files only the one it gives up on.
describe('the org error report of a rate-limited request', () => {
    const params = {
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'x' }] }],
    } as never;
    const reported = () => {
        const reporter = jest.fn();
        const failing = (n: number) => {
            const at: number[] = [];
            return {
                specificationVersion: 'v4',
                provider: 'test-provider',
                modelId: 'gemini-3.8-flash',
                supportedUrls: {},
                doGenerate: jest.fn(async () => {
                    at.push(Date.now());
                    if (at.length <= n) throw googlePerMinute('0.01');
                    return {
                        content: [{ type: 'text', text: 'ok' }],
                        finishReason: 'stop',
                        usage: {
                            inputTokens: 1,
                            outputTokens: 1,
                            totalTokens: 2,
                        },
                        warnings: [],
                    };
                }),
                doStream: jest.fn(),
            } as any;
        };
        const wrapped = (n: number) =>
            wrapByokModel(failing(n), {
                byokConfig: slot,
                organizationId: 'org-retry-delay',
                provider: 'google_gemini',
                reporter,
            });
        return { reporter, wrapped };
    };

    beforeEach(() => jest.spyOn(Math, 'random').mockReturnValue(0));
    afterEach(() => jest.restoreAllMocks());

    it('is not filed when the call recovers from it', async () => {
        const { reporter, wrapped } = reported();
        const model = wrapped(3);

        await retryThroughNamedWindows(async () => model.doGenerate(params));

        expect(reporter).not.toHaveBeenCalled();
    });

    it('is filed once when the call gives up on it', async () => {
        const { reporter, wrapped } = reported();
        const model = wrapped(50);

        await expect(
            retryThroughNamedWindows(async () => model.doGenerate(params)),
        ).rejects.toBeDefined();

        expect(reporter).toHaveBeenCalledTimes(1);
        expect(reporter.mock.calls[0][0].category).toBe('RATE_LIMIT');
    });

    // A slot with a limiter queues a request when it is full, and the
    // limiter starts it from whichever call frees the slot: read there, the
    // held reports were that other call's, and a queued call that gave up on
    // its 429 filed nothing.
    it('is filed when the call gave up after waiting in the slot queue', async () => {
        const reporter = jest.fn();
        const queued = {
            ...slot,
            maxConcurrentRequests: 1,
        } as NormalizedModel;
        const model = (answer: () => Promise<unknown>) =>
            wrapByokModel(
                {
                    specificationVersion: 'v4',
                    provider: 'test-provider',
                    modelId: 'gemini-3.8-flash',
                    supportedUrls: {},
                    doGenerate: jest.fn(answer),
                    doStream: jest.fn(),
                } as never,
                {
                    byokConfig: queued,
                    organizationId: 'org-retry-delay-queue',
                    provider: 'google_gemini',
                    reporter,
                },
            );
        const holding = model(async () => {
            await new Promise((resolve) => setTimeout(resolve, 30));
            return {
                content: [{ type: 'text', text: 'ok' }],
                finishReason: 'stop',
                usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
                warnings: [],
            };
        });
        const refused = model(async () => {
            throw googlePerMinute('20');
        });

        const first = reportRateLimitOnlyIfFinal(async () =>
            holding.doGenerate(params),
        );
        const second = reportRateLimitOnlyIfFinal(async () =>
            refused.doGenerate(params),
        );

        await first;
        await expect(second).rejects.toBeDefined();
        expect(reporter).toHaveBeenCalledTimes(1);
        expect(reporter.mock.calls[0][0].category).toBe('RATE_LIMIT');
    });

    it('is filed at once outside a call that holds reports, as before', async () => {
        const { reporter, wrapped } = reported();
        const model = wrapped(1);

        await expect(model.doGenerate(params)).rejects.toBeDefined();

        expect(reporter).toHaveBeenCalledTimes(1);
    });
});

describe('Kodus pre-dispatch waits', () => {
    const params = {
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'x' }] }],
    } as never;
    function setup() {
        const reporter = jest.fn();
        const { model } = flakyModel();
        const wrapped = wrapByokModel(model, {
            byokConfig: {
                provider: BYOKProvider.KODUS,
                model: 'glm-5.3-flash',
            } as NormalizedModel,
            organizationId: 'org-cooling',
            provider: BYOKProvider.KODUS,
            reporter,
        });
        return {
            reporter,
            generate: model.doGenerate,
            call: () => wrapped.doGenerate(params),
        };
    }

    it.each([true, false])(
        'only reports the final refusal after five waits (recovery %s)',
        async (recovers) => {
            const { reporter, generate, call } = setup();
            const run = reportRateLimitOnlyIfFinal(async () => {
                for (let i = 0; i < 5; i++) {
                    const wait = new KodusRouteCooling(20000);
                    generate.mockRejectedValueOnce(wait);
                    await expect(call()).rejects.toBe(wait);
                }
                if (!recovers)
                    generate.mockRejectedValueOnce(
                        new KodusRouteCooling(20000),
                    );
                return call();
            });
            if (recovers) {
                await expect(run).resolves.toMatchObject({
                    content: [{ type: 'text', text: 'ok' }],
                });
                expect(reporter).not.toHaveBeenCalled();
            } else {
                await expect(run).rejects.toBeInstanceOf(KodusRouteCooling);
                expect(reporter).toHaveBeenCalledTimes(1);
                expect(reporter.mock.calls[0][0].category).toBe(
                    'GATEWAY_UNAVAILABLE',
                );
            }
        },
    );

    it('releases the spend reservation only for a verified pre-dispatch wait', async () => {
        const { reporter, generate, call } = setup();
        const settle = jest.fn();
        await runWithUsageMeter(
            { record: jest.fn(), admit: () => ({ settle }) },
            async () => {
                for (const error of [
                    new KodusRouteCooling(20000),
                    new KodusRouteUnavailable('Unconfirmed completion'),
                ]) {
                    generate.mockRejectedValueOnce(error);
                    await expect(call()).rejects.toBe(error);
                }
            },
        );
        expect(settle.mock.calls).toEqual([[undefined], [{}]]);
        expect(reporter).toHaveBeenCalledTimes(2);
    });
});
