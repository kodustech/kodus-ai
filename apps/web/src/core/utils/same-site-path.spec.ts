import { sameSitePath } from "./same-site-path";

const ORIGIN = "https://app.example.test";

describe("sameSitePath", () => {
    it.each([
        ["/", "/"],
        [
            "/github-integration?installation_id=42#x",
            "/github-integration?installation_id=42#x",
        ],
        [
            "/settings?next=https%3A%2F%2Fother.example%2F&q=a//b#/tab",
            "/settings?next=https%3A%2F%2Fother.example%2F&q=a//b#/tab",
        ],
        [
            "/issues?link=https://other.example/x",
            "/issues?link=https://other.example/x",
        ],
        [`${ORIGIN}/pull-requests?page=2#top`, "/pull-requests?page=2#top"],
        ["HTTPS://APP.example.test/cockpit", "/cockpit"],
        [`${ORIGIN}:443/cockpit`, "/cockpit"],
        [ORIGIN, "/"],
    ])("keeps %p", (value, path) => {
        expect(sameSitePath(value, ORIGIN)).toBe(path);
    });

    it.each([
        // another scheme
        "javascript:void(0)",
        "JavaScript:void(0)",
        "java\nscript:void(0)",
        "\u0001javascript:void(0)",
        " javascript:void(0)",
        `javascript://app.example.test/%0Avoid(0)`,
        "data:text/html,x",
        "blob:https://app.example.test/x",
        "ftp://app.example.test/x",
        // another host
        "https://other.example/x",
        "http://app.example.test/x",
        "https://app.example.test:8443/x",
        "https://app.example.test.other.example/x",
        "https://app.example.test@other.example/x",
        "https:\\\\other.example",
        "https:other.example",
        "//other.example/x",
        "///other.example/x",
        "/\\other.example/x",
        "/\\/other.example",
        "\\\\other.example",
        "\\/other.example",
        // control characters and dot segments
        "/\t/other.example/x",
        "/\n/other.example/x",
        "/\r\\other.example/x",
        "\t//other.example/x",
        "\u0000//other.example/x",
        "/.//other.example/x",
        "/a/..//other.example/x",
        "/%2e%2e//other.example/x",
        "https://app.example.test//other.example/x",
        // malformed
        "https://",
        "https://[",
        "//",
        "http://%",
        "github-integration",
        "",
        null,
        undefined,
    ])("refuses %p", (value) => {
        expect(sameSitePath(value, ORIGIN)).toBeNull();
    });
});
