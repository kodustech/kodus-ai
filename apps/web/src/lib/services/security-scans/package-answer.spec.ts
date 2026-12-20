import {
    packageAnswer,
    packageMatches,
    unreadLockfilesText,
} from "./package-answer";

const transitive = {
    name: "lodash",
    version: "4.17.20",
    path: "apps/api/pnpm-lock.yaml",
    parent: "express@4.18.0",
    advisories: ["GHSA-1"],
};

describe("packageAnswer", () => {
    it("says manifest, transitive, reach and fixed version", () => {
        expect(
            packageAnswer(
                {
                    ...transitive,
                    reach: {
                        status: "imported",
                        file: "src/a.ts",
                        line: 4,
                    },
                },
                { advisoriesChecked: true, fixedIn: "4.17.21" },
            ),
        ).toBe(
            "lodash@4.17.20: in apps/api/pnpm-lock.yaml, transitive, imported at src/a.ts:4, fixed in 4.17.21.",
        );
    });

    it("never calls a miss not reachable, and says direct for a root dependency", () => {
        const text = packageAnswer(
            { ...transitive, parent: "root", reach: { status: "unused" } },
            { advisoriesChecked: true },
        );
        expect(text).toContain("direct, not found by literal search");
        expect(text).toContain("no fixed version listed");
    });

    it("says advisories not checked, never no fixed version, with alerts off", () => {
        const text = packageAnswer(transitive, { advisoriesChecked: false });
        expect(text).toContain("reach not checked");
        expect(text).toContain("advisories not checked");
        expect(text).not.toContain("no fixed version");
    });
});

describe("packageMatches", () => {
    it("finds lodash@4.17.20 by name, by name@version and by a version prefix", () => {
        expect(packageMatches("lodash", transitive)).toBe(true);
        expect(packageMatches("lodash@4.17.20", transitive)).toBe(true);
        expect(packageMatches("LODASH@4.17", transitive)).toBe(true);
        expect(packageMatches("lodash@4.17.21", transitive)).toBe(false);
        expect(packageMatches("express", transitive)).toBe(false);
    });
    it("matches a scoped name without a version", () => {
        expect(
            packageMatches("@nestjs/core", {
                name: "@nestjs/core",
                version: "11.0.0",
            }),
        ).toBe(true);
    });
});

it("names the lockfiles that were not read", () => {
    expect(unreadLockfilesText(["apps/mcp-manager/pnpm-lock.yaml"])).toBe(
        "These lockfiles were not read: apps/mcp-manager/pnpm-lock.yaml.",
    );
});
