/** @jest-environment node */
import { NextRequest } from "next/server";

import { proxy } from "./proxy";

jest.mock("./core/config/auth", () => ({
    auth: (handler: unknown) => handler,
}));
jest.mock("./core/utils/permissions", () => ({
    handleAuthenticated: jest.fn(),
}));

const signedOut = async (path: string) => {
    const req = new NextRequest(`https://app.example.test${path}`);
    const response = (await (proxy as any)(req)) as Response;
    return new URL(response.headers.get("location")!);
};

describe("proxy — a chat link opened while signed out", () => {
    it("comes back to the link after signing in", async () => {
        const to = await signedOut("/chat/link?token=abc");
        expect(to.pathname).toBe("/sign-in");
        expect(to.searchParams.get("callbackUrl")).toBe("/chat/link?token=abc");
    });

    it("leaves every other page as it was", async () => {
        const to = await signedOut("/settings/git?x=1");
        expect(`${to.pathname}${to.search}`).toBe("/sign-in");
    });
});
