/** @jest-environment jsdom */
import { render, screen } from "@testing-library/react";

import { AgentChanges } from "./agent-changes";

const source = (over: any = {}): any => ({
    repository: { id: "1", fullName: "o/r", revision: "abc" },
    packages: [],
    resources: [],
    partial: false,
    agents: [],
    ...over,
});

describe("AgentChanges", () => {
    it("lists what changed since the earlier scan, field by field", () => {
        render(
            <AgentChanges
                source={source({
                    agentsSince: { scanId: "s1", at: "2026-12-15T10:00:00Z" },
                    agentChanges: [
                        {
                            change: "changed",
                            kind: "mcp",
                            path: ".mcp.json",
                            name: "docs-search",
                            details: [
                                { field: "version", before: "1.2.0" },
                                { field: "env", after: "DB_URL" },
                            ],
                        },
                        {
                            change: "added",
                            kind: "skill",
                            path: ".claude/skills/release/SKILL.md",
                            name: "release",
                        },
                    ],
                })}
            />,
        );

        expect(
            screen.getByText(/2 agent changes since the scan of/),
        ).toBeTruthy();
        expect(screen.getByText("docs-search")).toBeTruthy();
        expect(
            screen.getByText(
                "Version: 1.2.0 → none · Variables: none → DB_URL",
            ),
        ).toBeTruthy();
        expect(screen.getByText("New")).toBeTruthy();
        expect(screen.getByText(/never starts an MCP server/)).toBeTruthy();
    });

    it("shows nothing on a first inventory or with no change", () => {
        const { container } = render(
            <>
                <AgentChanges source={source()} />
                <AgentChanges
                    source={source({
                        agentsSince: {
                            scanId: "s1",
                            at: "2026-12-15T10:00:00Z",
                        },
                        agentChanges: [],
                    })}
                />
            </>,
        );
        expect(container.innerHTML).toBe("");
    });
});

describe("AgentChanges with a scan that missed agent files", () => {
    it("says removed agents are not listed", () => {
        render(
            <AgentChanges
                source={source({
                    agentsSince: {
                        scanId: "s1",
                        at: "2026-12-15T10:00:00Z",
                        incomplete: true,
                    },
                    agentChanges: [],
                })}
            />,
        );
        expect(
            screen.getByText(/0 agent changes since the scan of/),
        ).toBeTruthy();
        expect(
            screen.getByText(/so removed agents are not listed/),
        ).toBeTruthy();
    });
});
