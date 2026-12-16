/** @jest-environment node */
import { NextRequest } from "next/server";

import { CHECKOUT_RETURN_PATH } from "./features/ee/subscription/_utils/checkout-return";
import { proxy } from "./proxy";

jest.mock("./core/config/auth", () => ({
    auth: (handler: unknown) => handler,
}));
jest.mock("./core/utils/permissions", () => ({
    handleAuthenticated: (
        _req: unknown,
        _path: unknown,
        _session: unknown,
        next: unknown,
    ) => next,
}));

const run = async (path: string) => {
    const req = new NextRequest(`https://app.example.test${path}`) as NextRequest & {
        auth: unknown;
    };
    req.auth = { user: { status: "active", accessToken: "t" } };
    return (await (proxy as any)(req)) as Response;
};

describe("proxy — checkout success return", () => {
    it("redirects before the setup layout can send an onboarded org to /", async () => {
        const response = await run("/setup/subscription/success");
        expect(response.headers.get("location")).toBe(
            `https://app.example.test${CHECKOUT_RETURN_PATH}`,
        );
    });

    it("leaves other setup routes alone", async () => {
        const response = await run("/setup/subscription");
        expect(response.headers.get("location")).toBeNull();
    });
});
