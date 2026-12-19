import { createHash } from 'node:crypto';

import { integrationDispatcher } from '@libs/llm/gateway-address-guard';
import {
    createRequesterFn,
    getMatchingRateLimiter,
    GitbeakerRequestError,
    GitbeakerRetryError,
    GitbeakerTimeoutError,
    type FormattedResponse,
    type RateLimiters,
    type RequestHandlerFn,
} from '@gitbeaker/requester-utils';

import { createLogger } from '@libs/core/log/logger';

const logger = createLogger('gitlab-request-handler');

/**
 * Request handler for `@gitbeaker/rest` that treats a 429 as "stop pushing".
 *
 * gitbeaker's own handler retries a 429 ten times with `delay(2 ** i * 0.25)`
 * in milliseconds, so it sends eleven requests in ~250ms, ignores
 * `Retry-After` and then drops the response. On gitlab.com that keeps the
 * account's quota pinned: on 2026-10-28 the self-hosted E2E cell answered
 * every call with 429 for 12 minutes straight after onboarding, and the
 * review it was there to test was skipped as rate-limited.
 *
 * Here a 429 is not retried. It starts a cooldown for as long as GitLab asks,
 * and calls under it fail locally until it ends, so the callers that do retry
 * (`with429Retry`, the RabbitMQ republish) wait it out without spending more
 * of the quota. The error keeps the wait, so those callers sleep for exactly
 * that long.
 *
 * The cooldown covers what the 429 covered. GitLab's per-user limit ("Rate
 * limit exceeded") refuses every endpoint, so it cools the whole token. Its
 * per-endpoint limits ("This endpoint has been requested too many times",
 * e.g. 60 note creations a minute on gitlab.com) refuse only that call, so
 * they cool only that method and path: publishing comments too fast must not
 * stop the same org's other reviews from reading.
 *
 * A 502 is retried with gitbeaker 44's backoff: `Retry-After` when GitLab
 * sends one, else 250ms doubling per attempt (43.x waited `2 ** i * 0.25` ms,
 * so its ten tries all landed inside the same outage). The waits of one call
 * add up to at most `GITLAB_502_MAX_TOTAL_WAIT_MS`: the exhausted 502 is still
 * a `GitbeakerRetryError`, which `with429Retry` and the queue retry again, so
 * a longer wait here multiplies (92 s per call ran up to 4 times per wrapper,
 * holding a worker slot for minutes on one host's outage).
 */

/** Used when a 429 carries no `Retry-After`: GitLab's limits are per minute. */
export const GITLAB_DEFAULT_RETRY_AFTER_MS = 60_000;

/**
 * Longest cooldown we accept from a header. Past it we probe again: one
 * request every few minutes costs nothing, a wrong header costs an hour.
 */
export const GITLAB_MAX_RETRY_AFTER_MS = 5 * 60_000;

const RETRY_502_ATTEMPTS = 10;

/** Longest single wait between 502 retries (gitbeaker 44 has no cap). */
export const GITLAB_502_MAX_DELAY_MS = 30_000;

/** Longest total wait between the 502 retries of one call. */
export const GITLAB_502_MAX_TOTAL_WAIT_MS = 10_000;

/** `Retry-After` in ms (delta seconds or an HTTP date), unclamped; `null`
 *  when the header is missing or unreadable. */
function retryAfterHeaderMs(headers: Headers, now: number): number | null {
    const retryAfter = headers.get('retry-after')?.trim();
    if (!retryAfter) return null;
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
    const date = Date.parse(retryAfter);
    return Number.isFinite(date) ? date - now : null;
}

/** Wait before 502 retry `attempt` (0-based); exported for the spec. */
export function gitlab502DelayMs(attempt: number, headers: Headers): number {
    const wait = Math.max(
        0,
        retryAfterHeaderMs(headers, Date.now()) ?? 2 ** attempt * 250,
    );
    return Math.min(wait, GITLAB_502_MAX_DELAY_MS);
}

// Token fingerprint (+ host), or that plus method and path, -> epoch ms until
// which it is cooling down.
const cooldowns = new Map<string, number>();

const ENDPOINT_LIMIT_BODY = /requested too many times/i;

export class GitlabRateLimitedError extends GitbeakerRetryError {
    readonly status = 429;
    readonly retryAfterMs: number;
    /** Same shape `with429Retry` reads `Retry-After` from. */
    readonly headers: Record<string, string>;

    constructor(retryAfterMs: number, origin: string, fromCooldown: boolean) {
        const seconds = Math.ceil(retryAfterMs / 1000);
        super(
            fromCooldown
                ? `GitLab rate limit (HTTP 429) still cooling down on ${origin}; retry after ${seconds}s`
                : `GitLab answered HTTP 429 on ${origin}; retry after ${seconds}s`,
        );
        // Keep the name gitbeaker used, so `isGitlabRateLimitError` and
        // `is429Error` keep recognising it.
        this.name = 'GitbeakerRetryError';
        this.retryAfterMs = retryAfterMs;
        this.headers = { 'retry-after': String(seconds) };
    }
}

export function resetGitlabCooldowns(): void {
    cooldowns.clear();
}

export function parseGitlabRetryAfterMs(
    headers: Headers,
    now: number = Date.now(),
): number {
    const retryAfter = retryAfterHeaderMs(headers, now);
    if (retryAfter !== null) return clampRetryAfter(retryAfter);
    // RateLimit-Reset is the epoch second the window resets.
    const reset = Number(headers.get('ratelimit-reset'));
    if (Number.isFinite(reset) && reset > 0) {
        return clampRetryAfter(reset * 1000 - now);
    }
    return GITLAB_DEFAULT_RETRY_AFTER_MS;
}

function clampRetryAfter(ms: number): number {
    return Math.min(Math.max(ms, 1_000), GITLAB_MAX_RETRY_AFTER_MS);
}

/**
 * The route, not the resource: GitLab's per-endpoint quotas (note creation,
 * single-project reads) are per user across every project and MR, so
 * `projects/1/merge_requests/2/discussions` and `.../3/discussions` share one.
 * Numeric ids and the URL-encoded `group%2Fproject` form both collapse.
 */
export function gitlabRouteOf(pathname: string): string {
    return pathname
        .split('/')
        .map((segment) =>
            /^\d+$/.test(segment) || segment.includes('%2F') ? ':id' : segment,
        )
        .join('/');
}

function startCooldown(key: string, retryAfterMs: number): void {
    const now = Date.now();
    // Drop what has expired so routes that are never requested again do not
    // pile up in a long-running worker.
    for (const [existing, until] of cooldowns) {
        if (until <= now) cooldowns.delete(existing);
    }
    // Two 429s racing for the same key: keep the longer wait GitLab asked for.
    cooldowns.set(key, Math.max(cooldowns.get(key) ?? 0, now + retryAfterMs));
}

function remainingCooldownMs(...keys: string[]): number {
    const now = Date.now();
    let remaining = 0;
    for (const key of keys) {
        const until = cooldowns.get(key);
        if (until === undefined) continue;
        if (until <= now) {
            cooldowns.delete(key);
            continue;
        }
        remaining = Math.max(remaining, until - now);
    }
    return remaining;
}

function cooldownKey(origin: string, headers: unknown): string {
    const h = (headers ?? {}) as Record<string, unknown>;
    const credential = String(
        h.authorization ?? h['private-token'] ?? h['job-token'] ?? '',
    );
    const fingerprint = createHash('sha256')
        .update(credential)
        .digest('hex')
        .slice(0, 16);
    return `${origin}|${fingerprint}`;
}

async function processBody(response: Response) {
    const contentType = (response.headers.get('content-type') || '')
        .split(';')[0]
        .trim();
    if (contentType === 'application/json') {
        return response.json().then((v) => v || {});
    }
    if (contentType.startsWith('text/')) {
        return response.text().then((t) => t || '');
    }
    return response.blob();
}

async function parseResponse(
    response: Response,
    asStream = false,
): Promise<FormattedResponse> {
    const { status, headers: rawHeaders } = response;
    const headers = Object.fromEntries(rawHeaders.entries());
    const body = asStream
        ? response.body
        : status === 204
          ? null
          : await processBody(response);
    return { body, headers, status } as FormattedResponse;
}

async function throwFailedRequestError(
    request: Request,
    response: Response,
): Promise<never> {
    const content = await response.text();
    const contentType = response.headers.get('Content-Type');
    let description: string;
    if (contentType?.includes('application/json')) {
        const output = JSON.parse(content);
        const contentProperty = output?.error || output?.message || '';
        description =
            typeof contentProperty === 'string'
                ? contentProperty
                : JSON.stringify(contentProperty);
    } else {
        description = content;
    }
    throw new GitbeakerRequestError(description, {
        cause: { description, request, response },
    });
}

function delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

export const gitlabRequestHandler: RequestHandlerFn = async (
    endpoint,
    options,
) => {
    const {
        rateLimiters,
        agent,
        asStream,
        prefixUrl,
        searchParams,
        method,
        ...opts
    } = (options || {}) as Record<string, any>;
    const rateLimit = getMatchingRateLimiter(
        endpoint,
        rateLimiters as RateLimiters,
        method,
    );

    let baseUrl: string | undefined;
    if (prefixUrl) {
        baseUrl = prefixUrl.endsWith('/') ? prefixUrl : `${prefixUrl}/`;
    }
    const url = new URL(endpoint, baseUrl);
    url.search = searchParams || '';
    const mode = endpoint.includes('repository/archive')
        ? 'same-origin'
        : undefined;
    const tokenKey = cooldownKey(url.origin, opts.headers);
    const endpointKey = `${tokenKey}|${method} ${gitlabRouteOf(url.pathname)}`;

    let waited502Ms = 0;
    // Ends by returning, or by throwing once the attempts or the wait budget
    // run out.
    for (let i = 0; ; i += 1) {
        const request = new Request(url, { ...opts, method, mode });
        await rateLimit();
        // Checked after the limiter: a call queued there can wake up after
        // another one already got the 429.
        const remaining = remainingCooldownMs(tokenKey, endpointKey);
        if (remaining > 0) {
            throw new GitlabRateLimitedError(remaining, url.origin, true);
        }
        const response =
            await // Self-managed hosts are the org's: every connection is judged by
            // what the host resolves to then (gateway-address-guard.ts).
            fetch(request, {
                dispatcher: agent ?? integrationDispatcher('Git server'),
            } as RequestInit).catch((e) => {
                if (e.name === 'TimeoutError' || e.name === 'AbortError') {
                    throw new GitbeakerTimeoutError(
                        'Query timeout was reached',
                    );
                }
                throw e;
            });

        if (response.ok) return parseResponse(response, asStream);

        if (response.status === 429) {
            const retryAfterMs = parseGitlabRetryAfterMs(response.headers);
            const body = await response.text().catch(() => '');
            const endpointOnly = ENDPOINT_LIMIT_BODY.test(body);
            startCooldown(endpointOnly ? endpointKey : tokenKey, retryAfterMs);
            logger.warn({
                message: `GitLab 429 on ${method} ${url.pathname}; cooling ${endpointOnly ? 'this endpoint' : 'the token'} down for ${retryAfterMs}ms`,
                context: 'gitlabRequestHandler',
                metadata: {
                    origin: url.origin,
                    retryAfterMs,
                    scope: endpointOnly ? 'endpoint' : 'token',
                    rateLimitLimit: response.headers.get('ratelimit-limit'),
                    rateLimitObserved:
                        response.headers.get('ratelimit-observed'),
                    rateLimitRemaining: response.headers.get(
                        'ratelimit-remaining',
                    ),
                    rateLimitName: response.headers.get('ratelimit-name'),
                },
            });
            throw new GitlabRateLimitedError(retryAfterMs, url.origin, false);
        }

        if (response.status !== 502) {
            await throwFailedRequestError(request, response);
        }
        // Release the connection before asking again, without waiting on it:
        // a cancel that never settles must not hold the retry.
        void response.body?.cancel().catch(() => undefined);
        const wait = Math.min(
            gitlab502DelayMs(i, response.headers),
            GITLAB_502_MAX_TOTAL_WAIT_MS - waited502Ms,
        );
        if (i === RETRY_502_ATTEMPTS - 1 || wait <= 0) {
            throw new GitbeakerRetryError(
                `Could not successfully complete this request after ${i + 1} attempts, last status code: 502. Verify the status of the endpoint.`,
            );
        }
        await delay(wait);
        waited502Ms += wait;
    }
};

export const gitlabRequesterFn = createRequesterFn(
    (_, requestOptions) => Promise.resolve(requestOptions),
    gitlabRequestHandler,
);
