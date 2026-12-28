/** @jest-environment node */
import { NextRequest } from "next/server";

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

const run = async (
    path: string,
    status: string,
    extra: Record<string, unknown> = {},
) => {
    const req = new NextRequest(
        `https://app.example.test${path}`,
    ) as NextRequest & {
        auth: unknown;
    };
    req.auth = { user: { status, accessToken: "t", ...extra } };
    return (await (proxy as any)(req)) as Response;
};

const location = (response: Response) => response.headers.get("location");

// The confirm page sets the password and signs in again with it, from a
// session that is either waiting on the confirmation or already active.
describe("proxy — confirming an email from a signed-in session", () => {
    it.each(["pending_email", "active"])(
        "lets a %s session reach Auth.js's own routes",
        async (status) => {
            for (const path of [
                "/api/auth/providers",
                "/api/auth/csrf",
                "/api/auth/callback/credentials",
                "/api/auth/session",
            ]) {
                expect(location(await run(path, status))).toBeNull();
            }
        },
    );

    it("lets an active session open a confirmation link", async () => {
        expect(
            location(await run("/confirm-email?token=abc", "active")),
        ).toBeNull();
    });

    it("lets an active session with unverified email reach the confirm page", async () => {
        expect(
            location(
                await run("/confirm-email", "active", { emailVerified: false }),
            ),
        ).toBeNull();
    });

    it("still sends an active session away from the confirm page without a link", async () => {
        expect(location(await run("/confirm-email", "active"))).toBe(
            "https://app.example.test/settings",
        );
    });

    it("still sends an active session away from sign-in", async () => {
        expect(location(await run("/sign-in", "active"))).toBe(
            "https://app.example.test/settings",
        );
    });

    it("still holds a pending session on the confirm page", async () => {
        expect(location(await run("/settings", "pending_email"))).toBe(
            "https://app.example.test/confirm-email",
        );
    });
});
