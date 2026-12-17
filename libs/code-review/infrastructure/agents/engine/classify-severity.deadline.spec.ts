import type { NormalizedModel } from '@libs/llm/byok-config';
import { classifySeverity } from './classify-severity';

const originalEnv = process.env;
const originalFetch = global.fetch;

afterEach(() => {
    jest.useRealTimers();
    global.fetch = originalFetch;
    process.env = originalEnv;
});

it.each([200, 503, 429])(
    'bounds severity classification across Fireworks waits and retries (HTTP %i)',
    async (status) => {
        jest.useFakeTimers({
            doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'],
        });
        process.env = {
            ...originalEnv,
            API_KODUS_PROVIDER_FIREWORKS_API_KEY: 'test',
            API_FIREWORKS_BASE_URL: 'https://fireworks.invalid/v1',
        };
        const urls: string[] = [];
        global.fetch = async (url, init) => {
            urls.push(String(url));
            const first = urls.length === 1;
            await new Promise<void>((resolve, reject) => {
                const timer = setTimeout(resolve, first ? 85000 : 10000);
                init?.signal?.addEventListener('abort', () => {
                    clearTimeout(timer);
                    reject(init.signal?.reason);
                });
            });
            if (status === 429)
                return Response.json(
                    {
                        error: {
                            message: 'rate limit exceeded',
                            type: 'rate_limit_error',
                        },
                    },
                    {
                        status,
                        headers: { 'retry-after': '20' },
                    },
                );
            if (first && status === 503)
                return new Response('down', { status });
            return Response.json({
                id: 'abc',
                created: 123,
                model: 'deepseek-v4p1-flash',
                choices: [
                    {
                        index: 0,
                        message: {
                            role: 'assistant',
                            content:
                                '{"classifications":[{"index":0,"severity":"high"}]}',
                        },
                        finish_reason: 'stop',
                    },
                ],
            });
        };
        const outputs: string[][] = [];
        const result = classifySeverity(
            [{ relevantFile: 'test.ts', suggestionContent: 'Review this' }],
            undefined,
            {
                provider: 'kodus',
                model: 'fireworks/accounts/fireworks/models/deepseek-v4p1-flash',
            } as NormalizedModel,
            'severity-' + status,
        ).then((values) => outputs.push([...values.values()]));
        await jest.advanceTimersByTimeAsync(89999);
        expect(outputs).toEqual(status === 200 ? [['high']] : []);
        await jest.advanceTimersByTimeAsync(1);
        expect(outputs).toEqual([[status === 200 ? 'high' : 'medium']]);
        await result;
        await jest.advanceTimersByTimeAsync(120001);
        expect(urls).toEqual(
            Array(status === 503 ? 2 : 1).fill(
                'https://fireworks.invalid/v1/chat/completions',
            ),
        );
    },
);
