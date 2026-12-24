import type { NextAuthConfig } from "next-auth";

/**
 * After signing in or out the browser is sent to a path of this app, whatever
 * the request named.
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

const BASE = "https://app.example.com";

const target = (url: string) =>
    (config.callbacks!.redirect as any)({ url, baseUrl: BASE });

describe("NextAuth redirect callback", () => {
    beforeAll(async () => {
        await import("./auth");
    });

    it.each([
        ["/settings", "/settings"],
        ["/sign-in?reason=expired", "/sign-in?reason=expired"],
        [`${BASE}/setup/github?installation_id=42`, "/setup/github?installation_id=42"],
        ["http://kodus-web:3000/library", "/library"],
    ])("sends %s to the path %s", async (url, expected) => {
        expect(await target(url)).toBe(expected);
    });

    it.each([
        "javascript:void(0)",
        " JavaScript:void(0)",
        "data:text/html,<p>x</p>",
        "https://other.example/after",
        "//other.example/after",
        "/\\other.example/after",
        "https://other.example//third.example/after",
    ])("keeps %j inside the app", async (url) => {
        const answered = await target(url);

        expect(answered.startsWith("/")).toBe(true);
        expect(new URL(answered, BASE).origin).toBe(BASE);
    });
});
