import { retriesWereExhausted } from '@libs/llm/error-classifier';
import {
    holdRateLimitReport,
    newWindowBudget,
    noteAnswered,
    rateLimitKey,
    RateLimitPausedClock,
    reportRateLimitOnlyIfFinal,
    retryThroughNamedWindows,
    waitRateLimitWindow,
} from '@libs/llm/rate-limit-window';

const limited = (window?: string) =>
    Object.assign(
        new Error(
            window
                ? `Resource exhausted. Please retry in ${window}.`
                : 'Too many requests',
        ),
        { status: 429 },
    );

beforeEach(() => jest.useFakeTimers({ now: 0 }));
afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
});

/** Lets the promise run under the fake clock and returns how it settled. */
async function settle<T>(promise: Promise<T>, ms = 400_000) {
    const settled = promise.then(
        (value) => ({ value }) as { value?: T; error?: any },
        (error) => ({ error }) as { value?: T; error?: any },
    );
    await jest.advanceTimersByTimeAsync(ms);
    return settled;
}

describe('retryThroughNamedWindows', () => {
    beforeEach(() => jest.spyOn(Math, 'random').mockReturnValue(0));

    it('re-issues after each window a 429 names, until it is admitted', async () => {
        const at: number[] = [];
        const attempt = jest.fn(async () => {
            at.push(Date.now());
            if (at.length === 1) throw limited('20s');
            if (at.length === 2) throw limited('0.5s');
            return 'answer';
        });

        const { value } = await settle(retryThroughNamedWindows(attempt));

        expect(value).toBe('answer');
        expect(at).toEqual([0, 20_000, 20_500]);
    });

    it('marks the 429 exhausted once the windows add up past 180 s', async () => {
        const attempt = jest.fn(async () => {
            throw limited('60s');
        });

        const { error } = await settle(retryThroughNamedWindows(attempt));

        expect(attempt).toHaveBeenCalledTimes(4);
        expect(retriesWereExhausted(error)).toBe(true);
    });

    it('stops at eight re-issues for short windows', async () => {
        const attempt = jest.fn(async () => {
            throw limited('1s');
        });

        const { error } = await settle(retryThroughNamedWindows(attempt));

        expect(attempt).toHaveBeenCalledTimes(9);
        expect(retriesWereExhausted(error)).toBe(true);
    });

    it('shares one budget across the requests of one call', async () => {
        const budget = newWindowBudget();
        const first = jest.fn(async () => {
            throw limited('60s');
        });
        await settle(retryThroughNamedWindows(first, { budget }));
        const second = jest.fn(async () => {
            throw limited('60s');
        });

        const { error } = await settle(
            retryThroughNamedWindows(second, { budget }),
        );

        expect(second).toHaveBeenCalledTimes(1);
        expect(retriesWereExhausted(error)).toBe(true);
    });

    it('hands a 429 naming no window back unmarked, for the caller to decide', async () => {
        const plain = limited();
        const { error } = await settle(
            retryThroughNamedWindows(async () => {
                throw plain;
            }),
        );

        expect(error).toBe(plain);
        expect(retriesWereExhausted(error)).toBe(false);
    });

    it('throws any other error at once, unmarked', async () => {
        const down = Object.assign(new Error('Internal server error'), {
            status: 500,
        });
        const attempt = jest.fn(async () => {
            throw down;
        });

        const { error } = await settle(retryThroughNamedWindows(attempt));

        expect(attempt).toHaveBeenCalledTimes(1);
        expect(error).toBe(down);
        expect(retriesWereExhausted(error)).toBe(false);
    });

    it('hands the 429 on at once when the caller may not wait', async () => {
        const attempt = jest.fn(async () => {
            throw limited('20s');
        });

        const { error } = await settle(
            retryThroughNamedWindows(attempt, { mayWait: () => false }),
        );

        expect(attempt).toHaveBeenCalledTimes(1);
        expect(retriesWereExhausted(error)).toBe(true);
    });

    // #2130: one call of a review sharing a limit of 3 per 20 s met nine
    // 429s in a row while the limit answered the others, and gave up.
    it('keeps waiting its turn while the limit answers other requests', async () => {
        const key = rateLimitKey(
            { provider: 'openai_compatible', baseURL: 'https://q', model: 'm' },
            'org-queue',
        );
        let n = 0;
        const attempt = jest.fn(async () => {
            n++;
            if (n <= 14) {
                // Another call on the same limit was answered meanwhile.
                noteAnswered(key);
                throw limited('19.5s');
            }
            return 'answer';
        });

        const { value, error } = await settle(
            retryThroughNamedWindows(attempt, { budget: newWindowBudget(key) }),
        );

        expect(error).toBeUndefined();
        expect(value).toBe('answer');
        expect(attempt).toHaveBeenCalledTimes(15);
    });

    it('stops after 180 s of windows in which the limit answered no one', async () => {
        const key = rateLimitKey(
            { provider: 'openai_compatible', baseURL: 'https://q', model: 'm' },
            'org-stuck',
        );
        noteAnswered(key); // answered before this call started: not progress
        const attempt = jest.fn(async () => {
            throw limited('20s');
        });

        const { error } = await settle(
            retryThroughNamedWindows(attempt, { budget: newWindowBudget(key) }),
        );

        expect(attempt).toHaveBeenCalledTimes(9);
        expect(retriesWereExhausted(error)).toBe(true);
    });

    it('stops after 15 minutes of windows in all, however busy the queue', async () => {
        const key = rateLimitKey(
            { provider: 'openai_compatible', baseURL: 'https://q', model: 'm' },
            'org-starved',
        );
        const attempt = jest.fn(async () => {
            noteAnswered(key);
            throw limited('60s');
        });

        const { error } = await settle(
            retryThroughNamedWindows(attempt, { budget: newWindowBudget(key) }),
            1_200_000,
        );

        expect(attempt).toHaveBeenCalledTimes(16);
        expect(retriesWereExhausted(error)).toBe(true);
    });

    // #2831 review: a call that cannot be cancelled, or has a fallback,
    // passes the 180 s budget; a busy queue does not hold it 15 minutes.
    it('stops at the total it was given, however busy the queue', async () => {
        const key = rateLimitKey(
            { provider: 'openai_compatible', baseURL: 'https://q', model: 'm' },
            'org-short',
        );
        const attempt = jest.fn(async () => {
            noteAnswered(key);
            throw limited('60s');
        });

        const { error } = await settle(
            retryThroughNamedWindows(attempt, {
                budget: newWindowBudget(key, 180_000),
            }),
            1_200_000,
        );

        expect(attempt).toHaveBeenCalledTimes(4);
        expect(retriesWereExhausted(error)).toBe(true);
    });

    // #2831 review: the 429 the call was waiting out when it was cancelled
    // is the one it ends on, so its held report is filed.
    it('files the held 429 when the call is aborted during its window', async () => {
        const report = jest.fn();
        const controller = new AbortController();
        const settled = retryThroughNamedWindows(
            async () => {
                const err = limited('20s');
                holdRateLimitReport(err, report);
                throw err;
            },
            { signal: controller.signal },
        ).catch((e: unknown) => e as Error);

        await jest.advanceTimersByTimeAsync(5_000);
        controller.abort();
        const error = await settled;

        expect(error.name).toBe('AbortError');
        expect(report).toHaveBeenCalledTimes(1);
    });

    it('tells two credentials on one provider, endpoint and model apart', () => {
        const on = (credentialId?: string) =>
            rateLimitKey(
                {
                    provider: 'openai_compatible',
                    baseURL: 'https://a.example/v1',
                    model: 'm',
                    credentialId,
                },
                'org-1',
            );
        expect(on('cred-primary')).not.toBe(on('cred-fallback'));
        expect(on('cred-primary')).toBe(
            'org-1|openai_compatible|https://a.example/v1|m|cred-primary',
        );
        expect(on()).toBe('org-1|openai_compatible|https://a.example/v1|m');
    });

    it('tells two endpoints of one provider apart', () => {
        const at = (baseURL: string) =>
            rateLimitKey(
                { provider: 'openai_compatible', baseURL, model: 'm' },
                'org-1',
            );
        expect(at('https://a.example/v1')).not.toBe(at('https://b.example/v1'));
        expect(at('https://a.example/v1')).toBe(
            'org-1|openai_compatible|https://a.example/v1|m',
        );
    });

    it('forgets limits answered more than 30 minutes ago once it holds many', async () => {
        const old = rateLimitKey(
            {
                provider: 'openai_compatible',
                baseURL: 'https://old',
                model: 'm',
            },
            'org-old',
        );
        await jest.advanceTimersByTimeAsync(1_000);
        noteAnswered(old);
        expect(newWindowBudget(old).answeredAt).toBe(1_000);
        await jest.advanceTimersByTimeAsync(31 * 60 * 1000);
        for (let i = 0; i < 1_001; i++) noteAnswered(`org-${i}|p||m`);

        // Forgotten: a budget made now sees no answer on it at all.
        expect(newWindowBudget(old).answeredAt).toBe(0);
    });

    it('keeps limits answered within 30 minutes', async () => {
        const recent = rateLimitKey(
            {
                provider: 'openai_compatible',
                baseURL: 'https://recent',
                model: 'm',
            },
            'org-recent',
        );
        await jest.advanceTimersByTimeAsync(1_000);
        noteAnswered(recent);
        await jest.advanceTimersByTimeAsync(29 * 60 * 1000);
        for (let i = 0; i < 1_001; i++) noteAnswered(`org-r${i}|p||m`);

        expect(newWindowBudget(recent).answeredAt).toBe(1_000);
    });

    it('names a limit by org, provider, endpoint and model, with no key material', () => {
        expect(
            rateLimitKey(
                {
                    provider: 'google_gemini',
                    model: 'gemini-3.8-flash',
                    apiKey: 'secret',
                } as any,
                'org-1',
            ),
        ).toBe('org-1|google_gemini||gemini-3.8-flash');
        expect(rateLimitKey(undefined, 'org-1')).toBeUndefined();
    });

    it('spreads the re-sends of calls one limit held back over up to a second', async () => {
        (Math.random as jest.Mock).mockReturnValue(0.75);
        const at: number[] = [];
        const attempt = async () => {
            at.push(Date.now());
            if (at.length === 1) throw limited('20s');
            return 'answer';
        };

        await settle(retryThroughNamedWindows(attempt));

        expect(at).toEqual([0, 20_750]);
    });
});

describe('RateLimitPausedClock', () => {
    it('does not count the time a call under it waits a window', async () => {
        const clock = new RateLimitPausedClock();

        await settle(clock.run(() => waitRateLimitWindow(20_000)));
        await jest.advanceTimersByTimeAsync(5_000);

        expect(Date.now()).toBe(405_000);
        expect(clock.now()).toBe(405_000 - 20_000);
    });

    it('stands still during the wait itself', async () => {
        const clock = new RateLimitPausedClock();
        await jest.advanceTimersByTimeAsync(1_000);

        const wait = clock.run(() => waitRateLimitWindow(20_000));
        await jest.advanceTimersByTimeAsync(5_000);
        expect(clock.now()).toBe(1_000);
        await jest.advanceTimersByTimeAsync(15_000);
        await wait;
        await jest.advanceTimersByTimeAsync(2_000);

        expect(clock.now()).toBe(3_000);
    });

    it('counts overlapping waits once', async () => {
        const clock = new RateLimitPausedClock();

        const both = clock.run(() =>
            Promise.all([
                waitRateLimitWindow(20_000),
                waitRateLimitWindow(30_000),
            ]),
        );
        await jest.advanceTimersByTimeAsync(30_000);
        await both;

        expect(clock.now()).toBe(0);
    });

    it('keeps running for waits outside it', async () => {
        const clock = new RateLimitPausedClock();

        await settle(waitRateLimitWindow(20_000), 20_000);

        expect(clock.now()).toBe(20_000);
    });

    // QA of #2803: a Kody Rule evidence check capped at 90 s was aborted
    // while it waited the shared limit ("Delay was aborted").
    it('gives a timeout that does not fire during a wait, and fires after the time left', async () => {
        const clock = new RateLimitPausedClock();
        const signal = clock.timeoutSignal(90_000);

        await jest.advanceTimersByTimeAsync(60_000);
        const wait = clock.run(() => waitRateLimitWindow(120_000, signal));
        await jest.advanceTimersByTimeAsync(120_000);
        await wait;
        expect(signal.aborted).toBe(false);

        await jest.advanceTimersByTimeAsync(29_999);
        expect(signal.aborted).toBe(false);
        await jest.advanceTimersByTimeAsync(1);
        expect(signal.aborted).toBe(true);
        expect((signal.reason as Error).name).toBe('TimeoutError');
    });

    it('gives a timeout that a wait outside it does not hold', async () => {
        const clock = new RateLimitPausedClock();
        const signal = clock.timeoutSignal(90_000);

        void waitRateLimitWindow(120_000);
        await jest.advanceTimersByTimeAsync(90_000);

        expect(signal.aborted).toBe(true);
    });

    it('is armed paused when created during a wait', async () => {
        const clock = new RateLimitPausedClock();
        let signal: AbortSignal | undefined;

        const wait = clock.run(() => {
            const waiting = waitRateLimitWindow(50_000);
            signal = clock.timeoutSignal(10_000);
            return waiting;
        });
        await jest.advanceTimersByTimeAsync(50_000);
        await wait;
        expect(signal?.aborted).toBe(false);
        await jest.advanceTimersByTimeAsync(10_000);
        expect(signal?.aborted).toBe(true);
    });
});

describe('reportRateLimitOnlyIfFinal', () => {
    it('drops the report of a 429 the call recovered from', async () => {
        const report = jest.fn();
        const value = await reportRateLimitOnlyIfFinal(async () => {
            holdRateLimitReport(limited('20s'), report);
            return 'answer';
        });

        expect(value).toBe('answer');
        expect(report).not.toHaveBeenCalled();
    });

    it('files the 429 the call gave up on, once', async () => {
        const first = jest.fn();
        const last = jest.fn();
        const finalError = limited('20s');

        const thrown = await reportRateLimitOnlyIfFinal(async () => {
            holdRateLimitReport(limited('20s'), first);
            holdRateLimitReport(finalError, last);
            throw finalError;
        }).catch((e) => e);

        expect(thrown).toBe(finalError);
        expect(first).not.toHaveBeenCalled();
        expect(last).toHaveBeenCalledTimes(1);
    });

    it('files nothing when the call failed on another error (that one was filed)', async () => {
        const report = jest.fn();

        await reportRateLimitOnlyIfFinal(async () => {
            holdRateLimitReport(limited('20s'), report);
            throw new Error('Internal server error');
        }).catch(() => undefined);

        expect(report).not.toHaveBeenCalled();
    });

    it('hands the last 429 to the call around it, which drops it if it recovers', async () => {
        const report = jest.fn();

        const value = await reportRateLimitOnlyIfFinal(async () => {
            await reportRateLimitOnlyIfFinal(async () => {
                const err = limited();
                holdRateLimitReport(err, report);
                throw err;
            }).catch(() => undefined);
            return 'answer after a re-issue';
        });

        expect(value).toBe('answer after a re-issue');
        expect(report).not.toHaveBeenCalled();
    });

    it('files a 429 at the end of a retry error (the agent loop shape)', async () => {
        const report = jest.fn();
        const err = limited('20s');

        await reportRateLimitOnlyIfFinal(async () => {
            holdRateLimitReport(err, report);
            throw Object.assign(new Error('Failed after 9 attempts'), {
                errors: [limited('20s'), err],
            });
        }).catch(() => undefined);

        expect(report).toHaveBeenCalledTimes(1);
    });

    it('files a 429 that is the cause of the error the call threw', async () => {
        const report = jest.fn();
        const err = limited('20s');

        await reportRateLimitOnlyIfFinal(async () => {
            holdRateLimitReport(err, report);
            throw new Error('wrapped', { cause: err });
        }).catch(() => undefined);

        expect(report).toHaveBeenCalledTimes(1);
    });

    it('files nothing when the 429 is an earlier attempt, not the last', async () => {
        const report = jest.fn();
        const err = limited('20s');

        await reportRateLimitOnlyIfFinal(async () => {
            holdRateLimitReport(err, report);
            throw Object.assign(new Error('Failed after 2 attempts'), {
                errors: [err, new Error('Internal server error')],
            });
        }).catch(() => undefined);

        expect(report).not.toHaveBeenCalled();
    });

    it('ends on an error whose causes loop', async () => {
        const report = jest.fn();
        const looping: any = new Error('loops');
        looping.cause = looping;

        await reportRateLimitOnlyIfFinal(async () => {
            holdRateLimitReport(limited('20s'), report);
            throw looping;
        }).catch(() => undefined);

        expect(report).not.toHaveBeenCalled();
    });

    it('holds nothing outside a call that holds reports', () => {
        expect(holdRateLimitReport(limited('20s'), jest.fn())).toBe(false);
    });
});
