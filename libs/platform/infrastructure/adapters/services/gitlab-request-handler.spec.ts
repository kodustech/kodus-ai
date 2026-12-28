import {
    is429Error,
    with429Retry,
} from '@libs/core/infrastructure/http/rate-limit-retry';

import {
    GITLAB_502_MAX_DELAY_MS,
    GITLAB_502_MAX_TOTAL_WAIT_MS,
    GITLAB_DEFAULT_RETRY_AFTER_MS,
    GITLAB_MAX_RETRY_AFTER_MS,
    gitlab502DelayMs,
    gitlabRequestHandler,
    gitlabRouteOf,
    parseGitlabRetryAfterMs,
    resetGitlabCooldowns,
} from './gitlab-request-handler';
import {
    isGitlabRateLimitError,
    toGitlabRateLimitError,
} from './gitlab-rate-limit.util';

/**
 * gitbeaker's own handler answered a 429 with ten more requests in ~250ms and
 * no regard for Retry-After, which kept the gitlab.com token in 429 for the
 * whole self-hosted E2E cell. These pin the replacement: one request per 429,
 * then local failures until GitLab's wait is over.
 */

const PREFIX = 'https://gitlab.example.com/api/v4/';

function options(token = 'Bearer token-a') {
    return {
        prefixUrl: PREFIX,
        method: 'GET',
        headers: { authorization: token },
    };
}

function jsonResponse(status: number, body: unknown, headers = {}) {
    return new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json', ...headers },
    });
}

describe('gitlabRequestHandler', () => {
    const realFetch = global.fetch;
    let fetchMock: jest.Mock;

    beforeEach(() => {
        resetGitlabCooldowns();
        fetchMock = jest.fn();
        global.fetch = fetchMock as unknown as typeof fetch;
    });

    afterEach(() => {
        global.fetch = realFetch;
        jest.useRealTimers();
    });

    it('returns the parsed body on success', async () => {
        fetchMock.mockResolvedValueOnce(jsonResponse(200, { id: 7 }));

        const result = await gitlabRequestHandler('user', options());

        expect(result.status).toBe(200);
        expect(result.body).toEqual({ id: 7 });
    });

    it('sends one request on a 429 and carries the Retry-After wait', async () => {
        fetchMock.mockResolvedValue(
            jsonResponse(
                429,
                { message: 'Rate limit exceeded' },
                { 'retry-after': '44' },
            ),
        );

        const error = await gitlabRequestHandler('user', options()).catch(
            (e) => e,
        );

        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(error.retryAfterMs).toBe(44_000);
        expect(error.headers).toEqual({ 'retry-after': '44' });
        expect(is429Error(error)).toBe(true);
        expect(isGitlabRateLimitError(error)).toBe(true);
    });

    it('fails locally for the same token while the cooldown lasts', async () => {
        jest.useFakeTimers({ now: 1_000_000 });
        fetchMock.mockResolvedValueOnce(
            jsonResponse(429, {}, { 'retry-after': '30' }),
        );
        await gitlabRequestHandler('user', options()).catch(() => undefined);

        jest.setSystemTime(1_000_000 + 10_000);
        const error = await gitlabRequestHandler(
            'projects/1/merge_requests/2/notes',
            options(),
        ).catch((e) => e);

        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(error.retryAfterMs).toBe(20_000);
        expect(is429Error(error)).toBe(true);
    });

    it('goes back to the network once the cooldown is over', async () => {
        jest.useFakeTimers({ now: 1_000_000 });
        fetchMock
            .mockResolvedValueOnce(
                jsonResponse(429, {}, { 'retry-after': '30' }),
            )
            .mockResolvedValueOnce(jsonResponse(200, { ok: true }));
        await gitlabRequestHandler('user', options()).catch(() => undefined);

        jest.setSystemTime(1_000_000 + 30_001);
        const result = await gitlabRequestHandler('user', options());

        expect(fetchMock).toHaveBeenCalledTimes(2);
        expect(result.body).toEqual({ ok: true });
    });

    it('does not cool down a different token', async () => {
        fetchMock
            .mockResolvedValueOnce(
                jsonResponse(429, {}, { 'retry-after': '30' }),
            )
            .mockResolvedValueOnce(jsonResponse(200, { ok: true }));
        await gitlabRequestHandler('user', options('Bearer token-a')).catch(
            () => undefined,
        );

        const result = await gitlabRequestHandler(
            'user',
            options('Bearer token-b'),
        );

        expect(result.body).toEqual({ ok: true });
    });

    // gitlab.com caps note creation at 60/min per user. Publishing comments
    // too fast must not stop the same org's other reviews from reading.
    it('cools only the endpoint on a per-endpoint limit', async () => {
        fetchMock
            .mockResolvedValueOnce(
                jsonResponse(
                    429,
                    {
                        message:
                            'This endpoint has been requested too many times. Try again later.',
                    },
                    { 'retry-after': '30' },
                ),
            )
            .mockResolvedValueOnce(jsonResponse(200, { id: 1 }));
        const notes = 'projects/1/merge_requests/2/discussions';
        const post = { ...options(), method: 'POST' };
        await gitlabRequestHandler(notes, post).catch(() => undefined);

        const read = await gitlabRequestHandler('user', options());
        const again = await gitlabRequestHandler(notes, post).catch((e) => e);

        expect(read.body).toEqual({ id: 1 });
        expect(is429Error(again)).toBe(true);
        expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    // The note-creation quota is per user across MRs: the cooldown from one
    // MR has to cover the next one.
    it('shares an endpoint cooldown across merge requests', async () => {
        fetchMock.mockResolvedValueOnce(
            jsonResponse(
                429,
                { message: 'This endpoint has been requested too many times.' },
                { 'retry-after': '30' },
            ),
        );
        const post = { ...options(), method: 'POST' };
        await gitlabRequestHandler(
            'projects/1/merge_requests/2/discussions',
            post,
        ).catch(() => undefined);

        const other = await gitlabRequestHandler(
            'projects/group%2Frepo/merge_requests/9/discussions',
            post,
        ).catch((e) => e);

        expect(is429Error(other)).toBe(true);
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('keeps the longer wait when two 429s race', async () => {
        jest.useFakeTimers({ now: 1_000_000 });
        fetchMock
            .mockResolvedValueOnce(
                jsonResponse(429, {}, { 'retry-after': '60' }),
            )
            .mockResolvedValueOnce(
                jsonResponse(429, {}, { 'retry-after': '5' }),
            );
        await Promise.all([
            gitlabRequestHandler('user', options()).catch(() => undefined),
            gitlabRequestHandler('projects/1', options()).catch(
                () => undefined,
            ),
        ]);

        jest.setSystemTime(1_000_000 + 10_000);
        const error = await gitlabRequestHandler('user', options()).catch(
            (e) => e,
        );

        expect(error.retryAfterMs).toBe(50_000);
        expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('cools the whole token on the per-user limit', async () => {
        fetchMock.mockResolvedValueOnce(
            new Response(
                'Rate limit exceeded; see https://docs.gitlab.com/user/gitlab_com/rate_limits/ for more details',
                { status: 429, headers: { 'retry-after': '30' } },
            ),
        );
        await gitlabRequestHandler('projects/1/merge_requests/2/discussions', {
            ...options(),
            method: 'POST',
        }).catch(() => undefined);

        const read = await gitlabRequestHandler('user', options()).catch(
            (e) => e,
        );

        expect(is429Error(read)).toBe(true);
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('lets with429Retry wait the cooldown out with two requests, not forty', async () => {
        jest.useFakeTimers({ now: 1_000_000, advanceTimers: true });
        fetchMock
            .mockResolvedValueOnce(
                jsonResponse(429, {}, { 'retry-after': '2' }),
            )
            .mockResolvedValueOnce(jsonResponse(200, { ok: true }));

        const result = await with429Retry(
            () => gitlabRequestHandler('user', options()),
            { label: 'spec' },
        );

        expect(result.body).toEqual({ ok: true });
        expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    // Five minutes is past with429Retry's 30s delay cap: it gives up instead
    // of reaching GitLab again while the cooldown lasts.
    it('never reaches GitLab again inside a long cooldown', async () => {
        jest.useFakeTimers({ now: 1_000_000, advanceTimers: 1000 });
        fetchMock.mockResolvedValue(
            jsonResponse(429, {}, { 'retry-after': '300' }),
        );

        const run = with429Retry(
            () => gitlabRequestHandler('user', options()),
            { label: 'spec' },
        ).catch((e) => e);
        await jest.advanceTimersByTimeAsync(120_000);
        const error = await run;

        expect(is429Error(error)).toBe(true);
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('keeps retrying a 502 like gitbeaker did', async () => {
        fetchMock
            .mockResolvedValueOnce(jsonResponse(502, {}))
            .mockResolvedValueOnce(jsonResponse(200, { ok: true }));

        const result = await gitlabRequestHandler('user', options());

        expect(fetchMock).toHaveBeenCalledTimes(2);
        expect(result.body).toEqual({ ok: true });
    });

    // gitbeaker 43 waited `2 ** i * 0.25` ms between 502s, so all ten tries
    // hit the same outage; 44 waits 250ms doubling (or Retry-After).
    it('waits between 502 retries instead of retrying at once', async () => {
        jest.useFakeTimers({ now: 1_000_000 });
        fetchMock
            .mockResolvedValueOnce(jsonResponse(502, {}))
            .mockResolvedValueOnce(jsonResponse(502, {}))
            .mockResolvedValueOnce(jsonResponse(200, { ok: true }));

        const run = gitlabRequestHandler('user', options());
        await jest.advanceTimersByTimeAsync(249);
        expect(fetchMock).toHaveBeenCalledTimes(1);
        await jest.advanceTimersByTimeAsync(1);
        expect(fetchMock).toHaveBeenCalledTimes(2);
        await jest.advanceTimersByTimeAsync(499);
        expect(fetchMock).toHaveBeenCalledTimes(2);
        await jest.advanceTimersByTimeAsync(1);

        expect((await run).body).toEqual({ ok: true });
        expect(fetchMock).toHaveBeenCalledTimes(3);
    });

    // The exhausted 502 is retried again by with429Retry and the queue, so
    // one call must not wait long: 250+500+1000+2000+4000, then the 2250 ms
    // left of the 10 s budget, then give up.
    it('gives up on a persistent 502 once its waits reach 10 s', async () => {
        jest.useFakeTimers({ now: 1_000_000 });
        fetchMock.mockImplementation(async () => jsonResponse(502, {}));

        const run = gitlabRequestHandler('user', options()).catch((e) => e);
        await jest.advanceTimersByTimeAsync(GITLAB_502_MAX_TOTAL_WAIT_MS - 1);
        expect(fetchMock).toHaveBeenCalledTimes(6);
        await jest.advanceTimersByTimeAsync(1);
        const error = await run;

        expect(error.name).toBe('GitbeakerRetryError');
        expect(error.message).toContain('after 7 attempts');
        expect(fetchMock).toHaveBeenCalledTimes(7);
    });

    it('spends at most the 10 s budget on a long Retry-After', async () => {
        jest.useFakeTimers({ now: 1_000_000 });
        fetchMock.mockImplementation(async () =>
            jsonResponse(502, {}, { 'retry-after': '25' }),
        );

        const run = gitlabRequestHandler('user', options()).catch((e) => e);
        await jest.advanceTimersByTimeAsync(GITLAB_502_MAX_TOTAL_WAIT_MS);
        const error = await run;

        expect(error.name).toBe('GitbeakerRetryError');
        expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('derives the 502 wait from Retry-After, capped', () => {
        const none = new Headers();
        expect(gitlab502DelayMs(0, none)).toBe(250);
        expect(gitlab502DelayMs(3, none)).toBe(2_000);
        expect(gitlab502DelayMs(9, none)).toBe(GITLAB_502_MAX_DELAY_MS);
        expect(gitlab502DelayMs(0, new Headers({ 'retry-after': '5' }))).toBe(
            5_000,
        );
        expect(gitlab502DelayMs(0, new Headers({ 'retry-after': '600' }))).toBe(
            GITLAB_502_MAX_DELAY_MS,
        );
        expect(
            gitlab502DelayMs(0, new Headers({ 'retry-after': 'soon' })),
        ).toBe(250);
    });

    it('raises other failures with the response, as gitbeaker did', async () => {
        fetchMock.mockResolvedValueOnce(
            jsonResponse(404, { message: '404 Not Found' }),
        );

        const error = await gitlabRequestHandler('user', options()).catch(
            (e) => e,
        );

        expect(error.name).toBe('GitbeakerRequestError');
        expect(error.cause.response.status).toBe(404);
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('feeds the wait into the RateLimitError the queue republishes on', async () => {
        jest.useFakeTimers({ now: 1_000_000 });
        fetchMock.mockResolvedValueOnce(
            jsonResponse(429, {}, { 'retry-after': '45' }),
        );
        const error = await gitlabRequestHandler('user', options()).catch(
            (e) => e,
        );

        const rateLimitError = toGitlabRateLimitError(error);

        expect(rateLimitError.resetAt.getTime()).toBe(1_000_000 + 45_000);
    });
});

describe('parseGitlabRetryAfterMs', () => {
    const now = 1_700_000_000_000;

    it('reads seconds', () => {
        expect(
            parseGitlabRetryAfterMs(new Headers({ 'retry-after': '12' }), now),
        ).toBe(12_000);
    });

    it('reads an HTTP date', () => {
        const date = new Date(now + 20_000).toUTCString();
        expect(
            parseGitlabRetryAfterMs(new Headers({ 'retry-after': date }), now),
        ).toBe(20_000);
    });

    it('falls back to RateLimit-Reset', () => {
        const reset = String((now + 15_000) / 1000);
        expect(
            parseGitlabRetryAfterMs(
                new Headers({ 'ratelimit-reset': reset }),
                now,
            ),
        ).toBe(15_000);
    });

    it('defaults to a minute without headers', () => {
        expect(parseGitlabRetryAfterMs(new Headers(), now)).toBe(
            GITLAB_DEFAULT_RETRY_AFTER_MS,
        );
    });

    it('caps an hour-long wait', () => {
        expect(
            parseGitlabRetryAfterMs(
                new Headers({ 'retry-after': '3600' }),
                now,
            ),
        ).toBe(GITLAB_MAX_RETRY_AFTER_MS);
    });
});

describe('gitlabRouteOf', () => {
    it('collapses ids and encoded project paths into the route', () => {
        expect(
            gitlabRouteOf(
                '/api/v4/projects/82279235/merge_requests/1287/notes',
            ),
        ).toBe('/api/v4/projects/:id/merge_requests/:id/notes');
        expect(
            gitlabRouteOf(
                '/api/v4/projects/group%2Fsub%2Frepo/merge_requests/3/discussions',
            ),
        ).toBe('/api/v4/projects/:id/merge_requests/:id/discussions');
        expect(gitlabRouteOf('/api/v4/user')).toBe('/api/v4/user');
    });
});
