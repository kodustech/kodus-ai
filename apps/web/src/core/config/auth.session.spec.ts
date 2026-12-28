import type { NextAuthConfig } from "next-auth";
import { refreshAccessToken } from "src/lib/auth/fetchers";

/**
 * The session the browser can read (`/api/auth/session`, useSession) carries
 * the access token but never the refresh token; the server still renews with
 * the refresh token the encrypted session cookie holds.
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
jest.mock("src/lib/auth/fetchers", () => ({
    loginOAuth: jest.fn(),
    loginEmailPassword: jest.fn(),
    refreshAccessToken: jest.fn(),
}));

const jwtOf = (claims: object) =>
    `h.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.s`;

const token = {
    userId: "u-1",
    email: "member@example.com",
    status: "active",
    organizationId: "org-1",
    role: "owner",
    accessToken: jwtOf({ exp: 4102444800 }),
    refreshToken: "refresh-secret",
} as any;

describe("NextAuth session callback", () => {
    beforeAll(async () => {
        await import("./auth");
    });

    const session = () =>
        (config.callbacks!.session as any)({
            session: { expires: "2099-01-01T00:00:00.000Z", user: {} },
            token,
        });

    it("gives the browser the access token and the account fields", async () => {
        expect((await session()).user).toMatchObject({
            userId: "u-1",
            email: "member@example.com",
            organizationId: "org-1",
            role: "owner",
            accessToken: token.accessToken,
        });
    });

    it("never gives the browser the refresh token", async () => {
        const result = await session();

        expect(result.user).not.toHaveProperty("refreshToken");
        expect(JSON.stringify(result)).not.toContain("refresh-secret");
    });

    it("still renews on update with the refresh token the cookie holds", async () => {
        (refreshAccessToken as jest.Mock).mockResolvedValueOnce({
            accessToken: jwtOf({ exp: 4102444801 }),
            refreshToken: "refresh-next",
        });

        const renewed = await (config.callbacks!.jwt as any)({
            token,
            trigger: "update",
        });

        expect(refreshAccessToken).toHaveBeenCalledWith({
            refreshToken: "refresh-secret",
        });
        expect(renewed.refreshToken).toBe("refresh-next");
    });
});
