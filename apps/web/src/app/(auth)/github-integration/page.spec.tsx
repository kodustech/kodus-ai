import { isRedirectError } from "next/dist/client/components/redirect-error";
import { redirect } from "next/navigation";
import { getTeams } from "@services/teams/fetch";
import { auth } from "src/core/config/auth";

import GithubIntegrationPage from "./page";

jest.mock("next/dist/client/components/redirect-error", () => ({
    isRedirectError: jest.fn(),
}));
jest.mock("next/navigation", () => ({
    redirect: jest.fn(() => {
        throw new Error("NEXT_REDIRECT");
    }),
}));
jest.mock("next/headers", () => ({
    cookies: jest.fn(async () => ({ get: () => undefined })),
}));
jest.mock("@services/teams/fetch", () => ({ getTeams: jest.fn() }));
jest.mock("src/core/config/auth", () => ({ auth: jest.fn() }));
jest.mock("./component/github-integration", () => ({
    __esModule: true,
    default: () => null,
}));

const page = (installation_id?: string) =>
    GithubIntegrationPage({
        searchParams: Promise.resolve(
            installation_id ? { installation_id } : {},
        ),
    });

describe("the /github-integration page", () => {
    beforeEach(() => {
        jest.clearAllMocks();
        (auth as jest.Mock).mockResolvedValue({ user: { email: "a@b.c" } });
    });

    it("signs an expired session out and brings it back to this installation", async () => {
        const sessionRedirect = new Error("NEXT_REDIRECT /sign-out");
        (getTeams as jest.Mock).mockRejectedValue(sessionRedirect);
        (isRedirectError as unknown as jest.Mock).mockImplementation(
            (e) => e === sessionRedirect,
        );

        // The page's own redirect, not the session's one passing through.
        await expect(page("42")).rejects.toEqual(new Error("NEXT_REDIRECT"));
        expect(redirect).toHaveBeenCalledTimes(1);
        expect(redirect).toHaveBeenCalledWith(
            "/sign-out?callbackUrl=%2Fgithub-integration%3Finstallation_id%3D42",
        );
    });

    it("lets a failed team lookup reach the error page instead of reading it as no team", async () => {
        const failure = new Error("Network error: boom");
        (getTeams as jest.Mock).mockRejectedValue(failure);
        (isRedirectError as unknown as jest.Mock).mockReturnValue(false);

        await expect(page("42")).rejects.toBe(failure);
        expect(redirect).not.toHaveBeenCalled();
    });
});
