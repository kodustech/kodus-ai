import {
    fixText,
    negativeAnswerText,
    packageMatches,
    packagesCutText,
    reachText,
    unreadLockfilesText,
} from "./package-answer";

const transitive = {
    name: "lodash",
    version: "4.17.20",
    path: "apps/api/pnpm-lock.yaml",
    parent: "express@4.18.0",
    advisories: ["GHSA-1"],
};

describe("fixText and reachText", () => {
    it("says the fixed version, or that none is listed", () => {
        expect(
            fixText(transitive, {
                advisoriesChecked: true,
                fixedIn: "4.17.21",
            }),
        ).toBe("fixed in 4.17.21");
        expect(fixText(transitive, { advisoriesChecked: true })).toBe(
            "no fixed version listed",
        );
    });

    it("says advisories not checked, never no fixed version, with alerts off", () => {
        expect(fixText(transitive, { advisoriesChecked: false })).toBe(
            "advisories not checked",
        );
    });

    it("never calls a miss not reachable", () => {
        expect(reachText({ status: "unused" })).toBe(
            "not found by literal search",
        );
        expect(reachText()).toBe("reach not checked");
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

describe("negativeAnswerText", () => {
    it("names the denominator when nothing was cut", () => {
        expect(negativeAnswerText({ listed: 312, notListed: 0 })).toBe(
            "Not in the 312 packages listed from the lockfiles the scan read.",
        );
    });
    it("never rules a package out when the list was cut", () => {
        expect(negativeAnswerText({ listed: 1500, notListed: 214 })).toBe(
            "Not in the 1,500 packages listed. 214 not listed, so this does not rule it out.",
        );
        expect(
            negativeAnswerText({
                listed: 1500,
                notListed: 214,
                directNotListed: 3,
            }),
        ).toContain(" 3 of them are direct dependencies.");
    });
    it("names the lockfiles not read", () => {
        expect(
            negativeAnswerText({
                listed: 10,
                notListed: 0,
                lockfilesNotRead: ["a/bun.lockb", "b/yarn.lock"],
            }),
        ).toBe(
            "Not in the 10 packages listed from the lockfiles the scan read. Lockfiles not read: a/bun.lockb, b/yarn.lock.",
        );
    });
    it("says an older scan at the cap may have been cut", () => {
        expect(negativeAnswerText({ listed: 1500 })).toBe(
            "Not in the 1,500 packages listed. The list may have been cut at 1,500.",
        );
    });
    it("never produces the old fixed sentence for a cut list", () => {
        expect(negativeAnswerText({ listed: 1500, notListed: 1 })).not.toMatch(
            /the lockfiles? the scan read/,
        );
    });
});

it("says how many packages a cut list left out", () => {
    expect(packagesCutText({ listed: 1500, notListed: 214 })).toBe(
        "1,500 packages listed. 214 not listed: the list stops at 1,500 packages, direct dependencies first.",
    );
    expect(packagesCutText({ listed: 10, notListed: 0 })).toBe("");
});
