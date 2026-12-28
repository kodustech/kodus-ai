import { SimpleLogger } from '@libs/core/log/logger';
import {
    BadRequestException,
    HttpException,
    ServiceUnavailableException,
} from '@nestjs/common';

import { gitServerRefusal } from './git-server-url.guard';

/**
 * Network failures a user fixes by correcting the host URL. octokit reports
 * them as a RequestError with status 500 and the system error further down
 * the cause chain, so these are looked for before the status.
 */
const UNREACHABLE_HOST_CODES = new Set([
    'ENOTFOUND',
    'ECONNREFUSED',
    'EHOSTUNREACH',
    'CERT_HAS_EXPIRED',
    'DEPTH_ZERO_SELF_SIGNED_CERT',
    'SELF_SIGNED_CERT_IN_CHAIN',
    'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
    'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
    'ERR_TLS_CERT_ALTNAME_INVALID',
]);

/**
 * Network failures that pass: a slow or flaky host, or our own egress. Not
 * the user's URL to fix, and an outage must show up as an error. The
 * `UND_ERR_*` codes are fetch's (undici), under octokit's RequestError.
 */
const TRANSIENT_NETWORK_CODES = new Set([
    'ETIMEDOUT',
    'ECONNRESET',
    'ECONNABORTED',
    'EAI_AGAIN',
    'ENETUNREACH',
    'UND_ERR_SOCKET',
    'UND_ERR_CONNECT_TIMEOUT',
    'UND_ERR_HEADERS_TIMEOUT',
    'UND_ERR_BODY_TIMEOUT',
]);

const MAX_CAUSE_DEPTH = 5;

type Headers = { get?: (name: string) => unknown } & Record<string, unknown>;

type RequestLike = { method?: unknown; url?: unknown };

type ErrorLike = {
    code?: unknown;
    status?: unknown;
    message?: unknown;
    headers?: Headers;
    request?: RequestLike;
    config?: RequestLike & { baseURL?: unknown };
    response?: { status?: unknown; headers?: Headers };
    cause?: unknown;
};

/** The error and its causes, stopping at a loop or at MAX_CAUSE_DEPTH. */
export function causeChain(err: unknown): ErrorLike[] {
    const chain: ErrorLike[] = [];
    let current: unknown = err;
    while (
        current &&
        typeof current === 'object' &&
        chain.length < MAX_CAUSE_DEPTH &&
        !chain.includes(current as ErrorLike)
    ) {
        chain.push(current as ErrorLike);
        current = (current as ErrorLike).cause;
    }
    return chain;
}

/**
 * A network code counts only when an HTTP client reported it (octokit and
 * bitbucket set `request`, axios `config` and `request`): the same code from
 * a database driver is our infrastructure failing, not the git host.
 */
function networkCode(
    chain: ErrorLike[],
    codes: Set<string>,
): string | undefined {
    if (
        !chain.some(
            (link) => link.request !== undefined || link.config !== undefined,
        )
    ) {
        return undefined;
    }
    for (const link of chain) {
        if (typeof link.code === 'string' && codes.has(link.code)) {
            return link.code;
        }
    }
    return undefined;
}

/**
 * The first host response in the chain: octokit and bitbucket set `status`
 * with the `request`, axios `response.status`, gitbeaker a cause with
 * `response.status`. A link with neither `request` nor `response`, or a Nest
 * exception (it keeps its own `status` and `response`), is not the host's
 * answer.
 */
export function hostAnswer(
    chain: ErrorLike[],
): { status: number; link: ErrorLike } | undefined {
    for (const link of chain) {
        if (link instanceof HttpException) {
            continue;
        }
        if (link.request === undefined && link.response === undefined) {
            continue;
        }
        for (const status of [link.status, link.response?.status]) {
            if (typeof status === 'number') {
                return { status, link };
            }
        }
    }
    return undefined;
}

/** Whether a headers collection, plain or fetch's, holds any header. */
function hasHeaders(headers: Headers | undefined): boolean {
    if (!headers) {
        return false;
    }
    if (typeof (headers as unknown as globalThis.Headers).keys === 'function') {
        return !(headers as unknown as globalThis.Headers).keys().next().done;
    }
    return Object.keys(headers).length > 0;
}

/**
 * octokit and the Bitbucket Cloud client report a request the host never
 * answered (a dropped connection, a fetch failure) as a 500 with the request
 * and no response; Bitbucket's keeps only the message of the network error.
 * A host's own 500 comes with what it answered: octokit's `response`,
 * Bitbucket's `headers`.
 */
function isUnanswered(link: ErrorLike): boolean {
    return (
        link.status === 500 &&
        link.request !== undefined &&
        link.response === undefined &&
        !hasHeaders(link.headers)
    );
}

/** A header's value, or undefined when absent (fetch's `get` answers null). */
function header(headers: Headers | undefined, name: string): unknown {
    if (!headers) {
        return undefined;
    }
    const value =
        typeof headers.get === 'function' ? headers.get(name) : headers[name];
    return value ?? undefined;
}

/**
 * GitHub answers a spent rate limit with 403, not 429: `x-ratelimit-remaining:
 * 0` for the primary limit, `retry-after` for the secondary one.
 */
export function isRateLimited(status: number, link: ErrorLike): boolean {
    if (status === 429) {
        return true;
    }
    if (status !== 403) {
        return false;
    }
    for (const headers of [link.response?.headers, link.headers]) {
        if (
            String(header(headers, 'x-ratelimit-remaining')) === '0' ||
            header(headers, 'retry-after') !== undefined
        ) {
            return true;
        }
    }
    return typeof link.message === 'string' && /rate limit/i.test(link.message);
}

function refusalMessage(provider: string, status: number): string | undefined {
    switch (status) {
        case 401:
            return `${provider} did not accept the credentials (401). Check the token and try again.`;
        case 403:
            return `${provider} refused access with these credentials (403). Check the token's scopes or the app's permissions.`;
        case 404:
            return `${provider} could not find what the connection points at (404). Check the host, the organization and the installation.`;
        default:
            return undefined;
    }
}

/**
 * What a failed integration link throws to the client. A refusal already
 * worded for the user passes through; a host refusing the credentials or
 * unreachable, or an address Kodus refuses to connect to, becomes a worded
 * 400; a rate limit or a transient network
 * failure a worded 503; anything else is returned as is, for the exception
 * filter to answer 500, report and log with its stack, instead of a 400
 * carrying its raw message.
 *
 * `kodusCredentials`: the link authenticates with credentials Kodus holds
 * (the GitHub App), so a 401 is a fault on our side, not the user's to fix.
 */
export function toIntegrationLinkError(
    err: unknown,
    provider: string,
    options: { kodusCredentials?: boolean } = {},
): unknown {
    if (err instanceof HttpException) {
        return err;
    }

    // Kodus refusing the host's address as it connects: the org's URL, worded.
    const addressRefusal = gitServerRefusal(err);
    if (addressRefusal) {
        return addressRefusal;
    }

    const chain = causeChain(err);
    if (chain.length === 0) {
        return err;
    }

    const unreachable = networkCode(chain, UNREACHABLE_HOST_CODES);
    if (unreachable) {
        return new BadRequestException(
            `Kodus could not reach the ${provider} host (${unreachable}). Check the URL and that the host is reachable from Kodus.`,
            { cause: err },
        );
    }

    const transient = networkCode(chain, TRANSIENT_NETWORK_CODES);
    if (transient) {
        return new ServiceUnavailableException(
            `Kodus could not reach the ${provider} host (${transient}). Try again in a few minutes, and check that the host accepts connections from Kodus.`,
            { cause: err },
        );
    }

    const answer = hostAnswer(chain);
    if (!answer) {
        return err;
    }
    if (isUnanswered(answer.link)) {
        return new ServiceUnavailableException(
            `Kodus could not reach the ${provider} host. Try again in a few minutes, and check that the host accepts connections from Kodus.`,
            { cause: err },
        );
    }
    if (isRateLimited(answer.status, answer.link)) {
        return new ServiceUnavailableException(
            `${provider} is rate-limiting Kodus (${answer.status}). Try again in a few minutes.`,
            { cause: err },
        );
    }
    if (answer.status === 401 && options.kodusCredentials) {
        return err;
    }
    const message = refusalMessage(provider, answer.status);
    return message ? new BadRequestException(message, { cause: err }) : err;
}

/** A refusal worded for the user (4xx), as opposed to a fault on our side. */
export function isIntegrationLinkRefusal(err: unknown): err is HttpException {
    return err instanceof HttpException && err.getStatus() < 500;
}

/**
 * The host error behind an answer this module mapped (kept as `cause`), or
 * undefined for an answer our own code raised. The logger keeps an error's
 * own fields, never its cause, so the cause is what gets logged.
 */
export function hostErrorBehind(linkError: unknown): Error | undefined {
    return linkError instanceof HttpException &&
        linkError.cause instanceof Error
        ? linkError.cause
        : undefined;
}

const ABSOLUTE_URL = /^([a-z][a-z\d+\-.]*:)?\/\//i;

/** axios's join of `baseURL` and a relative `url`. */
function joinUrl(baseURL: unknown, url: string): string {
    if (typeof baseURL !== 'string' || !baseURL || ABSOLUTE_URL.test(url)) {
        return url;
    }
    return `${baseURL.replace(/\/+$/, '')}/${url.replace(/^\/+/, '')}`;
}

/** A URL without credentials, query or fragment: those can carry secrets. */
function bareUrl(url: string): string {
    try {
        const parsed = new URL(url);
        return `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
    } catch {
        // No scheme: protocol-relative ("//user:pw@host/path") or a bare path.
        const path = url.split(/[?#]/, 1)[0];
        return path.startsWith('//')
            ? `//${path.slice(2).replace(/^[^/]*@/, '')}`
            : path;
    }
}

/**
 * The request the HTTP client sent, as "METHOD url": axios keeps it on
 * `config`, octokit and the Bitbucket client on `request`, a fetch client
 * (gitbeaker) on its cause's `request`.
 */
function hostRequest(chain: ErrorLike[]): string | undefined {
    for (const link of chain) {
        if (link instanceof HttpException) {
            continue;
        }
        const sent =
            typeof link.config?.url === 'string'
                ? {
                      method: link.config.method,
                      url: joinUrl(link.config.baseURL, link.config.url),
                  }
                : typeof link.request?.url === 'string'
                  ? { method: link.request.method, url: link.request.url }
                  : undefined;
        if (sent) {
            const method =
                typeof sent.method === 'string'
                    ? `${sent.method.toUpperCase()} `
                    : '';
            return `${method}${bareUrl(sent.url as string)}`;
        }
    }
    return undefined;
}

/** When a rate limit lifts, from the answer's headers. */
function rateLimitDetails(link: ErrorLike): Record<string, string> {
    const details: Record<string, string> = {};
    for (const headers of [link.response?.headers, link.headers]) {
        const retryAfter = header(headers, 'retry-after');
        if (retryAfter !== undefined && details.retryAfter === undefined) {
            details.retryAfter = String(retryAfter).slice(0, 64);
        }
        const reset =
            header(headers, 'x-ratelimit-reset') ??
            header(headers, 'ratelimit-reset');
        // A date out of range throws on toISOString, and this runs while
        // logging a failure: an unreadable header is left out instead.
        const resetAt = new Date(Number(reset) * 1000);
        if (
            reset !== undefined &&
            details.rateLimitReset === undefined &&
            !Number.isNaN(resetAt.getTime())
        ) {
            details.rateLimitReset = resetAt.toISOString();
        }
    }
    return details;
}

/**
 * What the host answered, as named log fields: the stored log record keeps
 * only an error's name, message and stack. Never headers or body beyond the
 * rate-limit timing.
 */
function hostDetails(err: unknown): Record<string, unknown> {
    const chain = causeChain(err);
    const details: Record<string, unknown> = {};
    const code =
        networkCode(chain, UNREACHABLE_HOST_CODES) ??
        networkCode(chain, TRANSIENT_NETWORK_CODES);
    if (code) {
        details.networkCode = code;
    }
    const answer = code ? undefined : hostAnswer(chain);
    if (answer && !isUnanswered(answer.link)) {
        details.hostStatus = answer.status;
    }
    const request = hostRequest(chain);
    if (request) {
        details.hostRequest = request;
    }
    if (answer && isRateLimited(answer.status, answer.link)) {
        Object.assign(details, rateLimitDetails(answer.link));
    }
    return details;
}

/**
 * One log per failed link: a refusal as a warning with the reason the user
 * sees, a fault as an error, each with what the host said when there was a
 * host error behind it. A token link's own catch may have mapped the error
 * already, so `err` can be the answer itself. `metadata` must carry named
 * fields only: link params hold tokens.
 */
export function logIntegrationLinkFailure(
    logger: Pick<SimpleLogger, 'warn' | 'error'>,
    params: {
        provider: string;
        context: string;
        err: Error;
        linkError: unknown;
        metadata: Record<string, unknown>;
    },
): void {
    const { provider, context, err, linkError, metadata } = params;
    const hostError = hostErrorBehind(linkError);
    const details = hostDetails(hostError ?? err);
    if (isIntegrationLinkRefusal(linkError)) {
        logger.warn({
            message: `${provider} integration refused`,
            context,
            ...(hostError && { error: hostError }),
            metadata: { ...metadata, ...details, reason: linkError.message },
        });
        return;
    }
    logger.error({
        message: `Failed to create ${provider} integration`,
        context,
        error: hostError ?? err,
        metadata: { ...metadata, ...details },
    });
}
