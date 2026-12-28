import "server-only";

import { getToken } from "next-auth/jwt";
import { NextRequest, NextResponse } from "next/server";
import { authSecret } from "src/core/config/auth-secret";

/**
 * Shared factory for the browser -> internal service proxy routes
 * introduced by the web-runtime-config-migration. All three proxies
 * (`/api/proxy/api`, `/api/proxy/mcp`, `/api/proxy/billing`) used to
 * duplicate the same forwarding logic; now they share this factory.
 *
 * Responsibilities:
 *  - Strip the incoming Host header so the upstream sees its own vhost.
 *  - Forward cookies, content-type, X-Forwarded-* intact.
 *  - Optionally inject an Authorization Bearer token (MCP case).
 *  - Block paths that must never be reachable from the browser
 *    (admin/metrics/internal routes) — applied BEFORE the upstream
 *    request so the backend never even sees them.
 *  - Rate-limit each signed-in user, and each address for everyone
 *    else, to protect the backend from one caller's volume.
 *  - Strip upstream Content-Encoding / Content-Length / Transfer-Encoding
 *    headers because undici auto-decompresses and the browser would
 *    otherwise reject with ERR_CONTENT_DECODING_FAILED.
 *  - Forward 3xx redirects to the browser instead of letting Node's
 *    fetch follow them server-side (which broke the SAML SSO
 *    initiation: the API issued a 302 to the IdP and the proxy
 *    silently fetched the IdP page). Internal-hostname Location
 *    headers are rewritten to a same-origin path on this proxy so the
 *    internal hostname never escapes the server.
 */

export type ProxyHandlerOptions = {
    /** Resolve the upstream URL from the remaining path + query string. */
    resolveUpstream: (upstreamPath: string, search: string) => string;
    /**
     * Same-origin path where this proxy is mounted, e.g.
     * "/api/proxy/api". Used to rewrite upstream Location headers that
     * point back at the internal hostname so the browser never sees it.
     * No trailing slash.
     */
    proxyMountPath: string;
    /**
     * Optional Bearer token resolver. Return value semantics:
     *   - string  → set `Authorization: Bearer <token>` (overrides any
     *               header the browser sent).
     *   - null    → delete the Authorization header before forwarding.
     *   - undefined → leave whatever the browser sent untouched. Useful
     *               for the /api proxy where regular fetches set their
     *               own bearer and only EventSource needs server-side
     *               injection.
     */
    resolveBearerToken?: (
        req: NextRequest,
    ) => Promise<string | null | undefined>;
    /**
     * Deny a request when the joined path matches any of these prefixes
     * (case-insensitive). Matches are done against the upstream path
     * starting with "/" — e.g. ["/admin", "/metrics/raw"].
     * Returns 404 (not 403) so attackers can't probe for existence.
     */
    denyPathPrefixes?: string[];
    /**
     * Runs after the path and rate checks, before the upstream fetch, with
     * the body already read as text. Return a NextResponse to answer the
     * browser instead of forwarding (an auth or tenant refusal), or headers
     * to add to the upstream request (a signature over exactly what is
     * forwarded). Setting it buffers the body, so only use it on small JSON
     * proxies, never on streams.
     */
    guard?: (request: {
        req: NextRequest;
        method: string;
        upstreamPath: string;
        search: string;
        rawBody: string;
    }) => Promise<NextResponse | Record<string, string>>;
};

function isJson(text: string): boolean {
    try {
        JSON.parse(text);
        return true;
    } catch {
        return false;
    }
}

/** Most a guarded proxy reads into memory before refusing (413). */
export const GUARD_BODY_LIMIT_BYTES = 256 * 1024;

/**
 * The request body as text, or null once it passes GUARD_BODY_LIMIT_BYTES:
 * refused up front on a declared Content-Length, and while streaming
 * otherwise, so a chunked body without a length cannot grow past it.
 */
async function readGuardedBody(req: NextRequest): Promise<string | null> {
    const declared = Number(req.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > GUARD_BODY_LIMIT_BYTES) {
        return null;
    }
    const stream = req.body as ReadableStream<Uint8Array> | null;
    if (!stream || typeof stream.getReader !== "function") {
        const text = await req.text();
        return new TextEncoder().encode(text).byteLength >
            GUARD_BODY_LIMIT_BYTES
            ? null
            : text;
    }
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    let size = 0;
    let text = "";
    for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > GUARD_BODY_LIMIT_BYTES) {
            await reader.cancel();
            return null;
        }
        text += decoder.decode(value, { stream: true });
    }
    return text + decoder.decode();
}

/**
 * Small in-process sliding-window limiter. Resets every window. Good
 * enough for single-instance selfhosted; a distributed deploy should
 * swap this for Redis/Memcached. A request counts against the user of its
 * session when it carries a session cookie this app issued, and against the
 * address it came from otherwise (see rateLimitKey).
 */
const RATE_LIMIT = { maxPerWindow: 120, windowMs: 10_000 } as const;
const rateBuckets = new Map<string, { count: number; resetAt: number }>();

/** The two names Auth.js gives the session cookie: over https, and not. */
const SESSION_COOKIE_IS_SECURE = [true, false] as const;

/**
 * The user of the session cookie, or null when the request has none that
 * this app issued. The cookie is decrypted with the app's secret (whole, or
 * joined from its `.0`, `.1`, ... parts), so a value the caller made up
 * names nobody. Nothing else is done with the session here: no callback
 * runs and no token is renewed.
 */
async function sessionUserId(req: NextRequest): Promise<string | null> {
    const cookie = req.headers.get("cookie");
    if (!cookie || !authSecret || !cookie.includes("authjs.session-token")) {
        return null;
    }
    // Only the cookie is handed over: getToken would otherwise also accept
    // a session token sent as a bearer.
    const headers = new Headers({ cookie });
    for (const secureCookie of SESSION_COOKIE_IS_SECURE) {
        try {
            const token = await getToken({
                req: { headers },
                secret: authSecret,
                secureCookie,
            });
            const userId = token?.userId ?? token?.sub;
            if (typeof userId === "string" && userId) return userId;
        } catch {
            // Unreadable: treated as no session.
        }
    }
    return null;
}

/** Longest address kept in a key; an IPv6 address is 45 characters. */
const MAX_ADDRESS_LENGTH = 64;

/**
 * The address the request reached the nearest proxy from: the last
 * X-Forwarded-For entry. A proxy appends the address it saw, so the entries
 * before the last are whatever the caller sent. With no proxy in front,
 * Next sets the header to the socket address unless the caller sent one.
 */
function clientAddress(req: NextRequest): string {
    const forwarded = req.headers.get("x-forwarded-for") ?? "";
    const last = forwarded.split(",").pop()?.trim();
    return last ? last.slice(0, MAX_ADDRESS_LENGTH) : "unknown";
}

type RateLimitKey = {
    key: string;
    /** The key cannot be made up by the caller, so it is never pooled. */
    ownBucket: boolean;
};

/**
 * What a request counts against. A session this app issued counts against
 * its user, across tabs, devices and re-issued cookies. Every other request,
 * whatever cookie it carries, counts against the address it came from: a
 * new cookie value per request buys no new bucket.
 */
async function rateLimitKey(req: NextRequest): Promise<RateLimitKey> {
    const userId = await sessionUserId(req);
    if (userId) return { key: `user:${userId}`, ownBucket: true };
    return { key: `ip:${clientAddress(req)}`, ownBucket: false };
}

/**
 * Keys the limiter remembers at once. An address key comes from the
 * request, so the number of them is the caller's to choose: past this many
 * live keys a new address counts in one shared bucket instead of getting
 * its own. A signed-in user always keeps a bucket of their own, so what
 * other callers send never counts against them.
 */
const MAX_RATE_BUCKETS = 50_000;
const SHARED_RATE_BUCKET = "shared";

/**
 * No bucket's window ends before this, so a scan earlier than it frees
 * nothing. Every bucket written lowers it, so it never passes a live one.
 */
let earliestRateReset = Number.POSITIVE_INFINITY;

/** Drops the buckets whose window is over. */
function pruneRateBuckets(now: number): void {
    if (now < earliestRateReset) return;
    let earliest = Number.POSITIVE_INFINITY;
    for (const [key, bucket] of rateBuckets) {
        if (bucket.resetAt <= now) rateBuckets.delete(key);
        else if (bucket.resetAt < earliest) earliest = bucket.resetAt;
    }
    earliestRateReset = earliest;
}

function isRateLimited(
    key: string,
    now = Date.now(),
    ownBucket = false,
): boolean {
    let bucket = rateBuckets.get(key);
    if (!bucket && rateBuckets.size >= MAX_RATE_BUCKETS) {
        pruneRateBuckets(now);
        if (!ownBucket && rateBuckets.size >= MAX_RATE_BUCKETS) {
            key = SHARED_RATE_BUCKET;
            bucket = rateBuckets.get(key);
        }
    }
    if (!bucket || bucket.resetAt <= now) {
        const resetAt = now + RATE_LIMIT.windowMs;
        rateBuckets.set(key, { count: 1, resetAt });
        if (resetAt < earliestRateReset) earliestRateReset = resetAt;
        return false;
    }
    bucket.count += 1;
    if (bucket.count > RATE_LIMIT.maxPerWindow) return true;
    return false;
}

/** Decoding passes before a value that keeps changing is refused. */
const MAX_DECODE_PASSES = 4;

/**
 * Percent-decodes until the value stops changing, so "%252e" and "%2e" both
 * read as ".". Null when the value is not valid percent-encoding: a browser
 * always sends "%" as "%25", so a malformed escape is never a real path, and
 * reading it raw would let the rest of it skip the checks below. Null too
 * when it still changes after MAX_DECODE_PASSES: a half-decoded value would
 * hide what the checks look for.
 */
function decodeFully(value: string): string | null {
    let current = value;
    for (let i = 0; i <= MAX_DECODE_PASSES; i++) {
        let next: string;
        try {
            next = decodeURIComponent(current);
        } catch {
            return null;
        }
        if (next === current) return current;
        current = next;
    }
    return null;
}

function pathIsDenied(
    upstreamPath: string,
    denyPathPrefixes?: string[],
): boolean {
    if (!denyPathPrefixes?.length) return false;
    const decoded = decodeFully(upstreamPath);
    if (decoded === null) return true;
    const forms = [upstreamPath, decoded].map((p) => p.toLowerCase());
    return denyPathPrefixes.some((prefix) =>
        forms.some((form) => form.startsWith(prefix.toLowerCase())),
    );
}

/**
 * Characters the upstream URL parser would not keep as plain path text:
 * control characters (fetch drops tab, LF and CR, so "ad\tmin" would arrive
 * as "admin"), "?" / "#", which would start a query or fragment of their
 * own that the tenant checks never read, and "\\", which it reads as "/".
 */
const REREAD_BY_URL_PARSER = /[\u0000-\u001f\u007f?#\\]/;

/**
 * Normalize the path segments to prevent directory-traversal abuse
 * (`..`, empty, dot). A segment is read the way the upstream URL will be:
 * decoded, and split on "/" and "\", so "%2e%2e" or "x%2F..%2Fadmin" cannot
 * climb past the denylist once fetch resolves the URL, and a segment the URL
 * parser would rewrite (REREAD_BY_URL_PARSER) is refused. Returns null when
 * the path is unsafe so the caller can 404 without forwarding.
 */
function normalizeUpstreamPath(segments: string[]): string | null {
    for (const segment of segments) {
        const decoded = decodeFully(segment);
        if (decoded === null || REREAD_BY_URL_PARSER.test(decoded)) {
            return null;
        }
        const parts = decoded.split(/[\\/]/);
        // An empty part is a second "/" in a row once decoded ("%2Fadmin"
        // joins as "//admin"), which a server that merges slashes reads as
        // a path the denylist was never shown.
        if (parts.some((part) => part === ".." || part === "." || !part)) {
            return null;
        }
    }
    return "/" + segments.join("/");
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/**
 * Resolve and sanitize an upstream Location header for forwarding to
 * the browser.
 *
 * The upstream may emit:
 *   - A relative path ("/sso-callback") — pass through verbatim;
 *     browser resolves it against the current proxy URL, which is
 *     same-origin, so it just works.
 *   - An absolute URL on the upstream's *internal* origin
 *     ("http://kodus_api:3001/foo") — rewrite to a same-origin proxy
 *     path so the internal hostname never escapes the server. The
 *     browser will hit the proxy again on the next hop, which is what
 *     we want.
 *   - An absolute URL on a *different* origin — pass through (e.g.
 *     302 to an IdP entry point during SAML initiation, or to an S3
 *     signed URL during a download).
 *
 * Returns null only when the Location is unparseable; callers should
 * drop the header in that case rather than forwarding garbage.
 */
function rewriteLocation(
    location: string,
    upstreamUrl: string,
    proxyMountPath: string,
): string | null {
    try {
        const upstream = new URL(upstreamUrl);
        const resolved = new URL(location, upstream);

        if (resolved.origin === upstream.origin) {
            // Internal-origin redirect → keep path+query+hash, prepend
            // the same-origin proxy mount so the browser stays inside
            // the proxy chain.
            return (
                proxyMountPath +
                resolved.pathname +
                resolved.search +
                resolved.hash
            );
        }

        return resolved.toString();
    } catch {
        return null;
    }
}

/** Body marker on a 502 this proxy generated itself. */
export const UPSTREAM_UNREACHABLE = "UPSTREAM_UNREACHABLE";

/**
 * Did `fetch` fail because it could not open the connection at all?
 *
 * undici reports these on `cause` rather than the TypeError it throws, so the
 * message alone is not enough to tell a dead upstream from a bug in the
 * request we built.
 */
const CONNECTION_ERROR_CODES = new Set([
    "ECONNREFUSED",
    "ENOTFOUND",
    "EAI_AGAIN",
    "ECONNRESET",
    "EHOSTUNREACH",
    "ENETUNREACH",
    "ETIMEDOUT",
    "UND_ERR_CONNECT_TIMEOUT",
    "UND_ERR_SOCKET",
]);

function isConnectionError(error: unknown): boolean {
    const seen = new Set<unknown>();
    let current: unknown = error;
    while (current && typeof current === "object" && !seen.has(current)) {
        seen.add(current);
        const code = (current as { code?: unknown }).code;
        if (typeof code === "string" && CONNECTION_ERROR_CODES.has(code)) {
            return true;
        }
        current = (current as { cause?: unknown }).cause;
    }
    return false;
}

async function forward(
    req: NextRequest,
    pathSegments: string[],
    options: ProxyHandlerOptions,
): Promise<NextResponse> {
    const upstreamPath = normalizeUpstreamPath(pathSegments);
    if (!upstreamPath) {
        return new NextResponse(null, { status: 404 });
    }

    if (pathIsDenied(upstreamPath, options.denyPathPrefixes)) {
        // 404 instead of 403 — makes path probing indistinguishable
        // from a typo.
        return new NextResponse(null, { status: 404 });
    }

    const rateKey = await rateLimitKey(req);
    if (isRateLimited(rateKey.key, Date.now(), rateKey.ownBucket)) {
        return new NextResponse("Too Many Requests", { status: 429 });
    }

    const search = req.nextUrl.search;
    const url = options.resolveUpstream(upstreamPath, search);

    const headers = new Headers(req.headers);
    headers.delete("host");

    // Hop-by-hop headers (RFC 7230 §6.1) must not be forwarded by a
    // proxy. The AWS ALB adds `Connection: upgrade` to every request,
    // and forwarding it makes undici (Node's fetch) blow up with
    // `UND_ERR_INVALID_ARG: invalid connection header`, killing every
    // /api/proxy/* call with a TypeError. Stripping the full RFC list
    // also covers any future hop-by-hop quirk an upstream LB might add.
    for (const h of [
        "connection",
        "keep-alive",
        "proxy-authenticate",
        "proxy-authorization",
        "te",
        "trailer",
        "transfer-encoding",
        "upgrade",
    ]) {
        headers.delete(h);
    }

    // Service-to-service signature headers are minted server-side only; a
    // browser that sends its own must not have them forwarded.
    headers.delete("x-kodus-signature");
    headers.delete("x-kodus-timestamp");

    if (options.resolveBearerToken) {
        const token = await options.resolveBearerToken(req);
        if (typeof token === "string") {
            headers.set("Authorization", `Bearer ${token}`);
        } else if (token === null) {
            headers.delete("authorization");
        }
        // undefined → leave the incoming Authorization header alone.
    }

    const hasBody = req.method !== "GET" && req.method !== "HEAD";
    let bufferedBody: string | undefined;
    if (options.guard) {
        const read = hasBody ? await readGuardedBody(req) : "";
        if (read === null) {
            // Bounded read: bodies on guarded proxies are small.
            return NextResponse.json(
                { error: "Payload too large" },
                { status: 413 },
            );
        }
        bufferedBody = read;
        // The guard reads the body as UTF-8 JSON text, and that text is what
        // is forwarded. The upstream must parse those same characters the
        // same way, so a body that is not JSON is refused, and the type,
        // charset and encoding the browser declared are not passed on.
        headers.delete("content-encoding");
        headers.delete("content-type");
        // The text forwarded is the decoded one, which can differ in length
        // from the bytes received: fetch sets the length of what it sends.
        headers.delete("content-length");
        if (bufferedBody.trim()) {
            if (!isJson(bufferedBody)) {
                return NextResponse.json(
                    { error: "Unsupported Media Type" },
                    { status: 415 },
                );
            }
            headers.set("content-type", "application/json");
        }
        const verdict = await options.guard({
            req,
            method: req.method,
            upstreamPath,
            search,
            rawBody: bufferedBody,
        });
        if (verdict instanceof NextResponse) return verdict;
        for (const [name, value] of Object.entries(verdict)) {
            headers.set(name, value);
        }
    }

    const init: RequestInit = {
        method: req.method,
        headers,
        // Forward 3xx to the browser instead of letting undici follow
        // them server-side. Otherwise an API 302 to an IdP would have
        // the proxy fetch the IdP HTML and return that on the proxy
        // URL — which is exactly the bug that broke SAML SSO
        // initiation after the runtime-config migration.
        redirect: "manual",
        // Abort the upstream fetch when the browser disconnects.
        // Without this, an SSE stream's upstream connection would leak
        // because the proxy's `fetch` has no idea the client went away.
        signal: req.signal,
    };
    if (hasBody && bufferedBody !== undefined) {
        // The guard read the body; send those exact bytes (they may be signed).
        init.body = bufferedBody;
    } else if (hasBody) {
        init.body = req.body;
        (init as RequestInit & { duplex?: string }).duplex = "half";
    }

    let upstream: Response;
    try {
        upstream = await fetch(url, init);
    } catch (error) {
        // The browser aborted: nothing is listening for this response, and
        // turning it into a gateway error would invent a failure that never
        // reached anyone.
        if (req.signal?.aborted) throw error;

        // Only a genuine CONNECTION failure becomes a 502. Everything else a
        // fetch can throw — an invalid header or init value, a bad URL out of
        // resolveUpstream, a body-stream or TLS fault — is a bug on THIS side,
        // and answering "the upstream is unreachable" would bury it behind a
        // status that callers read as "that service is not deployed". The
        // comment above records exactly such a proxy-side undici throw taking
        // out every /api/proxy/* call; it must stay loud.
        if (!isConnectionError(error)) throw error;

        // The upstream is not answering — wrong host, nothing listening, DNS
        // miss. That is a DIFFERENT fact from "the upstream returned an
        // error", and callers need to tell them apart: a self-hosted install
        // that simply did not deploy an optional service should be able to
        // hide its entry instead of offering a screen that always fails.
        return NextResponse.json(
            {
                error: "Bad Gateway",
                // Machine-readable marker: TypedFetchError carries the body
                // but not the headers, so callers key on this rather than on
                // the status, which an upstream can also produce.
                code: UPSTREAM_UNREACHABLE,
                message: "The upstream service is not reachable.",
            },
            {
                status: 502,
                // Marks the 502 as OURS. A 502/503/504 relayed from the
                // upstream (an ingress mid-rolling-restart, say) carries no
                // such header, so callers can tell "never deployed" from
                // "briefly unhealthy" instead of guessing from the status.
                headers: { "x-kodus-proxy": "upstream-unreachable" },
            },
        );
    }

    // undici transparently decompresses — strip encoding-related
    // headers or the browser tries to decode plaintext and fails.
    const outHeaders = new Headers(upstream.headers);
    outHeaders.delete("content-encoding");
    outHeaders.delete("content-length");
    outHeaders.delete("transfer-encoding");

    // Next's server runs every response through the `compression`
    // middleware (next/dist/server/lib/router-server.js). It treats any
    // text/* type as compressible, so an event stream would be gzipped and
    // held until the compressor emits a block. The only opt-out it reads is
    // `Cache-Control: no-transform`.
    if (isEventStream(outHeaders.get("content-type"))) {
        outHeaders.set(
            "cache-control",
            withNoTransform(outHeaders.get("cache-control")),
        );
    }

    if (REDIRECT_STATUSES.has(upstream.status)) {
        const rawLocation = upstream.headers.get("location");
        if (rawLocation) {
            const rewritten = rewriteLocation(
                rawLocation,
                url,
                options.proxyMountPath,
            );
            if (rewritten) {
                outHeaders.set("location", rewritten);
            } else {
                outHeaders.delete("location");
            }
        }
        // Redirect responses traditionally have no body; emit an empty
        // body so the browser doesn't render whatever stream the
        // upstream attached to a 3xx.
        return new NextResponse(null, {
            status: upstream.status,
            headers: outHeaders,
        });
    }

    return new NextResponse(upstream.body, {
        status: upstream.status,
        headers: outHeaders,
    });
}

const isEventStream = (contentType: string | null) =>
    contentType?.split(";")[0].trim().toLowerCase() === "text/event-stream";

const withNoTransform = (cacheControl: string | null) => {
    if (!cacheControl?.trim()) return "no-cache, no-transform";
    const directives = cacheControl
        .split(",")
        .map((d) => d.trim().toLowerCase());
    return directives.includes("no-transform")
        ? cacheControl
        : `${cacheControl}, no-transform`;
};

type RouteCtx = { params: Promise<{ path: string[] }> };
type MethodHandler = (req: NextRequest, ctx: RouteCtx) => Promise<NextResponse>;

/**
 * Produce the 5 HTTP method handlers a Next App Router route.ts
 * expects (GET, POST, PUT, PATCH, DELETE) from a single options bag.
 */
export function createProxyHandler(options: ProxyHandlerOptions): {
    GET: MethodHandler;
    POST: MethodHandler;
    PUT: MethodHandler;
    PATCH: MethodHandler;
    DELETE: MethodHandler;
} {
    const handler: MethodHandler = async (req, ctx) =>
        forward(req, (await ctx.params).path, options);

    return {
        GET: handler,
        POST: handler,
        PUT: handler,
        PATCH: handler,
        DELETE: handler,
    };
}

// Exports kept in-file (rather than in sibling test helpers) so the
// behaviour stays in one place. Tests import via the public factory.
export const __testing = {
    isRateLimited,
    rateLimitKey,
    rateBuckets,
    RATE_LIMIT,
    MAX_RATE_BUCKETS,
    normalizeUpstreamPath,
    pathIsDenied,
    rewriteLocation,
};
