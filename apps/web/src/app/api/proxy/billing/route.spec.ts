import { createHmac } from "crypto";

import { GUARD_BODY_LIMIT_BYTES } from "../_lib/create-proxy-handler";
import { GET, POST } from "./[...path]/route";

/**
 * /api/proxy/billing/[...path]/route.ts — forwards browser fetches to
 * the internal billing service.
 */

jest.mock("server-only", () => ({}), { virtual: true });

const createUrlMock = jest.fn(
    (host: string, port: string, path: string) =>
        `http://${host}:${port}${path}`,
);
jest.mock("src/core/utils/helpers", () => ({
    createUrl: (...args: unknown[]) => (createUrlMock as any)(...args),
}));

// The proxy now requires a session and binds the request to its org.
const authMock = jest.fn();
jest.mock("src/core/config/auth", () => ({
    auth: () => authMock(),
}));

// What the API answers when asked whether the caller manages billing.
const canAccessMock = jest.fn();
jest.mock("@services/permissions/fetch", () => ({
    canAccess: (...args: unknown[]) => canAccessMock(...args),
}));

const OWN_ORG = "11111111-1111-1111-1111-111111111111";
const OTHER_ORG = "22222222-2222-2222-2222-222222222222";

function mockReq(
    method: string,
    init?: { search?: string; body?: any; headers?: Record<string, string> },
): any {
    const headers = new Headers({
        host: "app.example.com",
        cookie: "auth=abc",
        ...(init?.headers ?? {}),
    });
    const text =
        typeof init?.body === "string" ? init.body : init?.body ? "" : "";
    return {
        method,
        headers,
        body: init?.body ?? null,
        text: async () => text,
        nextUrl: { search: init?.search ?? "" },
    };
}

function ctx(path: string[]) {
    return { params: Promise.resolve({ path }) };
}

describe("/api/proxy/billing/[...path]", () => {
    const originalFetch = global.fetch;
    let fetchMock: jest.Mock;
    const ENV_ORIG = {
        host: process.env.WEB_HOSTNAME_BILLING,
        port: process.env.WEB_PORT_BILLING,
        container: process.env.GLOBAL_BILLING_CONTAINER_NAME,
        secret: process.env.API_BILLING_WEBHOOK_SECRET,
    };

    beforeEach(() => {
        authMock.mockReset();
        authMock.mockResolvedValue({ user: { organizationId: OWN_ORG } });
        canAccessMock.mockReset();
        canAccessMock.mockResolvedValue(true);
        createUrlMock.mockClear();
        fetchMock = jest
            .fn()
            .mockResolvedValue(new Response("ok", { status: 200 }));
        global.fetch = fetchMock as any;
        process.env.WEB_HOSTNAME_BILLING = "billing.internal";
        process.env.WEB_PORT_BILLING = "3992";
        delete process.env.GLOBAL_BILLING_CONTAINER_NAME;
        // The proxy refuses tenant routes it cannot sign (fail closed).
        process.env.API_BILLING_WEBHOOK_SECRET = "test-secret";
    });

    afterEach(() => {
        global.fetch = originalFetch;
    });

    afterAll(() => {
        process.env.WEB_HOSTNAME_BILLING = ENV_ORIG.host;
        process.env.WEB_PORT_BILLING = ENV_ORIG.port;
        process.env.GLOBAL_BILLING_CONTAINER_NAME = ENV_ORIG.container;
        process.env.API_BILLING_WEBHOOK_SECRET = ENV_ORIG.secret;
    });

    it("GET: rewrites to the internal billing host + port", async () => {
        await GET(
            mockReq("GET", { search: `?organizationId=${OWN_ORG}` }),
            ctx(["license", "users"]),
        );
        const [url] = fetchMock.mock.calls[0];
        expect(url).toBe(
            `http://billing.internal:3992/api/billing/license/users?organizationId=${OWN_ORG}`,
        );
    });

    it("resolves localhost to GLOBAL_BILLING_CONTAINER_NAME", async () => {
        process.env.WEB_HOSTNAME_BILLING = "localhost";
        process.env.GLOBAL_BILLING_CONTAINER_NAME = "my-billing";
        await GET(mockReq("GET"), ctx(["plans"]));
        const [url] = fetchMock.mock.calls[0];
        expect(url).toBe("http://my-billing:3992/api/billing/plans");
    });

    it("passes through upstream status and body", async () => {
        fetchMock.mockResolvedValueOnce(
            new Response("upstream error", { status: 502 }),
        );
        const res = await GET(mockReq("GET"), ctx(["plans"]));
        expect(res.status).toBe(502);
    });

    // Regression: the billing route must always tell createUrl it's an
    // internal hop. Before `{ internal: true }` existed, the proxy
    // relied on a `containerName: hostName` trick to dodge createUrl's
    // self-hosted branch; without either signal, the helper produced
    // an https/no-port URL and ECONNREFUSED'd at port 443.
    it("flags the createUrl call as internal so http+port is forced", async () => {
        process.env.WEB_HOSTNAME_BILLING = "localhost";
        process.env.GLOBAL_BILLING_CONTAINER_NAME = "my-billing";
        await GET(mockReq("GET"), ctx(["trial"]));
        const [, , , options] = createUrlMock.mock.calls[0];
        expect(options).toEqual({ internal: true });
    });

    it("stays internal even when the hostname is not localhost-resolved", async () => {
        process.env.WEB_HOSTNAME_BILLING = "billing.internal";
        await GET(mockReq("GET"), ctx(["status"]));
        const [, , , options] = createUrlMock.mock.calls[0];
        expect(options).toEqual({ internal: true });
    });

    // A session is required and every organizationId the request names must
    // be the session's.
    describe("role guard", () => {
        const ownOrgBody = JSON.stringify({
            organizationId: OWN_ORG,
            teamId: "team-1",
        });

        it.each([
            ["a plan change", "POST", ["migrate-to-free"]],
            ["a trial start", "POST", ["trial"]],
            ["a checkout", "POST", ["create-checkout-session"]],
            ["a seat change", "POST", ["assign-license"]],
            ["the billing portal link", "GET", ["portal", OWN_ORG, "team-1"]],
            ["a route the app does not call", "GET", ["anything-else"]],
        ])(
            "refuses %s from a member who does not manage billing, without calling billing",
            async (_label, method, path) => {
                canAccessMock.mockResolvedValue(false);

                const res =
                    method === "POST"
                        ? await POST(
                              mockReq("POST", { body: ownOrgBody }),
                              ctx(path),
                          )
                        : await GET(
                              mockReq("GET", {
                                  search: `?organizationId=${OWN_ORG}`,
                              }),
                              ctx(path),
                          );

                expect(res.status).toBe(403);
                expect(canAccessMock).toHaveBeenCalledWith(
                    "billing",
                    "update",
                );
                expect(fetchMock).not.toHaveBeenCalled();
            },
        );

        it("refuses when the permission cannot be read", async () => {
            jest.spyOn(console, "error").mockImplementation(() => undefined);
            canAccessMock.mockRejectedValue(new Error("down"));

            const res = await POST(
                mockReq("POST", { body: ownOrgBody }),
                ctx(["migrate-to-free"]),
            );

            expect(res.status).toBe(403);
            expect(fetchMock).not.toHaveBeenCalled();
        });

        it("forwards a plan change from a caller who manages billing", async () => {
            canAccessMock.mockResolvedValue({ canAccess: true });

            const res = await POST(
                mockReq("POST", { body: ownOrgBody }),
                ctx(["migrate-to-free"]),
            );

            expect(res.status).toBe(200);
            expect(fetchMock).toHaveBeenCalledTimes(1);
        });

        it.each([["plans"], ["trial-terms"]])(
            "answers the %s catalogue to every member, without asking for a role",
            async (route) => {
                canAccessMock.mockResolvedValue(false);

                const res = await GET(mockReq("GET"), ctx([route]));

                expect(res.status).toBe(200);
                expect(canAccessMock).not.toHaveBeenCalled();
                expect(fetchMock).toHaveBeenCalledTimes(1);
            },
        );

        it("does not ask for a role when the request names another organization", async () => {
            const res = await POST(
                mockReq("POST", {
                    body: JSON.stringify({ organizationId: OTHER_ORG }),
                }),
                ctx(["migrate-to-free"]),
            );

            expect(res.status).toBe(403);
            expect(canAccessMock).not.toHaveBeenCalled();
        });
    });

    describe("tenant guard", () => {
        const status = (res: Response) => res.status;

        it.each([
            ["names no organization", "?teamId=team-1"],
            ["names it under a bracketed key", "?[organizationId]=org-b"],
            [
                "names it twice",
                `?organizationId=${OWN_ORG}&organizationId=${OWN_ORG}`,
            ],
            [
                "adds a bracketed key to its own",
                `?organizationId=${OWN_ORG}&x[organizationId]=org-b`,
            ],
        ])("refuses a read that %s, without calling billing", async (_l, search) => {
            const res = await GET(
                mockReq("GET", { search }),
                ctx(["users-with-license"]),
            );

            expect(res.status).toBe(403);
            expect(fetchMock).not.toHaveBeenCalled();
        });

        it("refuses a request with no session, without calling billing", async () => {
            authMock.mockResolvedValue(null);
            const res = await GET(
                mockReq("GET", { search: `?organizationId=${OWN_ORG}` }),
                ctx(["users-with-license"]),
            );
            expect(status(res)).toBe(401);
            expect(fetchMock).not.toHaveBeenCalled();
        });

        it.each([
            [
                "query",
                "GET",
                ["users-with-license"],
                `?organizationId=${OTHER_ORG}&teamId=t`,
                undefined,
            ],
            [
                "bracketed query",
                "GET",
                ["validate-org-license"],
                `?organizationId[]=${OTHER_ORG}`,
                undefined,
            ],
            [
                "portal path",
                "GET",
                ["portal", OTHER_ORG, "team-1"],
                "",
                undefined,
            ],
            [
                "JSON body",
                "POST",
                ["migrate-to-free"],
                "",
                JSON.stringify({ organizationId: OTHER_ORG, teamId: "t" }),
            ],
            [
                "JSON body as an array",
                "POST",
                ["migrate-to-free"],
                "",
                JSON.stringify({ organizationId: [OTHER_ORG] }),
            ],
            [
                "JSON body as an object with no string form",
                "POST",
                ["migrate-to-free"],
                "",
                JSON.stringify({ organizationId: { toString: null } }),
            ],
        ])(
            "refuses another org's id in the %s",
            async (_where, method, path, search, body) => {
                const handler = method === "GET" ? GET : POST;
                const res = await handler(
                    mockReq(method as string, {
                        search: search as string,
                        body,
                    }),
                    ctx(path as string[]),
                );
                expect(status(res)).toBe(403);
                expect(fetchMock).not.toHaveBeenCalled();
            },
        );

        it.each([
            ["a form body", `organizationId=${OTHER_ORG}&teamId=t`, {}],
            [
                "a bracketed form body",
                `organizationId[0]=${OTHER_ORG}&teamId=t`,
                {},
            ],
            [
                "UTF-16 JSON",
                Buffer.from(
                    JSON.stringify({ organizationId: OTHER_ORG }),
                    "utf16le",
                ).toString("utf8"),
                { "content-type": "application/json; charset=utf-16le" },
            ],
            [
                "UTF-32 JSON",
                Buffer.from(
                    [...JSON.stringify({ organizationId: OTHER_ORG })]
                        .map((c) => c + "\u0000\u0000\u0000")
                        .join(""),
                ).toString("utf8"),
                { "content-type": "application/json; charset=utf-32le" },
            ],
        ])(
            "refuses a body that is not UTF-8 JSON (%s), without calling billing",
            async (_kind, body, headers) => {
                const res = await POST(
                    mockReq("POST", { body, headers }),
                    ctx(["assign-license"]),
                );
                expect(status(res)).toBe(415);
                expect(fetchMock).not.toHaveBeenCalled();
            },
        );

        it("forwards the body as the JSON the guard read, whatever type the browser declared", async () => {
            const prev = process.env.API_BILLING_WEBHOOK_SECRET;
            process.env.API_BILLING_WEBHOOK_SECRET = "shared-secret";
            try {
                // JSON naming its own org, whose text read as a form would
                // name another one.
                const body = JSON.stringify({
                    organizationId: OWN_ORG,
                    note: `&organizationId=${OTHER_ORG}&x=`,
                });
                await POST(
                    mockReq("POST", {
                        body,
                        headers: {
                            "content-type":
                                "application/x-www-form-urlencoded; charset=utf-16",
                            "content-encoding": "gzip",
                            "content-length": "9999",
                        },
                    }),
                    ctx(["migrate-to-free"]),
                );

                const [, init] = fetchMock.mock.calls[0];
                const headers = init.headers as Headers;
                expect(init.body).toBe(body);
                expect(headers.get("content-type")).toBe("application/json");
                expect(headers.get("content-encoding")).toBeNull();
                // The length of what is sent is set by fetch, not copied.
                expect(headers.get("content-length")).toBeNull();
            } finally {
                process.env.API_BILLING_WEBHOOK_SECRET = prev;
            }
        });

        it.each([
            [[`portal%5C${OTHER_ORG}%5Cteam-1`]],
            [[`portal\\${OTHER_ORG}\\team-1`]],
            [["portal", `${OTHER_ORG}%5Cteam-1`]],
        ])(
            "does not forward a portal path that names a tenant with backslashes %j",
            async (path) => {
                const res = await GET(mockReq("GET"), ctx(path));
                expect(status(res)).toBe(404);
                expect(fetchMock).not.toHaveBeenCalled();
            },
        );

        it("refuses a portal path still percent-encoded after the decoding limit", async () => {
            // "/" encoded once, then "%" encoded five more times. The proxy
            // refuses it before the tenant guard reads it; the guard's own
            // refusal is in claimed-organization-ids.spec.ts.
            const res = await GET(
                mockReq("GET"),
                ctx([`portal%252525252F${OTHER_ORG}`, "team-1"]),
            );
            expect(status(res)).toBe(404);
            expect(fetchMock).not.toHaveBeenCalled();
        });

        it("reads the tenant of a portal path whose separator is percent-encoded", async () => {
            const res = await GET(
                mockReq("GET"),
                ctx([`portal%2F${OTHER_ORG}`, "team-1"]),
            );
            expect(status(res)).toBe(403);
            expect(fetchMock).not.toHaveBeenCalled();
        });

        it("refuses a malformed portal path before reading any org id", async () => {
            const res = await GET(
                mockReq("GET"),
                ctx(["portal", "%E0%A4%A", "team-1"]),
            );
            expect(status(res)).toBe(404);
            expect(fetchMock).not.toHaveBeenCalled();
        });

        it("refuses a query smuggled into the path, which the tenant check cannot read", async () => {
            const res = await GET(
                mockReq("GET"),
                ctx([`users-with-license?organizationId=${OTHER_ORG}`]),
            );
            expect(status(res)).toBe(404);
            expect(fetchMock).not.toHaveBeenCalled();
        });

        it("forwards its own org's request, signed over the exact bytes sent", async () => {
            const prev = process.env.API_BILLING_WEBHOOK_SECRET;
            process.env.API_BILLING_WEBHOOK_SECRET = "shared-secret";
            try {
                const body = JSON.stringify({
                    organizationId: OWN_ORG,
                    teamId: "t",
                });
                await POST(mockReq("POST", { body }), ctx(["migrate-to-free"]));

                const [, init] = fetchMock.mock.calls[0];
                expect(init.body).toBe(body);
                const headers = init.headers as Headers;
                const timestamp = headers.get("x-kodus-timestamp")!;
                expect(timestamp).toMatch(/^\d+$/);
                // The exact HMAC billing recomputes over what was forwarded.
                expect(headers.get("x-kodus-signature")).toBe(
                    createHmac("sha256", "shared-secret")
                        .update(
                            [
                                "POST",
                                "/api/billing/migrate-to-free",
                                "",
                                timestamp,
                                body,
                            ].join("\n"),
                        )
                        .digest("hex"),
                );
            } finally {
                process.env.API_BILLING_WEBHOOK_SECRET = prev;
            }
        });

        it("refuses to forward a tenant route unsigned when the secret is missing", async () => {
            const prev = {
                hook: process.env.API_BILLING_WEBHOOK_SECRET,
                token: process.env.API_CREDITS_SERVICE_TOKEN,
            };
            delete process.env.API_BILLING_WEBHOOK_SECRET;
            delete process.env.API_CREDITS_SERVICE_TOKEN;
            try {
                const res = await GET(
                    mockReq("GET", { search: `?organizationId=${OWN_ORG}` }),
                    ctx(["users-with-license"]),
                );
                expect(status(res)).toBe(503);
                expect(fetchMock).not.toHaveBeenCalled();
            } finally {
                process.env.API_BILLING_WEBHOOK_SECRET = prev.hook;
                process.env.API_CREDITS_SERVICE_TOKEN = prev.token;
            }
        });

        it("refuses a body over the limit before reading the session", async () => {
            const res = await POST(
                mockReq("POST", {
                    body: "x",
                    headers: {
                        "content-length": String(GUARD_BODY_LIMIT_BYTES + 1),
                    },
                }),
                ctx(["assign-license"]),
            );
            expect(status(res)).toBe(413);
            expect(authMock).not.toHaveBeenCalled();
            expect(fetchMock).not.toHaveBeenCalled();
        });

        it("never forwards a signature the browser sent", async () => {
            const prev = process.env.API_BILLING_WEBHOOK_SECRET;
            delete process.env.API_BILLING_WEBHOOK_SECRET;
            delete process.env.API_CREDITS_SERVICE_TOKEN;
            try {
                await GET(
                    mockReq("GET", {
                        headers: {
                            "x-kodus-signature": "forged",
                            "x-kodus-timestamp": "1",
                        },
                    }),
                    ctx(["plans"]),
                );
                const headers = fetchMock.mock.calls[0][1].headers as Headers;
                expect(headers.get("x-kodus-signature")).toBeNull();
                expect(headers.get("x-kodus-timestamp")).toBeNull();
            } finally {
                process.env.API_BILLING_WEBHOOK_SECRET = prev;
            }
        });
    });
});
