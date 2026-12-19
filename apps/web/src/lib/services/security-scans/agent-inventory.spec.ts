import { agentDetails, changeText } from "./agent-inventory";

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
