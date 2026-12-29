/** @jest-environment jsdom */
import { fireEvent, render } from "@testing-library/react";

import GithubIntegrationClient from "./github-integration";

const mockReplace = jest.fn();
const mockPush = jest.fn();
const mockSearch = { value: new URLSearchParams() };
jest.mock("next/navigation", () => ({
    useRouter: () => ({ replace: mockReplace, push: mockPush }),
    useSearchParams: () => mockSearch.value,
}));

const mockQuery = {
    value: { data: {}, isLoading: false, error: null } as {
        data: unknown;
        isLoading: boolean;
        error: unknown;
    },
};
jest.mock("@services/setup/hooks", () => ({
    useGetGithubIntegrationByInstallId: () => mockQuery.value,
}));
const mockStart = jest.fn(() => Promise.resolve());
jest.mock("@services/setup/github-installation-authorization", () => ({
    startGithubInstallationAuthorization: (...args: unknown[]) =>
        mockStart(...(args as [])),
}));
jest.mock("@services/codeManagement/fetch", () => ({
    createCodeManagementIntegration: jest.fn(),
}));
jest.mock("src/core/utils/axios", () => ({
    axiosAuthorized: { fetcher: jest.fn() },
}));
jest.mock("@components/ui/toaster/use-toast", () => ({ toast: jest.fn() }));
const mockGetCookie = jest.fn();
const mockSetCookie = jest.fn();
jest.mock("cookies-next/client", () => ({
    getCookie: (name: string) => mockGetCookie(name),
    setCookie: (...args: unknown[]) => mockSetCookie(...args),
    deleteCookie: jest.fn(),
}));

describe("GithubIntegrationClient", () => {
    beforeEach(() => {
        jest.clearAllMocks();
        mockQuery.value = { data: {}, isLoading: false, error: null };
        mockGetCookie.mockReturnValue(undefined);
    });

    it("starts GitHub's authorization for the team picked in settings", () => {
        mockSearch.value = new URLSearchParams({ installation_id: "42" });
        mockGetCookie.mockImplementation((name: string) =>
            name === "selectedTeam"
                ? JSON.stringify({ uuid: "team-1", name: "Team" })
                : undefined,
        );

        render(<GithubIntegrationClient />);

        expect(mockStart).toHaveBeenCalledWith(
            "42",
            "/github-integration?installation_id=42",
        );
    });

    it("shows why when GitHub's authorization was cancelled", () => {
        mockSearch.value = new URLSearchParams({
            installation_id: "42",
            github_error: "access_denied",
        });

        const { getByText } = render(<GithubIntegrationClient />);

        expect(getByText(/authorization was cancelled/)).toBeTruthy();
        expect(mockStart).not.toHaveBeenCalled();
    });

    it("says the authorization expired when the return path was lost", () => {
        mockSearch.value = new URLSearchParams({ github_error: "expired" });

        const { getByText } = render(<GithubIntegrationClient />);

        expect(getByText(/took too long/)).toBeTruthy();
    });

    it("offers a signed-out visitor to sign up and keeps the installation", () => {
        mockSearch.value = new URLSearchParams({ installation_id: "42" });

        const { getByText } = render(<GithubIntegrationClient />);

        expect(mockReplace).not.toHaveBeenCalled();
        expect(mockStart).not.toHaveBeenCalled();
        expect(mockSetCookie).toHaveBeenCalledWith(
            "pending-github-installation",
            "42",
            { path: "/", maxAge: 86400, sameSite: "lax" },
        );

        fireEvent.click(getByText("Create account"));
        expect(mockPush).toHaveBeenCalledWith("/sign-up");

        fireEvent.click(getByText("Log in"));
        expect(mockPush).toHaveBeenCalledWith(
            "/sign-in?callbackUrl=%2Fgithub-integration%3Finstallation_id%3D42",
        );
    });

    it("links a signed-in user's install to their own team", () => {
        mockSearch.value = new URLSearchParams({ installation_id: "42" });

        render(
            <GithubIntegrationClient
                signedIn
                defaultTeam={{ uuid: "team-1", name: "Team" }}
            />,
        );

        expect(mockStart).toHaveBeenCalledWith(
            "42",
            "/github-integration?installation_id=42",
        );
        expect(mockSetCookie).not.toHaveBeenCalled();
    });

    it("sends a signed-in user without a workspace to the onboarding", () => {
        mockSearch.value = new URLSearchParams({ installation_id: "42" });

        render(<GithubIntegrationClient signedIn defaultTeam={null} />);

        expect(mockStart).not.toHaveBeenCalled();
        expect(mockSetCookie).toHaveBeenCalledWith(
            "pending-github-installation",
            "42",
            { path: "/", maxAge: 86400, sameSite: "lax" },
        );
        expect(mockReplace).toHaveBeenCalledWith("/setup");
    });
});
