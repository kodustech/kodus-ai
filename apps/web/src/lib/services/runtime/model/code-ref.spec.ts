import { codeRefOf } from "./code-ref";

const HEAD = "5d49b8a".padEnd(40, "0");
const PR = "https://github.com/kodus/demo-grafana/pull/4";

describe("codeRefOf", () => {
    it("links to the file at the PR's head on GitHub", () => {
        expect(
            codeRefOf(
                { file: "pkg/api/health.go", line: 23 },
                { url: PR, headSha: HEAD },
            ),
        ).toEqual({
            label: "pkg/api/health.go:23",
            href: `https://github.com/kodus/demo-grafana/blob/${HEAD}/pkg/api/health.go#L23`,
        });
    });

    it.each([
        [
            "GitLab, with a subgroup",
            "https://gitlab.example.test/acme/web/shop/-/merge_requests/4",
            `https://gitlab.example.test/acme/web/shop/-/blob/${HEAD}/pkg/api/health.go#L23`,
        ],
        [
            "Bitbucket Cloud",
            "https://bitbucket.org/acme/shop/pull-requests/4",
            `https://bitbucket.org/acme/shop/src/${HEAD}/pkg/api/health.go#lines-23`,
        ],
        [
            "Azure Repos",
            "https://dev.azure.com/acme/shop/_git/web/pullrequest/4",
            `https://dev.azure.com/acme/shop/_git/web?path=/pkg/api/health.go&version=GC${HEAD}&line=23&lineEnd=23&lineStartColumn=1&lineEndColumn=1`,
        ],
        [
            "Forgejo",
            "https://forgejo.example.test/acme/shop/pulls/4",
            `https://forgejo.example.test/acme/shop/src/commit/${HEAD}/pkg/api/health.go#L23`,
        ],
    ])("links to the file at the PR's head on %s", (_, url, href) => {
        expect(
            codeRefOf({ file: "pkg/api/health.go", line: 23 }, { url, headSha: HEAD }),
        ).toEqual({ label: "pkg/api/health.go:23", href });
    });

    it("is plain text on an unknown URL or without the PR's URL", () => {
        const ref = { file: "pkg/api/health.go", line: 23 };
        expect(codeRefOf(ref)).toEqual({ label: "pkg/api/health.go:23" });
        expect(
            codeRefOf(ref, { url: "http://gitlab.example.test/acme/shop/-/merge_requests/4", headSha: HEAD }),
        ).toEqual({ label: "pkg/api/health.go:23" });
        expect(codeRefOf(ref, { url: PR })).toEqual({
            label: "pkg/api/health.go:23",
        });
    });

    it("drops a bad line and never links a path that escapes the repository", () => {
        expect(
            codeRefOf({ file: "a.go", line: 0 }, { url: PR, headSha: HEAD }),
        ).toEqual({
            label: "a.go",
            href: `https://github.com/kodus/demo-grafana/blob/${HEAD}/a.go`,
        });
        for (const file of [
            "../secrets",
            "/etc/passwd",
            "javascript:alert(1)",
            "a//b",
        ])
            expect(
                codeRefOf({ file }, { url: PR, headSha: HEAD })?.href,
            ).toBeUndefined();
    });

    it("encodes each path segment", () => {
        expect(
            codeRefOf({ file: "docs/a b#c.md" }, { url: PR, headSha: HEAD })
                ?.href,
        ).toBe(
            `https://github.com/kodus/demo-grafana/blob/${HEAD}/docs/a%20b%23c.md`,
        );
    });

    it("says nothing without a file", () => {
        expect(codeRefOf(undefined)).toBeUndefined();
        expect(codeRefOf({ file: " " })).toBeUndefined();
    });
});
