import type { NextAuthConfig } from "next-auth";

/**
 * Session update() takes no fields from the request body; it refreshes on
 * the server with the stored refresh token.
 */
let config: NextAuthConfig;

jest.mock("next-auth", () => ({
    __esModule: true,
    default: (c: NextAuthConfig) => {
        config = c;
        return {
            auth: jest.fn(),
            handlers: {},
            signIn: jest.fn(),
            unstable_update: jest.fn(),
            signOut: jest.fn(),
        };
    },
}));
jest.mock("next-auth/providers/credentials", () => ({
    __esModule: true,
    default: (p: object) => p,
}));
jest.mock("next-auth/providers/github", () => ({
    __esModule: true,
    default: (p: object) => p,
}));
jest.mock("next-auth/providers/gitlab", () => ({
    __esModule: true,
    default: (p: object) => p,
}));
jest.mock("next/headers", () => ({
    cookies: async () => ({ get: () => undefined }),
}));

const refreshAccessToken = jest.fn();
jest.mock("src/lib/auth/fetchers", () => ({
    loginOAuth: jest.fn(),
    loginEmailPassword: jest.fn(),
    refreshAccessToken: (...args: unknown[]) => refreshAccessToken(...args),
}));

const OWN_ORG = "11111111-1111-1111-1111-111111111111";
const VICTIM_ORG = "22222222-2222-2222-2222-222222222222";

/** An unsigned JWT: header.payload.signature, the signature is junk. */
const jwt = (payload: Record<string, unknown>) =>
    [
        Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url"),
        Buffer.from(JSON.stringify(payload)).toString("base64url"),
        "forged",
    ].join(".");

const farFuture = Math.floor(Date.now() / 1000) + 3600;

const runUpdate = (session: unknown) =>
    (config.callbacks!.jwt as any)({
        token: {
            accessToken: jwt({ organizationId: OWN_ORG, exp: farFuture }),
            refreshToken: "server-held-refresh",
            organizationId: OWN_ORG,
            role: "owner",
        },
        trigger: "update",
        session,
    });

describe("NextAuth jwt callback — session update", () => {
    beforeAll(async () => {
        await import("./auth");
    });

    beforeEach(() => {
        refreshAccessToken.mockReset();
        refreshAccessToken.mockResolvedValue({
            accessToken: jwt({
                organizationId: OWN_ORG,
                role: "owner",
                exp: farFuture,
            }),
            refreshToken: "rotated-refresh",
        });
    });

    it("ignores an organizationId and accessToken the browser sends", async () => {
        const token = await runUpdate({
            organizationId: VICTIM_ORG,
            role: "owner",
            accessToken: jwt({ organizationId: VICTIM_ORG, exp: farFuture }),
            refreshToken: "client-refresh",
        });

        expect(token.organizationId).toBe(OWN_ORG);
        expect(token.refreshToken).toBe("rotated-refresh");
        expect(refreshAccessToken).toHaveBeenCalledTimes(1);
        expect(refreshAccessToken).toHaveBeenCalledWith({
            refreshToken: "server-held-refresh",
        });
    });

    it("ends the session when the server-side refresh fails", async () => {
        refreshAccessToken.mockRejectedValue(new Error("revoked"));
        jest.spyOn(console, "error").mockImplementation(() => undefined);

        await expect(runUpdate({})).resolves.toBeNull();
    });
});
