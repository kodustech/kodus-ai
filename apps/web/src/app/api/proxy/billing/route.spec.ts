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
    };

    beforeEach(() => {
        authMock.mockReset();
        authMock.mockResolvedValue({ user: { organizationId: OWN_ORG } });
        createUrlMock.mockClear();
        fetchMock = jest
            .fn()
            .mockResolvedValue(new Response("ok", { status: 200 }));
        global.fetch = fetchMock as any;
        process.env.WEB_HOSTNAME_BILLING = "billing.internal";
        process.env.WEB_PORT_BILLING = "3992";
        delete process.env.GLOBAL_BILLING_CONTAINER_NAME;
    });

    afterEach(() => {
        global.fetch = originalFetch;
    });

    afterAll(() => {
        process.env.WEB_HOSTNAME_BILLING = ENV_ORIG.host;
        process.env.WEB_PORT_BILLING = ENV_ORIG.port;
        process.env.GLOBAL_BILLING_CONTAINER_NAME = ENV_ORIG.container;
    });

    it("GET: rewrites to the internal billing host + port", async () => {
        await GET(
            mockReq("GET", { search: "?org=abc" }),
            ctx(["license", "users"]),
        );
        const [url] = fetchMock.mock.calls[0];
        expect(url).toBe(
            "http://billing.internal:3992/api/billing/license/users?org=abc",
        );
    });

    it("resolves localhost to GLOBAL_BILLING_CONTAINER_NAME", async () => {
        process.env.WEB_HOSTNAME_BILLING = "localhost";
        process.env.GLOBAL_BILLING_CONTAINER_NAME = "my-billing";
        await GET(mockReq("GET"), ctx(["status"]));
        const [url] = fetchMock.mock.calls[0];
        expect(url).toBe("http://my-billing:3992/api/billing/status");
    });

    it("passes through upstream status and body", async () => {
        fetchMock.mockResolvedValueOnce(
            new Response("upstream error", { status: 502 }),
        );
        const res = await GET(mockReq("GET"), ctx(["x"]));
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

    // 2026-11-30: the proxy forwarded anonymous requests for any org, so
    // app.kodus.io/api/proxy/billing/users-with-license?organizationId=<any>
    // answered 200 with no session, and assign-license / migrate-to-free /
    // portal would have taken any organizationId too.
    describe("tenant guard", () => {
        const status = (res: Response) => res.status;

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
                "form body",
                "POST",
                ["assign-license"],
                "",
                `organizationId=${OTHER_ORG}&teamId=t`,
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
                expect(headers.get("x-kodus-signature")).toMatch(
                    /^[0-9a-f]{64}$/,
                );
                expect(headers.get("x-kodus-timestamp")).toMatch(/^\d+$/);
            } finally {
                process.env.API_BILLING_WEBHOOK_SECRET = prev;
            }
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
