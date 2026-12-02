import type { Server } from 'http';

/**
 * Idle timeout of the AWS load balancer in front of the API and webhooks, in
 * prod and QA (`idle_timeout.timeout_seconds` = 3600, read with
 * `aws elbv2 describe-load-balancer-attributes`, Dec 2026).
 */
export const LOAD_BALANCER_IDLE_TIMEOUT_MS = 3_600_000;

/**
 * How long the HTTP server keeps an idle keep-alive connection open.
 *
 * Node closes an idle connection after 5 s by default, while the load balancer
 * reuses it for up to an hour. When the server closes a connection just as the
 * load balancer sends the next request on it, the load balancer answers 502
 * without the request reaching the app (access logs: target status `-`,
 * response processing time -1). On 01/12/2026 that was 24 requests in prod,
 * 19 of them provider webhooks, which GitHub does not redeliver. The server
 * must keep idle connections open longer than the load balancer does, so the
 * load balancer is always the side that closes them.
 *
 * Behind a proxy with a shorter idle timeout (nginx keeps 60 s by default)
 * the proxy still closes first, which is the side that must.
 */
export const DEFAULT_KEEP_ALIVE_TIMEOUT_MS =
    LOAD_BALANCER_IDLE_TIMEOUT_MS + 5_000;

/**
 * Applies the keep-alive timeout to the HTTP server of an app. Call it before
 * `app.listen()`.
 *
 * `headersTimeout` and `requestTimeout` stay at Node's defaults: since Node 18
 * they time a request from its first byte, not the idle time before it, so a
 * long keep-alive does not need a longer headers timeout (and Node rejects a
 * headers timeout above the request timeout).
 */
export function applyServerKeepAlive(
    server: Pick<Server, 'keepAliveTimeout'>,
    timeoutMs: number = DEFAULT_KEEP_ALIVE_TIMEOUT_MS,
): void {
    server.keepAliveTimeout = timeoutMs;
}
