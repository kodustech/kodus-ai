import {
    agentCoverageText,
    agentDetails,
    agentUnreadPaths,
    agentUnreadSummary,
    changeText,
} from "./agent-inventory";

describe("agentDetails", () => {
    it("names an MCP server's package, address and variable names", () => {
        expect(
            agentDetails({
                kind: "mcp",
                path: ".mcp.json",
                name: "docs",
                mcp: {
                    command: "npx",
                    package: "@acme/docs-mcp",
                    env: ["DB_URL"],
                    url: "https://mcp.example.com",
                },
            }),
        ).toBe(
            "@acme/docs-mcp@no version pinned · https://mcp.example.com · variables: DB_URL",
        );
    });

    it("counts settings and names a CI job", () => {
        expect(
            agentDetails({
                kind: "settings",
                path: ".claude/settings.json",
                settings: { hooks: ["PreToolUse"], allow: 1, bypass: true },
            }),
        ).toBe(
            "hooks: PreToolUse · 1 allowed command · skips permission prompts",
        );
        expect(
            agentDetails({
                kind: "workflow",
                path: ".github/workflows/ai.yml",
                workflow: { jobs: ["triage"] },
            }),
        ).toBe("jobs: triage");
        expect(agentDetails({ kind: "instructions", path: "AGENTS.md" })).toBe(
            "—",
        );
    });
});

describe("changeText", () => {
    it("says a content change without its text", () => {
        expect(
            changeText({
                change: "changed",
                kind: "skill",
                path: "s",
                details: [{ field: "content" }],
            }),
        ).toBe("Content changed");
    });
});

describe("agent files that were not read", () => {
    it("says how many, why, and that the list stops at 50", () => {
        const u = {
            class: "instructions" as const,
            paths: Array.from(
                { length: 50 },
                (_, i) => "p/" + i + "/AGENTS.md",
            ),
            more: 50,
            reason: "count" as const,
        };
        expect(agentUnreadSummary(u)).toBe(
            "Instruction files not read: 100 (past the file limit)",
        );
        expect(agentUnreadPaths(u)).toMatch(/The first 50 are shown\.$/);
        expect(
            changeText({ change: "detected", kind: "skill", path: "a" }),
        ).toBe("Newly detected");
    });
});

it("says none only when every repository was read for agent files", () => {
    const none = (sources: object[]) =>
        agentCoverageText(sources as never).none;
    expect(none([{ agents: [] }, { agents: [] }])).toBe(true);
    expect(none([{ agents: [] }, {}])).toBe(false);
    expect(none([{ agents: [], agentsIncomplete: true }])).toBe(false);
});

it("says when one repository has no record of what was read", () => {
    const read = {
        agents: [],
        agentCoverage: { skills: { found: 2, read: 2 } },
    };
    const caveat = (sources: unknown[]) =>
        agentCoverageText(sources as never).caveat;
    expect(caveat([read])).toBeUndefined();
    // Read, and it has no agent files: nothing is missing.
    expect(caveat([read, { agents: [] }])).toBeUndefined();
    expect(caveat([read, {}])).toBe(
        "One repository has no record of how many agent files were read, so risks there may be missing.",
    );
    expect(
        caveat([
            { agentCoverage: { skills: { found: 5, read: 2 } } },
            {},
            { agents: [], agentsIncomplete: true },
        ]),
    ).toBe(
        "Skills were read only in part, so risks in the other 3 may be missing. 2 repositories have no record of how many agent files were read, so risks there may be missing.",
    );
});
