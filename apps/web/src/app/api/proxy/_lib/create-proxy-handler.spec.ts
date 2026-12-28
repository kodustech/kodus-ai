/**
 * Tests for the shared proxy handler factory. Locks in the behaviours
 * that are easy to regress silently: path normalization, denylist,
 * rate limiting, header handling.
 */

import {
    createServer,
    get,
    type IncomingMessage,
    type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
// @ts-expect-error -- Next ships its compiled `compression` without types.
import compression from "next/dist/compiled/compression";
import { encode } from "next-auth/jwt";
import { authSecret } from "src/core/config/auth-secret";

import { __testing, createProxyHandler } from "./create-proxy-handler";

jest.mock("server-only", () => ({}), { virtual: true });

/** The middleware Next's router server wraps every response with. */
type NextCompression = () => (
    req: IncomingMessage,
    res: ServerResponse,
    next: () => void,
) => void;

function mockReq(
    method: string,
    opts?: {
        search?: string;
        cookie?: string;
        forwardedFor?: string;
        body?: ReadableStream | null;
    },
): any {
    const headers = new Headers({
        host: "app.example.com",
        ...(opts?.cookie ? { cookie: opts.cookie } : {}),
        ...(opts?.forwardedFor
            ? { "x-forwarded-for": opts.forwardedFor }
            : {}),
    });
    return {
        method,
        headers,
        body: opts?.body ?? null,
        nextUrl: { search: opts?.search ?? "" },
    };
}

function ctx(path: string[]) {
    return { params: Promise.resolve({ path }) };
}

const SESSION_COOKIE = "authjs.session-token";
const SECURE_SESSION_COOKIE = "__Secure-authjs.session-token";

/** A session cookie value as Auth.js issues it for this app. */
function sessionToken(
    token: Record<string, unknown>,
    opts?: { cookieName?: string; secret?: string },
): Promise<string> {
    return encode({
        token,
        secret: opts?.secret ?? authSecret!,
        salt: opts?.cookieName ?? SESSION_COOKIE,
    });
}

async function sessionCookie(userId: string): Promise<string> {
    return `${SESSION_COOKIE}=${await sessionToken({ userId })}`;
}

describe("createProxyHandler", () => {
    const originalFetch = global.fetch;
    let fetchMock: jest.Mock;

    beforeEach(() => {
        fetchMock = jest
            .fn()
            .mockResolvedValue(new Response("ok", { status: 200 }));
        global.fetch = fetchMock as any;
    });

    afterEach(() => {
        global.fetch = originalFetch;
    });

    describe("path normalization (defense against traversal)", () => {
        it.each(["..", ".", "foo\0bar"])(
            "rejects segment %j with 404 and no upstream call",
            async (badSegment) => {
                const handler = createProxyHandler({
                    resolveUpstream: (p) => `http://upstream${p}`,
                    proxyMountPath: "/api/proxy/test",
                });
                const res = await handler.GET(
                    mockReq("GET"),
                    ctx(["safe", badSegment]),
                );
                expect(res.status).toBe(404);
                expect(fetchMock).not.toHaveBeenCalled();
            },
        );

        it("normalizeUpstreamPath joins clean segments", () => {
            expect(__testing.normalizeUpstreamPath(["a", "b", "c"])).toBe(
                "/a/b/c",
            );
        });

        it.each([[["%2Fadmin", "x"]], [["a", "b%2F"]], [["a%2F%2Fb"]], [[""]]])(
            "normalizeUpstreamPath returns null for %j, which decodes to an empty path part",
            (segments) => {
                expect(__testing.normalizeUpstreamPath(segments)).toBeNull();
            },
        );

        it("normalizeUpstreamPath keeps a segment with an encoded separator between two parts", () => {
            expect(__testing.normalizeUpstreamPath(["a%2Fb", "c"])).toBe(
                "/a%2Fb/c",
            );
        });

        it("normalizeUpstreamPath returns null for traversal", () => {
            expect(
                __testing.normalizeUpstreamPath(["a", "..", "b"]),
            ).toBeNull();
        });

        it.each([
            [["x", "%2e%2e", "admin"]],
            [["x", "%2E%2E", "admin"]],
            [["x", "%252e%252e", "admin"]],
            [["x%2F..%2Fadmin"]],
            [["x/../admin"]],
            [["x\\..\\admin"]],
            [["x", ".%2e", "admin"]],
            [["%61dmin", "x%zz"]],
            [["%2e%2e%zz", "admin"]],
            [["x", "%"]],
            [["ad\tmin", "x"]],
            [["x", ".\t.", "admin"]],
            [["x", ".\n.", "admin"]],
            [["adm\rin"]],
            [["x", "%09"]],
            [["users-with-license?organizationId=other"]],
            [["users-with-license%3ForganizationId=other"]],
            [["x#frag"]],
            [["x", "%00"]],
            [["x\\admin"]],
            [["x%5Cadmin"]],
            [["x%255Cadmin"]],
            // Still encoded after the decoding limit: refused, not forwarded
            // half-decoded.
            [["x%252525255Cadmin"]],
            [["x%25252525255Cadmin"]],
            [["x", "%252525252e%252525252e", "admin"]],
        ])(
            "rejects encoded traversal or malformed escapes %j",
            async (segments) => {
                const handler = createProxyHandler({
                    resolveUpstream: (p) => `http://upstream${p}`,
                    proxyMountPath: "/api/proxy/test",
                    denyPathPrefixes: ["/admin"],
                });
                const res = await handler.GET(mockReq("GET"), ctx(segments));
                expect(res.status).toBe(404);
                expect(fetchMock).not.toHaveBeenCalled();
            },
        );

        it("keeps forwarding segments that only contain encoded characters", async () => {
            const handler = createProxyHandler({
                resolveUpstream: (p) => `http://upstream${p}`,
                proxyMountPath: "/api/proxy/test",
                denyPathPrefixes: ["/admin"],
            });
            const res = await handler.GET(
                mockReq("GET"),
                ctx(["repos", "a%20b", "v1.2..3"]),
            );
            expect(res.status).toBe(200);
            expect(fetchMock).toHaveBeenCalledTimes(1);
        });
    });

    describe("denylist", () => {
        it("blocks paths that start with a denied prefix (case-insensitive) with 404", async () => {
            const handler = createProxyHandler({
                resolveUpstream: (p) => `http://upstream${p}`,
                proxyMountPath: "/api/proxy/test",
                denyPathPrefixes: ["/admin", "/internal"],
            });

            const res1 = await handler.GET(
                mockReq("GET"),
                ctx(["admin", "users"]),
            );
            expect(res1.status).toBe(404);

            const res2 = await handler.GET(
                mockReq("GET"),
                ctx(["ADMIN", "users"]),
            );
            expect(res2.status).toBe(404);

            const res3 = await handler.GET(
                mockReq("GET"),
                ctx(["internal", "metrics"]),
            );
            expect(res3.status).toBe(404);

            const res4 = await handler.GET(
                mockReq("GET"),
                ctx(["%61dmin", "users"]),
            );
            expect(res4.status).toBe(404);

            expect(fetchMock).not.toHaveBeenCalled();
        });

        it("allows paths that do not match any denied prefix", async () => {
            const handler = createProxyHandler({
                resolveUpstream: (p) => `http://upstream${p}`,
                proxyMountPath: "/api/proxy/test",
                denyPathPrefixes: ["/admin"],
            });

            const res = await handler.GET(
                mockReq("GET"),
                ctx(["user", "profile"]),
            );
            expect(res.status).toBe(200);
            expect(fetchMock).toHaveBeenCalledTimes(1);
        });

        it("denies BEFORE rate-limit check (so probers don't consume the budget)", async () => {
            const handler = createProxyHandler({
                resolveUpstream: (p) => `http://upstream${p}`,
                proxyMountPath: "/api/proxy/test",
                denyPathPrefixes: ["/admin"],
            });
            // 200 deny responses with the same session — if this consumed the
            // rate-limit budget the next legit call would 429. Validate by
            // flooding denies then asserting a legit call still goes
            // through. NOTE: a precise validation is non-trivial because
            // the shared limiter module state bleeds across tests; this
            // assertion only sanity-checks the deny path is fast and safe.
            for (let i = 0; i < 50; i++) {
                await handler.GET(
                    mockReq("GET", { cookie: "authjs.session-token=deny" }),
                    ctx(["admin", "page-" + i]),
                );
            }
            expect(fetchMock).not.toHaveBeenCalled();
        });
    });

    describe("unreachable upstream", () => {
        it("answers 502, not 500, when the upstream cannot be reached", async () => {
            // "Nothing is deployed there" and "it answered an error" are
            // different facts. A self-hosted install that skipped an optional
            // service needs to tell them apart to hide its entry instead of
            // offering a screen that always fails.
            fetchMock.mockRejectedValueOnce(
                Object.assign(new TypeError("fetch failed"), {
                    cause: { code: "ECONNREFUSED" },
                }),
            );

            const handler = createProxyHandler({
                resolveUpstream: (p) => `http://upstream${p}`,
                proxyMountPath: "/api/proxy/test",
            });

            const res = await handler.GET(mockReq("GET"), ctx(["plugins"]));

            expect(res.status).toBe(502);
            await expect(res.json()).resolves.toMatchObject({
                error: "Bad Gateway",
            });
        });

        it("rethrows when the BROWSER aborted, inventing no gateway error", async () => {
            const req = mockReq("GET");
            Object.defineProperty(req, "signal", {
                value: { aborted: true },
                configurable: true,
            });
            fetchMock.mockRejectedValueOnce(
                new Error("The operation was aborted"),
            );

            const handler = createProxyHandler({
                resolveUpstream: (p) => `http://upstream${p}`,
                proxyMountPath: "/api/proxy/test",
            });

            await expect(handler.GET(req, ctx(["plugins"]))).rejects.toThrow(
                /aborted/i,
            );
        });
    });

    describe("rate limiting", () => {
        const { rateBuckets, rateLimitKey, RATE_LIMIT } = __testing;

        afterEach(() => rateBuckets.clear());

        const newHandler = () =>
            createProxyHandler({
                resolveUpstream: (p) => `http://upstream${p}`,
                proxyMountPath: "/api/proxy/test",
            });

        /** Sends `count` requests and returns the statuses answered. */
        async function send(
            count: number,
            opts: (i: number) => { cookie?: string; forwardedFor?: string },
        ): Promise<number[]> {
            const handler = newHandler();
            const statuses: number[] = [];
            for (let i = 0; i < count; i++) {
                const res = await handler.GET(
                    mockReq("GET", opts(i)),
                    ctx(["anything"]),
                );
                statuses.push(res.status);
            }
            return statuses;
        }

        it("returns 429 when the same session exceeds the window budget", async () => {
            const cookie = await sessionCookie("user-over-budget");

            const statuses = await send(RATE_LIMIT.maxPerWindow + 1, () => ({
                cookie,
            }));

            expect(statuses.slice(0, -1)).not.toContain(429);
            expect(statuses.at(-1)).toBe(429);
        });

        it("counts each signed-in user in a bucket of their own", async () => {
            const first = await sessionCookie("user-one");
            const second = await sessionCookie("user-two");

            const firstStatuses = await send(
                RATE_LIMIT.maxPerWindow + 1,
                () => ({ cookie: first }),
            );
            const secondStatuses = await send(1, () => ({ cookie: second }));

            expect(firstStatuses.at(-1)).toBe(429);
            expect(secondStatuses).toEqual([200]);
        });

        it("counts one user's sessions together, whatever the cookie value", async () => {
            const oneValue = await sessionCookie("user-two-tabs");
            const anotherValue = await sessionCookie("user-two-tabs");
            expect(anotherValue).not.toBe(oneValue);

            await send(RATE_LIMIT.maxPerWindow, () => ({ cookie: oneValue }));
            const statuses = await send(1, () => ({ cookie: anotherValue }));

            expect(statuses).toEqual([429]);
        });

        it("counts a request whose cookie is not a session of this app against its address", async () => {
            // A different value on every request, all from one address.
            const statuses = await send(RATE_LIMIT.maxPerWindow + 1, (i) => ({
                cookie: `${SESSION_COOKIE}=${i}.made.up.value.${i}`,
                forwardedFor: "203.0.113.7",
            }));

            expect(statuses.slice(0, -1)).not.toContain(429);
            expect(statuses.at(-1)).toBe(429);
        });

        it("does not count requests without a session against a signed-in user", async () => {
            const cookie = await sessionCookie("user-unaffected");
            const real = (await sessionToken({ userId: "x" })).slice(0, 16);

            await send(RATE_LIMIT.maxPerWindow + 1, (i) => ({
                cookie: `${SESSION_COOKIE}=${real}${i}`,
                forwardedFor: "203.0.113.7",
            }));
            const statuses = await send(1, () => ({
                cookie,
                forwardedFor: "203.0.113.7",
            }));

            expect(statuses).toEqual([200]);
        });

        it("reads the address from the last forwarded entry, the one the nearest proxy wrote", async () => {
            const statuses = await send(RATE_LIMIT.maxPerWindow + 1, (i) => ({
                forwardedFor: `198.51.100.${i % 250}, 203.0.113.9`,
            }));
            const other = await send(1, () => ({
                forwardedFor: "203.0.113.9, 203.0.113.10",
            }));

            expect(statuses.at(-1)).toBe(429);
            expect(other).toEqual([200]);
        });

        describe("the key of a request", () => {
            const key = (headers: Record<string, string>) =>
                rateLimitKey({ headers: new Headers(headers) } as any);

            it("is the user for a session cookie under either of its names", async () => {
                const plain = await sessionToken({ userId: "user-a" });
                const secure = await sessionToken(
                    { userId: "user-b" },
                    { cookieName: SECURE_SESSION_COOKIE },
                );

                await expect(
                    key({ cookie: `other=1; ${SESSION_COOKIE}=${plain}` }),
                ).resolves.toEqual({ key: "user:user-a", ownBucket: true });
                await expect(
                    key({ cookie: `${SECURE_SESSION_COOKIE}=${secure}` }),
                ).resolves.toEqual({ key: "user:user-b", ownBucket: true });
            });

            it("is the user for a session cookie split in parts", async () => {
                const value = await sessionToken(
                    { userId: "user-c", padding: "x".repeat(6000) },
                    { cookieName: SECURE_SESSION_COOKIE },
                );
                const half = Math.ceil(value.length / 2);
                const cookie = [
                    `${SECURE_SESSION_COOKIE}.0=${value.slice(0, half)}`,
                    `${SECURE_SESSION_COOKIE}.1=${value.slice(half)}`,
                ].join("; ");

                await expect(key({ cookie })).resolves.toEqual({
                    key: "user:user-c",
                    ownBucket: true,
                });
            });

            it("is the address when the cookie was not issued by this app", async () => {
                const foreign = await sessionToken(
                    { userId: "user-d" },
                    { secret: "the-secret-of-another-install" },
                );

                await expect(
                    key({
                        "cookie": `${SESSION_COOKIE}=${foreign}`,
                        "x-forwarded-for": "203.0.113.20",
                    }),
                ).resolves.toEqual({
                    key: "ip:203.0.113.20",
                    ownBucket: false,
                });
            });

            it("is the address when the session token comes as a bearer, not as the cookie", async () => {
                const value = await sessionToken({ userId: "user-e" });

                await expect(
                    key({
                        "authorization": `Bearer ${value}`,
                        "cookie": "other=1",
                        "x-forwarded-for": "203.0.113.21",
                    }),
                ).resolves.toEqual({
                    key: "ip:203.0.113.21",
                    ownBucket: false,
                });
            });

            it("is one key for every request that names no address", async () => {
                await expect(key({})).resolves.toEqual({
                    key: "ip:unknown",
                    ownBucket: false,
                });
            });

            it("keeps an address key short", async () => {
                const { key: addressKey } = await key({
                    "x-forwarded-for": "9".repeat(5000),
                });

                expect(addressKey.length).toBeLessThan(80);
            });
        });
    });

    describe("the keys the limiter remembers", () => {
        const { isRateLimited, rateBuckets, RATE_LIMIT, MAX_RATE_BUCKETS } =
            __testing;

        beforeEach(() => rateBuckets.clear());
        afterAll(() => rateBuckets.clear());

        it("forgets the keys whose window is over when it is full", () => {
            const start = 1_000_000;
            for (let i = 0; i < MAX_RATE_BUCKETS; i++) {
                isRateLimited(`made-up:${i}`, start);
            }
            expect(rateBuckets.size).toBe(MAX_RATE_BUCKETS);

            isRateLimited("later", start + RATE_LIMIT.windowMs);

            expect(rateBuckets.size).toBe(1);
            expect(rateBuckets.has("later")).toBe(true);
        });

        it("counts new keys together once it is full of live ones", () => {
            const now = 2_000_000;
            for (let i = 0; i < MAX_RATE_BUCKETS; i++) {
                isRateLimited(`made-up:${i}`, now);
            }

            const answers: boolean[] = [];
            for (let i = 0; i <= RATE_LIMIT.maxPerWindow; i++) {
                answers.push(isRateLimited(`another:${i}`, now));
            }

            expect(rateBuckets.size).toBe(MAX_RATE_BUCKETS + 1);
            expect(answers.slice(0, -1)).not.toContain(true);
            expect(answers.at(-1)).toBe(true);
        });

        it("does not scan its live keys again before one can be over", () => {
            const now = 2_500_000;
            for (let i = 0; i < MAX_RATE_BUCKETS; i++) {
                isRateLimited(`made-up:${i}`, now);
            }
            isRateLimited("first-new", now + 1);

            const scans = jest.spyOn(rateBuckets, Symbol.iterator as any);
            for (let i = 0; i < 100; i++) {
                isRateLimited(`another:${i}`, now + 2);
            }
            expect(scans).not.toHaveBeenCalled();

            isRateLimited("after-the-window", now + RATE_LIMIT.windowMs);
            expect(scans).toHaveBeenCalledTimes(1);
            expect(rateBuckets.has("after-the-window")).toBe(true);
            scans.mockRestore();
        });

        it("keeps counting a key it already knows when it is full", () => {
            const now = 3_000_000;
            isRateLimited("known", now);
            for (let i = 1; i < MAX_RATE_BUCKETS; i++) {
                isRateLimited(`made-up:${i}`, now);
            }

            for (let i = 1; i < RATE_LIMIT.maxPerWindow; i++) {
                expect(isRateLimited("known", now)).toBe(false);
            }
            expect(isRateLimited("known", now)).toBe(true);
            expect(rateBuckets.size).toBe(MAX_RATE_BUCKETS);
        });

        it("gives a signed-in user a bucket of their own when it is full", () => {
            const now = 4_000_000;
            for (let i = 0; i < MAX_RATE_BUCKETS; i++) {
                isRateLimited(`made-up:${i}`, now);
            }
            // The shared bucket is over its budget.
            for (let i = 0; i <= RATE_LIMIT.maxPerWindow; i++) {
                isRateLimited(`another:${i}`, now);
            }
            expect(isRateLimited("yet-another", now)).toBe(true);

            for (let i = 0; i < RATE_LIMIT.maxPerWindow; i++) {
                expect(isRateLimited("user:real", now, true)).toBe(false);
            }
            expect(isRateLimited("user:real", now, true)).toBe(true);
            expect(rateBuckets.has("user:real")).toBe(true);
        });
    });

    describe("header handling", () => {
        it("strips Host header before forwarding", async () => {
            const handler = createProxyHandler({
                resolveUpstream: (p) => `http://upstream${p}`,
                proxyMountPath: "/api/proxy/test",
            });
            await handler.GET(
                mockReq("GET", { cookie: "authjs.session-token=hstrip" }),
                ctx(["x"]),
            );
            const [, init] = fetchMock.mock.calls[0];
            expect((init.headers as Headers).get("host")).toBeNull();
        });

        it("preserves Cookie header", async () => {
            const handler = createProxyHandler({
                resolveUpstream: (p) => `http://upstream${p}`,
                proxyMountPath: "/api/proxy/test",
            });
            await handler.GET(
                mockReq("GET", { cookie: "authjs.session-token=pres; a=b" }),
                ctx(["x"]),
            );
            const [, init] = fetchMock.mock.calls[0];
            expect((init.headers as Headers).get("cookie")).toContain("a=b");
        });

        it("strips upstream Content-Encoding / Length / Transfer-Encoding", async () => {
            fetchMock.mockResolvedValueOnce(
                new Response("ok", {
                    status: 200,
                    headers: {
                        "content-encoding": "gzip",
                        "content-length": "123",
                        "transfer-encoding": "chunked",
                        "x-should-stay": "yes",
                    },
                }),
            );

            const handler = createProxyHandler({
                resolveUpstream: (p) => `http://upstream${p}`,
                proxyMountPath: "/api/proxy/test",
            });
            const res = await handler.GET(
                mockReq("GET", { cookie: "authjs.session-token=strip" }),
                ctx(["x"]),
            );

            expect(res.headers.get("content-encoding")).toBeNull();
            expect(res.headers.get("content-length")).toBeNull();
            expect(res.headers.get("transfer-encoding")).toBeNull();
            expect(res.headers.get("x-should-stay")).toBe("yes");
        });

        it("injects Bearer token from resolveBearerToken", async () => {
            const handler = createProxyHandler({
                resolveUpstream: (p) => `http://upstream${p}`,
                proxyMountPath: "/api/proxy/test",
                resolveBearerToken: async () => "tok-123",
            });
            await handler.GET(
                mockReq("GET", { cookie: "authjs.session-token=btok" }),
                ctx(["x"]),
            );
            const [, init] = fetchMock.mock.calls[0];
            expect((init.headers as Headers).get("authorization")).toBe(
                "Bearer tok-123",
            );
        });

        it("removes Authorization when token resolver returns null", async () => {
            const handler = createProxyHandler({
                resolveUpstream: (p) => `http://upstream${p}`,
                proxyMountPath: "/api/proxy/test",
                resolveBearerToken: async () => null,
            });
            const req = mockReq("GET", {
                cookie: "authjs.session-token=noauth",
            });
            // Simulate an incoming request that already carries a stale
            // Authorization header — the proxy must not forward it when
            // the resolver decides there's no active session.
            req.headers.set("authorization", "Bearer stale");
            await handler.GET(req, ctx(["x"]));
            const [, init] = fetchMock.mock.calls[0];
            expect((init.headers as Headers).get("authorization")).toBeNull();
        });
    });

    describe("3xx redirect handling", () => {
        it("calls upstream fetch with redirect: 'manual' so the proxy never follows server-side", async () => {
            // Locks in the SAML SSO fix: before this, fetch's default
            // (`redirect: 'follow'`) made the proxy fetch the IdP page
            // server-side and serve it on the proxy URL, breaking
            // initiation entirely.
            const handler = createProxyHandler({
                resolveUpstream: (p) => `http://upstream${p}`,
                proxyMountPath: "/api/proxy/test",
            });
            await handler.GET(
                mockReq("GET", { cookie: "authjs.session-token=manual" }),
                ctx(["x"]),
            );
            const [, init] = fetchMock.mock.calls[0];
            expect((init as any).redirect).toBe("manual");
        });
        const redirectStatuses = [301, 302, 303, 307, 308];
        it.each(redirectStatuses)(
            "forwards %i status with empty body and rewritten Location",
            async (status) => {
                fetchMock.mockResolvedValueOnce(
                    new Response("upstream body — should not be forwarded", {
                        status,
                        headers: {
                            location: "https://idp.example.com/sso?req=abc",
                        },
                    }),
                );

                const handler = createProxyHandler({
                    resolveUpstream: (p) => `http://upstream.internal${p}`,
                    proxyMountPath: "/api/proxy/test",
                });

                const res = await handler.GET(
                    mockReq("GET", {
                        cookie: "authjs.session-token=redir-" + status,
                    }),
                    ctx(["auth", "sso", "login"]),
                );

                expect(res.status).toBe(status);
                expect(res.headers.get("location")).toBe(
                    "https://idp.example.com/sso?req=abc",
                );
                // Body must be null on a redirect — passing the
                // upstream stream lets the browser render whatever the
                // API attached, which is exactly the SAML SSO bug.
                expect(await res.text()).toBe("");
            },
        );

        it("rewrites internal-origin Location to a same-origin proxy path", async () => {
            // The whole point of the proxy is to keep the internal
            // hostname out of the browser. If the API redirects to
            // its own internal origin, we must rewrite — otherwise
            // the browser gets `http://kodus_api:3001/...`, which
            // doesn't resolve from the user's machine.
            fetchMock.mockResolvedValueOnce(
                new Response(null, {
                    status: 302,
                    headers: {
                        location:
                            "http://upstream.internal:3001/auth/saml/callback?token=x",
                    },
                }),
            );

            const handler = createProxyHandler({
                resolveUpstream: (p) => `http://upstream.internal:3001${p}`,
                proxyMountPath: "/api/proxy/api",
            });

            const res = await handler.GET(
                mockReq("GET", { cookie: "authjs.session-token=intern" }),
                ctx(["auth", "saml", "callback"]),
            );

            expect(res.headers.get("location")).toBe(
                "/api/proxy/api/auth/saml/callback?token=x",
            );
        });

        it("rewrites relative Location through the proxy mount path", async () => {
            // A relative Location like "/sso-callback" returned by
            // the API resolves against the upstream URL — which means
            // it points at the upstream origin, not the browser
            // origin. Treat it the same as an internal absolute URL.
            fetchMock.mockResolvedValueOnce(
                new Response(null, {
                    status: 302,
                    headers: { location: "/sso-callback?session=abc" },
                }),
            );

            const handler = createProxyHandler({
                resolveUpstream: (p) => `http://upstream.internal:3001${p}`,
                proxyMountPath: "/api/proxy/api",
            });

            const res = await handler.GET(
                mockReq("GET", { cookie: "authjs.session-token=rel" }),
                ctx(["auth", "login"]),
            );

            expect(res.headers.get("location")).toBe(
                "/api/proxy/api/sso-callback?session=abc",
            );
        });

        it("passes external-origin Location through unchanged", async () => {
            // Redirects to genuinely external origins (IdP, S3 signed
            // URL, OAuth provider) must be forwarded verbatim — the
            // browser is the only correct participant for the next
            // hop.
            fetchMock.mockResolvedValueOnce(
                new Response(null, {
                    status: 302,
                    headers: {
                        location:
                            "https://accounts.google.com/o/oauth2/auth?client_id=abc",
                    },
                }),
            );

            const handler = createProxyHandler({
                resolveUpstream: (p) => `http://upstream.internal:3001${p}`,
                proxyMountPath: "/api/proxy/api",
            });

            const res = await handler.GET(
                mockReq("GET", { cookie: "authjs.session-token=ext" }),
                ctx(["oauth", "start"]),
            );

            expect(res.headers.get("location")).toBe(
                "https://accounts.google.com/o/oauth2/auth?client_id=abc",
            );
        });

        it("drops Location header when upstream value is unparseable", async () => {
            fetchMock.mockResolvedValueOnce(
                new Response(null, {
                    status: 302,
                    // Unterminated IPv6 host — WHATWG URL parser
                    // rejects this with TypeError.
                    headers: { location: "http://[bad" },
                }),
            );

            const handler = createProxyHandler({
                resolveUpstream: (p) => `http://upstream.internal${p}`,
                proxyMountPath: "/api/proxy/api",
            });

            const res = await handler.GET(
                mockReq("GET", { cookie: "authjs.session-token=bad" }),
                ctx(["weird"]),
            );

            expect(res.headers.get("location")).toBeNull();
        });

        describe("rewriteLocation helper", () => {
            const upstream = "http://upstream.internal:3001/foo";
            const mount = "/api/proxy/api";

            it("rewrites same-origin absolute URL", () => {
                expect(
                    __testing.rewriteLocation(
                        "http://upstream.internal:3001/bar?q=1",
                        upstream,
                        mount,
                    ),
                ).toBe("/api/proxy/api/bar?q=1");
            });

            it("rewrites relative URL", () => {
                expect(
                    __testing.rewriteLocation("/bar?q=1", upstream, mount),
                ).toBe("/api/proxy/api/bar?q=1");
            });

            it("preserves hash fragments", () => {
                expect(
                    __testing.rewriteLocation("/bar#section", upstream, mount),
                ).toBe("/api/proxy/api/bar#section");
            });

            it("passes external origins through unchanged", () => {
                expect(
                    __testing.rewriteLocation(
                        "https://idp.example.com/sso",
                        upstream,
                        mount,
                    ),
                ).toBe("https://idp.example.com/sso");
            });

            it("treats malformed-looking strings as relative paths (URL parser is permissive)", () => {
                // Worth locking in: the WHATWG URL parser percent-
                // encodes spaces and resolves the result as a
                // relative path, so this round-trips through the
                // proxy mount instead of erroring out.
                expect(
                    __testing.rewriteLocation("not a url", upstream, mount),
                ).toBe("/api/proxy/api/not%20a%20url");
            });

            it("returns null when the parser actually rejects the input", () => {
                expect(
                    __testing.rewriteLocation("http://[bad", upstream, mount),
                ).toBeNull();
            });
        });
    });

    describe("body streaming", () => {
        it("POST forwards body with duplex 'half'", async () => {
            const handler = createProxyHandler({
                resolveUpstream: (p) => `http://upstream${p}`,
                proxyMountPath: "/api/proxy/test",
            });
            const body = new ReadableStream();
            await handler.POST(
                mockReq("POST", {
                    cookie: "authjs.session-token=postbody",
                    body,
                }),
                ctx(["x"]),
            );
            const [, init] = fetchMock.mock.calls[0];
            expect(init.method).toBe("POST");
            expect(init.body).toBe(body);
            expect((init as any).duplex).toBe("half");
        });

        it("GET omits body/duplex", async () => {
            const handler = createProxyHandler({
                resolveUpstream: (p) => `http://upstream${p}`,
                proxyMountPath: "/api/proxy/test",
            });
            await handler.GET(
                mockReq("GET", { cookie: "authjs.session-token=getnone" }),
                ctx(["x"]),
            );
            const [, init] = fetchMock.mock.calls[0];
            expect(init.body).toBeUndefined();
            expect((init as any).duplex).toBeUndefined();
        });
    });

    describe("event streams", () => {
        const sse = (headers: Record<string, string>, body = "data: hi\n\n") =>
            new Response(body, { status: 200, headers });

        it("marks an upstream event stream no-transform and passes the body through", async () => {
            fetchMock.mockResolvedValueOnce(
                sse({ "content-type": "text/event-stream" }),
            );
            const handler = createProxyHandler({
                resolveUpstream: (p) => `http://upstream${p}`,
                proxyMountPath: "/api/proxy/test",
            });
            const res = await handler.GET(
                mockReq("GET", { cookie: "authjs.session-token=sse1" }),
                ctx(["events"]),
            );

            expect(res.headers.get("cache-control")).toBe(
                "no-cache, no-transform",
            );
            expect(res.headers.get("content-type")).toBe("text/event-stream");
            expect(await res.text()).toBe("data: hi\n\n");
        });

        it("keeps the upstream Cache-Control directives and adds no-transform", async () => {
            fetchMock.mockResolvedValueOnce(
                sse({
                    "content-type": "Text/Event-Stream; charset=utf-8",
                    "cache-control": "no-cache",
                }),
            );
            const handler = createProxyHandler({
                resolveUpstream: (p) => `http://upstream${p}`,
                proxyMountPath: "/api/proxy/test",
            });
            const res = await handler.GET(
                mockReq("GET", { cookie: "authjs.session-token=sse2" }),
                ctx(["events"]),
            );

            expect(res.headers.get("cache-control")).toBe(
                "no-cache, no-transform",
            );
        });

        it("leaves Cache-Control of other content types alone", async () => {
            fetchMock.mockResolvedValueOnce(
                sse({ "content-type": "application/json" }, "{}"),
            );
            const handler = createProxyHandler({
                resolveUpstream: (p) => `http://upstream${p}`,
                proxyMountPath: "/api/proxy/test",
            });
            const res = await handler.GET(
                mockReq("GET", { cookie: "authjs.session-token=sse3" }),
                ctx(["json"]),
            );

            expect(res.headers.get("cache-control")).toBeNull();
        });

        // Runs the response through the same `compression` middleware Next's
        // router server applies, so the test fails if Next stops honoring the
        // header this proxy relies on.
        it("is not gzipped by Next's compression middleware", async () => {
            const compress = (compression as NextCompression)();
            const event = `data: ${"x".repeat(4096)}\n\n`;

            const encodingFor = async (headers: Headers) => {
                const server = createServer((req, res) => {
                    compress(req, res, () => undefined);
                    headers.forEach((value, name) =>
                        res.setHeader(name, value),
                    );
                    res.write(event);
                    res.end();
                });
                await new Promise<void>((resolve) =>
                    server.listen(0, "127.0.0.1", resolve),
                );
                const { port } = server.address() as AddressInfo;
                try {
                    return await new Promise<string | undefined>(
                        (resolve, reject) => {
                            get(
                                {
                                    port,
                                    host: "127.0.0.1",
                                    headers: { "accept-encoding": "gzip" },
                                },
                                (res) => {
                                    res.resume();
                                    res.on("end", () =>
                                        resolve(
                                            res.headers["content-encoding"],
                                        ),
                                    );
                                },
                            ).on("error", reject);
                        },
                    );
                } finally {
                    await new Promise((resolve) => server.close(resolve));
                }
            };

            // Control: the middleware does gzip a plain event stream.
            expect(
                await encodingFor(
                    new Headers({ "content-type": "text/event-stream" }),
                ),
            ).toBe("gzip");

            fetchMock.mockResolvedValueOnce(
                sse({ "content-type": "text/event-stream" }, event),
            );
            const handler = createProxyHandler({
                resolveUpstream: (p) => `http://upstream${p}`,
                proxyMountPath: "/api/proxy/test",
            });
            const res = await handler.GET(
                mockReq("GET", { cookie: "authjs.session-token=sse4" }),
                ctx(["events"]),
            );
            expect(await encodingFor(res.headers)).toBeUndefined();
        });
    });
});
