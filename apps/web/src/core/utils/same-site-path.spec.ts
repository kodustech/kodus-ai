import { sameSitePath } from "./same-site-path";

const ORIGIN = "https://app.kodus.io";

describe("sameSitePath", () => {
    it("keeps a path on this site with its query and hash", () => {
        expect(
            sameSitePath("/github-integration?installation_id=42#x", ORIGIN),
        ).toBe("/github-integration?installation_id=42#x");
    });

    it.each([
        "//evil.example/x",
        "/\\evil.example/x",
        "/\\/evil.example",
        "https://evil.example/x",
        "javascript:alert(1)",
        "github-integration",
        "",
        null,
        undefined,
    ])("refuses %p", (value) => {
        expect(sameSitePath(value, ORIGIN)).toBeNull();
    });
});
