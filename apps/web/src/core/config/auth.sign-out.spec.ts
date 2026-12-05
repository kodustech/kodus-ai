import type { NextAuthConfig } from "next-auth";

/**
 * Signing out of the web only clears the NextAuth session cookie. The API
 * refresh token kept in that session must be revoked too (POST /auth/logout),
 * otherwise it can still mint new access tokens after the user signed out.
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

const logout = jest.fn();
jest.mock("src/lib/auth/fetchers", () => ({
    logout: (...args: unknown[]) => logout(...args),
    loginOAuth: jest.fn(),
    loginEmailPassword: jest.fn(),
    refreshAccessToken: jest.fn(),
}));

const signOutEvent = (message: unknown) =>
    (config.events?.signOut as (m: unknown) => Promise<void>)(message);

describe("NextAuth signOut event", () => {
    beforeAll(async () => {
        // Loaded here, not imported: imports are hoisted above `config`.
        await import("./auth");
    });

    beforeEach(() => {
        jest.clearAllMocks();
    });

    it("revokes the session's refresh token in the API", async () => {
        logout.mockResolvedValue({ data: {} });

        await signOutEvent({
            token: { accessToken: "access", refreshToken: "refresh" },
        });

        expect(logout).toHaveBeenCalledWith({
            accessToken: "access",
            refreshToken: "refresh",
        });
    });

    it("does not call the API when the session has no refresh token", async () => {
        await signOutEvent({ token: null });
        await signOutEvent({ token: { accessToken: "access" } });

        expect(logout).not.toHaveBeenCalled();
    });

    it("still signs out when the revocation request fails", async () => {
        const consoleError = jest
            .spyOn(console, "error")
            .mockImplementation(() => {});
        logout.mockRejectedValue(new Error("401"));

        await expect(
            signOutEvent({
                token: { accessToken: "access", refreshToken: "refresh" },
            }),
        ).resolves.toBeUndefined();

        consoleError.mockRestore();
    });
});
