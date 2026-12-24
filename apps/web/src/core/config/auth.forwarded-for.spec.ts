import type { NextAuthConfig } from "next-auth";

/**
 * NextAuth signs in from this server. Unless it passes on the browser's
 * X-Forwarded-For, the API's rate limit sees this server for every user
 * (apps/api/src/rate-limit/client-ip.ts).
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

const loginEmailPassword = jest.fn();
const refreshAccessToken = jest.fn();
jest.mock("src/lib/auth/fetchers", () => ({
    loginOAuth: jest.fn(),
    loginEmailPassword: (...args: unknown[]) => loginEmailPassword(...args),
    refreshAccessToken: (...args: unknown[]) => refreshAccessToken(...args),
}));

const FORWARDED = "198.51.100.1, 203.0.113.9";

const provider = (id: string) =>
    (config.providers as any[]).find((p) => p.id === id);

const browserRequest = (forwardedFor?: string) =>
    new Request("http://web.test/api/auth/callback/credentials", {
        method: "POST",
        headers: forwardedFor ? { "x-forwarded-for": forwardedFor } : {},
    });

describe("NextAuth passes on the browser's X-Forwarded-For", () => {
    beforeAll(async () => {
        await import("./auth");
    });

    beforeEach(() => {
        loginEmailPassword.mockReset().mockResolvedValue({ data: {} });
        refreshAccessToken
            .mockReset()
            .mockResolvedValue({ accessToken: "a", refreshToken: "r" });
    });

    it("on email and password sign-in", async () => {
        await provider("credentials").authorize(
            { email: "x@y.z", password: "p" },
            browserRequest(FORWARDED),
        );

        expect(loginEmailPassword).toHaveBeenCalledWith(
            { email: "x@y.z", password: "p" },
            FORWARDED,
        );
    });

    it("on the SSO handoff", async () => {
        await provider("sso").authorize(
            { refreshToken: "handoff" },
            browserRequest(FORWARDED),
        );

        expect(refreshAccessToken).toHaveBeenCalledWith(
            { refreshToken: "handoff" },
            FORWARDED,
        );
    });

    it("sends none when the browser's request had none", async () => {
        await provider("credentials").authorize(
            { email: "x@y.z", password: "p" },
            browserRequest(),
        );

        expect(loginEmailPassword).toHaveBeenCalledWith(
            { email: "x@y.z", password: "p" },
            null,
        );
    });
});
