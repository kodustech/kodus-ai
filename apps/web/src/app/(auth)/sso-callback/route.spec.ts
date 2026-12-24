import { GET } from "./route";

const { AuthError } = jest.requireMock("next-auth") as {
    AuthError: new (type: string) => Error;
};

/**
 * /sso-callback exchanges the handoff cookie on the server: the tokens never
 * pass through a script in the page.
 */
const jar = { get: jest.fn(), set: jest.fn() };
const requestHeaders = new Map<string, string>();
const signIn = jest.fn();
const redirect = jest.fn((to: string) => {
    throw Object.assign(new Error("NEXT_REDIRECT"), { to });
});

jest.mock("next/headers", () => ({
    cookies: async () => jar,
    headers: async () => ({
        get: (name: string) => requestHeaders.get(name) ?? null,
    }),
}));
jest.mock("next/navigation", () => ({
    redirect: (to: string) => redirect(to),
}));
jest.mock("next-auth", () => ({
    AuthError: class AuthError extends Error {
        constructor(readonly type: string) {
            super(type);
        }
    },
}));
jest.mock("src/core/config/auth", () => ({
    signIn: (...args: unknown[]) => signIn(...args),
}));

const handoff = (value: object | string | undefined) =>
    jar.get.mockReturnValue(
        value === undefined
            ? undefined
            : {
                  value:
                      typeof value === "string" ? value : JSON.stringify(value),
              },
    );

const whereTo = async () => {
    try {
        await GET();
    } catch (e) {
        return (e as { to?: string }).to ?? (e as Error).message;
    }
    return "no redirect";
};

describe("GET /sso-callback", () => {
    const env = process.env.WEB_NODE_ENV;
    const apiUrl = process.env.API_URL;

    beforeEach(() => {
        jest.clearAllMocks();
        process.env.WEB_NODE_ENV = "production";
        process.env.API_URL = "https://api.kodus.io";
        requestHeaders.clear();
        requestHeaders.set("host", "app.kodus.io");
    });
    afterAll(() => {
        process.env.WEB_NODE_ENV = env;
        process.env.API_URL = apiUrl;
    });

    it("signs in on the server with the handoff tokens and removes the cookie", async () => {
        handoff({ accessToken: "a-1", refreshToken: "r-1" });
        signIn.mockImplementation(() => redirect("/"));

        expect(await whereTo()).toBe("/");
        expect(signIn).toHaveBeenCalledWith("sso", {
            accessToken: "a-1",
            refreshToken: "r-1",
            redirectTo: "/",
        });
        expect(jar.set).toHaveBeenCalledWith("sso_handoff", "", {
            domain: ".kodus.io",
            path: "/",
            maxAge: 0,
        });
    });

    it("reads a cookie value that is still URL-encoded", async () => {
        handoff(
            encodeURIComponent(
                JSON.stringify({ accessToken: "a-2", refreshToken: "r-2" }),
            ),
        );
        signIn.mockImplementation(() => redirect("/"));

        await whereTo();

        expect(signIn).toHaveBeenCalledWith(
            "sso",
            expect.objectContaining({ refreshToken: "r-2" }),
        );
    });

    it.each([
        [
            "a self-hosted install behind a proxy",
            "kodus.acme.co",
            "https://kodus-api.acme.co",
            ".acme.co",
        ],
        [
            "an install whose app and API share a deeper domain",
            "web.kodus.acme.co:443",
            "https://api.kodus.acme.co",
            ".kodus.acme.co",
        ],
        [
            "hosts that share no registrable domain",
            "kodus.acme.co",
            "https://api.example.com",
            undefined,
        ],
    ])(
        "removes the cookie on %s where the API set it",
        async (_label, forwardedHost, api, domain) => {
            process.env.API_URL = api;
            requestHeaders.set("host", "web:3000");
            requestHeaders.set("x-forwarded-host", forwardedHost);
            handoff(undefined);

            await whereTo();

            expect(jar.set).toHaveBeenCalledWith("sso_handoff", "", {
                domain,
                path: "/",
                maxAge: 0,
            });
        },
    );

    it("removes a host-only cookie in development", async () => {
        process.env.WEB_NODE_ENV = "development";
        handoff(undefined);

        await whereTo();

        expect(jar.set).toHaveBeenCalledWith("sso_handoff", "", {
            domain: undefined,
            path: "/",
            maxAge: 0,
        });
    });

    it.each([
        ["no cookie", undefined],
        ["a cookie that is not JSON", "not-json"],
        ["no refresh token", { accessToken: "a-1" }],
    ])(
        "sends the browser to sign out with %s, without signing in",
        async (_l, value) => {
            handoff(value as any);

            expect(await whereTo()).toBe("/sign-out");
            expect(signIn).not.toHaveBeenCalled();
        },
    );

    it("sends a refused exchange to the error page", async () => {
        handoff({ accessToken: "a-1", refreshToken: "r-1" });
        signIn.mockRejectedValue(new AuthError("CredentialsSignin"));

        expect(await whereTo()).toBe("/error?error=CredentialsSignin");
    });

    it("passes on an error that is not the sign-in's", async () => {
        handoff({ accessToken: "a-1", refreshToken: "r-1" });
        signIn.mockRejectedValue(new Error("boom"));

        expect(await whereTo()).toBe("boom");
    });
});
