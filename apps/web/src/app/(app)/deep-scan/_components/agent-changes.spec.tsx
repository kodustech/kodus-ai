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
            screen.getByText(/2 agent files changed since the scan of/),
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
            screen.getByText(/0 agent files changed since the scan of/),
        ).toBeTruthy();
        expect(
            screen.getByText(/so removed agents are not listed/),
        ).toBeTruthy();
    });
});

describe("AgentChanges with first sights and a carried baseline", () => {
    const detected = (n: number) =>
        Array.from({ length: n }, (_, i) => ({
            change: "detected",
            kind: "skill",
            path: `skills/s${i}/SKILL.md`,
            name: `s${i}`,
        }));

    it("counts newly detected files apart from changes and labels them", () => {
        render(
            <AgentChanges
                source={source({
                    agentsSince: { scanId: "s1", at: "2026-12-19T10:00:00Z" },
                    agentChanges: detected(13),
                })}
            />,
        );
        expect(
            screen.getByText(
                "0 agent files changed since the scan of 19 Dec 2026. 13 more are read for the first time.",
            ),
        ).toBeTruthy();
        // Not a change: folded, so a real one is never buried under them.
        const fold = screen
            .getByText("Show the 13 files read for the first time")
            .closest("details")!;
        expect(fold.open).toBe(false);
        expect(fold.querySelectorAll("li")).toHaveLength(13);
        expect(screen.queryByText("New")).toBeNull();
        expect(
            screen.getByText(
                "Kodus now reads this kind of file. The file may have been there before.",
            ),
        ).toBeTruthy();
    });

    it("names both scans when the baseline did not read the agents in full", () => {
        render(
            <AgentChanges
                baseline={{
                    scanId: "6b27c342ffff",
                    at: "2026-12-20T10:00:00Z",
                }}
                source={source({
                    agentsSince: {
                        scanId: "6b26f0cdaaaa",
                        at: "2026-12-19T10:00:00Z",
                        carried: true,
                    },
                    agentChanges: [],
                })}
            />,
        );
        expect(
            screen.getByText(
                "This report compared two scans: 20 Dec 2026 (6b27c342) and 19 Dec 2026 (6b26f0cd). The agent files were compared with the second.",
            ),
        ).toBeTruthy();
    });

    it("counts 7 real changes and 93 newly detected files apart", () => {
        const real = Array.from({ length: 7 }, (_, i) => ({
            change: "added",
            kind: "instructions",
            path: `docs/a${i}/AGENTS.md`,
        }));
        render(
            <AgentChanges
                source={source({
                    agentsSince: {
                        scanId: "s1",
                        at: "2026-12-19T10:00:00Z",
                        scanner: 1,
                        incomplete: true,
                    },
                    agentChanges: [...real, ...detected(93)],
                })}
            />,
        );
        expect(
            screen.getByText(
                "7 agent files changed since the scan of 19 Dec 2026. 93 more are read for the first time.",
            ),
        ).toBeTruthy();
    });

    it("renders an old report with no detected rows and no baseline prop", () => {
        render(
            <AgentChanges
                source={source({
                    agentsSince: { scanId: "s1", at: "2026-12-19T10:00:00Z" },
                    agentChanges: [
                        { change: "removed", kind: "mcp", path: ".mcp.json" },
                    ],
                })}
            />,
        );
        expect(
            screen.getByText(
                "1 agent file changed since the scan of 19 Dec 2026.",
            ),
        ).toBeTruthy();
    });

    it("says the earlier scan left Infrastructure out, not that it was older", () => {
        render(
            <AgentChanges
                source={source({
                    agentsSince: {
                        scanId: "6b27c342ffff",
                        at: "2026-12-20T10:00:00Z",
                        unavailable: true,
                        notSelected: true,
                        scanner: 1,
                    },
                })}
            />,
        );
        expect(
            screen.getByText(/\(6b27c342\) did not include Infrastructure\./),
        ).toBeTruthy();
        expect(screen.queryByText(/older scanner/)).toBeNull();
    });

    it("says it could not compare with a scan from an older scanner", () => {
        render(
            <AgentChanges
                source={source({
                    agentsSince: {
                        scanId: "6b27c342ffff",
                        at: "2026-12-20T10:00:00Z",
                        unavailable: true,
                        scanner: 1,
                    },
                })}
            />,
        );
        expect(
            screen.getByText(
                /Not compared: AI agents\. The scan of 20 Dec 2026 \(6b27c342\) was made by an older scanner that could not read this\./,
            ),
        ).toBeTruthy();
    });
});
