import type { NextAuthConfig } from "next-auth";

/**
 * The SSO handoff tokens come from the browser: the session holds only the
 * tokens the API answers with when it exchanges the refresh token.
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

const authorizeSso = (credentials: Record<string, unknown>) => {
    const provider = (config.providers as any[]).find((p) => p.id === "sso");
    return provider.authorize(credentials);
};

const signInWith = async (user: unknown) =>
    (config.callbacks!.jwt as any)({ token: {}, user });

describe("NextAuth sso provider — browser handoff", () => {
    beforeAll(async () => {
        await import("./auth");
    });

    beforeEach(() => {
        refreshAccessToken.mockReset();
        jest.spyOn(console, "error").mockImplementation(() => undefined);
    });

    it("opens no session from tokens the API does not accept", async () => {
        refreshAccessToken.mockRejectedValue(new Error("invalid"));

        const user = await authorizeSso({
            accessToken: jwt({ organizationId: VICTIM_ORG, exp: farFuture }),
            refreshToken: "forged-refresh",
        });

        expect(user).toBeNull();
        expect(refreshAccessToken).toHaveBeenCalledWith(
            { refreshToken: "forged-refresh" },
            undefined,
        );
    });

    it("keeps the tokens the API answers with, never the browser's access token", async () => {
        const issued = jwt({ organizationId: OWN_ORG, exp: farFuture });
        refreshAccessToken.mockResolvedValue({
            accessToken: issued,
            refreshToken: "rotated-refresh",
        });

        const user = await authorizeSso({
            accessToken: jwt({ organizationId: VICTIM_ORG, exp: farFuture }),
            refreshToken: "handoff-refresh",
        });
        const token = await signInWith(user);

        expect(user).toEqual({
            accessToken: issued,
            refreshToken: "rotated-refresh",
        });
        expect(token.organizationId).toBe(OWN_ORG);
    });

    it("refuses a handoff without a refresh token", async () => {
        await expect(
            authorizeSso({
                accessToken: jwt({ organizationId: VICTIM_ORG }),
            }),
        ).resolves.toBeNull();
        expect(refreshAccessToken).not.toHaveBeenCalled();
    });
});
