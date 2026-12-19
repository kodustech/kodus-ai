import {
    githubIntegrationReturnPath,
    keepPendingGithubInstallation,
    PENDING_GITHUB_INSTALLATION_COOKIE,
    takePendingGithubInstallation,
} from "./pending-github-installation";

const jar = new Map<string, string>();
jest.mock("cookies-next/client", () => ({
    getCookie: (name: string) => jar.get(name),
    setCookie: (name: string, value: string) => jar.set(name, value),
    deleteCookie: (name: string) => jar.delete(name),
}));

describe("pending GitHub installation", () => {
    beforeEach(() => jar.clear());

    it("hands the kept installation over once", () => {
        keepPendingGithubInstallation("12345");

        expect(takePendingGithubInstallation()).toBe("12345");
        expect(takePendingGithubInstallation()).toBeNull();
    });

    it("never keeps what is not an installation id", () => {
        keepPendingGithubInstallation("1&x=/evil");

        expect(jar.has(PENDING_GITHUB_INSTALLATION_COOKIE)).toBe(false);
    });

    it("drops a tampered cookie without returning it", () => {
        jar.set(PENDING_GITHUB_INSTALLATION_COOKIE, "../../admin");

        expect(takePendingGithubInstallation()).toBeNull();
        expect(jar.has(PENDING_GITHUB_INSTALLATION_COOKIE)).toBe(false);
    });

    it("builds a same-site return path", () => {
        expect(githubIntegrationReturnPath("42")).toBe(
            "/github-integration?installation_id=42",
        );
    });
});
