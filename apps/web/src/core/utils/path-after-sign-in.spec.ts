import {
    githubInstallReturnPath,
    pathAfterSignIn,
} from "./path-after-sign-in";

describe("pathAfterSignIn", () => {
    it.each([
        ["/", "/"],
        ["/settings", "/settings"],
        ["/setup", "/setup"],
        ["/sign-in?reason=expired", "/sign-in?reason=expired"],
        ["/cli/device?code=ABCD-1234", "/cli/device?code=ABCD-1234"],
        ["/pull-requests?team=1#files", "/pull-requests?team=1#files"],
    ])("keeps the app path %s", (target, expected) => {
        expect(pathAfterSignIn(target)).toBe(expected);
    });

    it.each([
        [
            "https://app.example.com/setup/github?setup_action=install&installation_id=42",
            "/setup/github?setup_action=install&installation_id=42",
        ],
        ["http://localhost:3000/settings", "/settings"],
        ["http://kodus-web:3000/library?tab=rules", "/library?tab=rules"],
    ])("reads an app address %s as its path", (target, expected) => {
        expect(pathAfterSignIn(target)).toBe(expected);
    });

    it.each([
        ["https://other.example/after", "/after"],
        ["//other.example/after", "/after"],
        ["/\\other.example/after", "/after"],
        ["\\\\other.example/after", "/after"],
        ["/\t/other.example/after", "/after"],
        ["https:other.example/after", "/after"],
    ])("never keeps the host of %j", (target, expected) => {
        expect(pathAfterSignIn(target)).toBe(expected);
    });

    it.each([
        "https://other.example//third.example/after",
        "https://other.example/\\third.example/after",
        "///third.example/after",
        "/\\/third.example/after",
    ])("goes home when the path of %j would leave the app", (target) => {
        const path = pathAfterSignIn(target);
        expect(new URL(path, "https://app.example.com").origin).toBe(
            "https://app.example.com",
        );
    });

    it.each([
        "javascript:void(0)",
        "JavaScript:void(0)",
        " javascript:void(0)",
        "java\nscript:void(0)",
        "\tjavascript:void(0)",
        "data:text/html,<p>x</p>",
        "vbscript:x",
        "blob:https://app.example.com/1",
        "file:///etc/hosts",
        "mailto:someone@example.com",
        "http://",
        "",
    ])("goes home for %j", (target) => {
        expect(pathAfterSignIn(target)).toBe("/");
    });

    it.each([null, undefined, 7, {}, ["/settings"]])(
        "goes home for a target that is not text (%j)",
        (target) => {
            expect(pathAfterSignIn(target)).toBe("/");
        },
    );

    it("goes to the fallback it was given", () => {
        expect(pathAfterSignIn(null, "/setup")).toBe("/setup");
        expect(pathAfterSignIn("javascript:void(0)", "/setup")).toBe("/setup");
    });
});

describe("githubInstallReturnPath", () => {
    it.each([
        "/setup/github?setup_action=install&installation_id=42",
        "https://app.example.com/setup/github?setup_action=install&installation_id=42",
        "http://localhost:3000/setup/github?installation_id=42&setup_action=install",
    ])("links the installation of %s", (target) => {
        expect(githubInstallReturnPath(target)).toBe(
            "/github-integration?installation_id=42",
        );
    });

    it("reads the target sign-in was given after the path was cleaned", () => {
        const cleaned = pathAfterSignIn(
            "https://app.example.com/setup/github?setup_action=install&installation_id=42",
        );

        expect(githubInstallReturnPath(cleaned)).toBe(
            "/github-integration?installation_id=42",
        );
    });

    it("keeps the installation id as one query value", () => {
        expect(
            githubInstallReturnPath(
                "/setup/github?setup_action=install&installation_id=42%26teamId%3Dother%23x",
            ),
        ).toBe("/github-integration?installation_id=42%26teamId%3Dother%23x");
    });

    it.each([
        null,
        undefined,
        "",
        "/settings",
        "/setup/github?setup_action=update&installation_id=42",
        "/setup/github?setup_action=install",
        "/library?q=setup_action=install",
        "http://[",
    ])("is not an install return: %j", (target) => {
        expect(githubInstallReturnPath(target)).toBeNull();
    });
});
