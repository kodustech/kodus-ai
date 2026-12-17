import type { NextAuthConfig } from "next-auth";

/** Where the browser goes after signing in or out. */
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
jest.mock("src/lib/auth/fetchers", () => ({
    loginOAuth: jest.fn(),
    loginEmailPassword: jest.fn(),
    refreshAccessToken: jest.fn(),
}));

const PUBLIC = "https://app.example.test";
const INTERNAL = "http://localhost:3000";

const redirect = (url: string, baseUrl = PUBLIC) =>
    config.callbacks!.redirect!({ url, baseUrl });

describe("auth redirect callback", () => {
    beforeAll(async () => {
        await import("./auth");
    });

    it.each([
        "/",
        "/setup",
        "/pull-requests?page=2&q=a%20b#top",
        "/sign-in?reason=invite-only",
        "/sign-in?reason=removed&callbackUrl=%2Fgithub-integration%3Finstallation_id%3D42",
    ])("keeps %p, whatever origin the server sees", async (path) => {
        expect(await redirect(path)).toBe(path);
        expect(await redirect(path, INTERNAL)).toBe(path);
    });

    it("turns a URL of this site into its path", async () => {
        expect(await redirect(`${PUBLIC}/cockpit?a=1#b`)).toBe(
            "/cockpit?a=1#b",
        );
        expect(await redirect(PUBLIC)).toBe("/");
    });

    it.each([
        "https://other.example/x",
        "//other.example/x",
        "/\\other.example/x",
        "/\t/other.example/x",
        "/.//other.example/x",
        "javascript:void(0)",
        "data:text/html,x",
        "https://[",
        "",
    ])("goes to the home page for %p", async (url) => {
        expect(await redirect(url)).toBe("/");
        expect(await redirect(url, INTERNAL)).toBe("/");
    });
});
