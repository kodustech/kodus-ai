/** @jest-environment jsdom */
import { configureAdvisories } from "@services/security-scans/fetch";
import type { SecurityScan } from "@services/security-scans/types";
import { fireEvent, screen } from "@testing-library/react";

import { DependencyAdvisories } from "./dependency-advisories";
import { renderWithQuery as render } from "./testing/render-with-query";

jest.mock("@services/security-scans/fetch", () => ({
    configureAdvisories: jest.fn(),
}));
jest.mock("@services/permissions/hooks", () => ({ usePermission: () => true }));
const scan = { uuid: "scan", repository: { id: "123" } } as SecurityScan;
it("checks again only on the click, and shows published IDs for the checked version", async () => {
    jest.mocked(configureAdvisories).mockResolvedValueOnce({
        enabled: true,
        checkedAt: new Date().toISOString(),
        tracked: 1,
        packages: [
            {
                name: "fixture",
                version: "1.0.0",
                direct: true,
                urgency: "soon",
                advisories: [{ id: "ID-1", severity: "unknown" }],
            },
        ],
    });
    render(
        <DependencyAdvisories
            scan={scan}
            initial={{ enabled: true, alerts: false }}
        />,
    );
    // The alerts live in Setup: here is only the way to them.
    expect(screen.queryByRole("switch")).toBeNull();
    expect(
        screen.getByText("Turn on alerts in Setup").getAttribute("href"),
    ).toBe("/deep-scan?view=setup&repository=123");
    expect(configureAdvisories).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Check again" }));
    expect((await screen.findByText("ID-1")).getAttribute("href")).toBe(
        "https://osv.dev/vulnerability/ID-1",
    );
    expect(configureAdvisories).toHaveBeenCalledWith("scan", true);
});
it("does not report a failed check as clear", () => {
    render(
        <DependencyAdvisories
            scan={scan}
            initial={{ enabled: true, failed: true, tracked: 1 }}
        />,
    );
    expect(screen.getByRole("status")).toBeTruthy();
    expect(screen.queryByText(/No advisories/)).toBeNull();
});
it("shows what to fix first with its fixed version, and folds the low-priority ones", () => {
    render(
        <DependencyAdvisories
            scan={scan}
            initial={{
                enabled: true,
                checkedAt: new Date().toISOString(),
                tracked: 2,
                packages: [
                    {
                        name: "web-lib",
                        version: "4.17.20",
                        urgency: "now",
                        via: ["parent-lib"],
                        upgradeTo: "4.17.21",
                        advisories: [
                            {
                                id: "GHSA-1",
                                severity: "high",
                                cve: "CVE-2021-23337",
                                fixed: "4.17.21",
                            },
                        ],
                    },
                    {
                        name: "test-tool",
                        version: "1.0.0",
                        direct: true,
                        dev: true,
                        urgency: "later",
                        advisories: [{ id: "GHSA-2", severity: "low" }],
                    },
                ],
            }}
        />,
    );
    expect(
        screen.getByText("Upgrade to 4.17.21 or later, through parent-lib."),
    ).toBeTruthy();
    expect(screen.getByText("CVE-2021-23337")).toBeTruthy();
    expect(screen.queryByText(/test-tool/)).toBeNull();
    fireEvent.click(screen.getByText("Show 1 low-priority"));
    expect(screen.getByText(/test-tool/)).toBeTruthy();
});
it("does not say there is nothing known above a runtime that needs an upgrade", () => {
    render(
        <DependencyAdvisories
            scan={scan}
            initial={{
                enabled: true,
                tracked: 2,
                checkedAt: "2026-12-18T10:00:00Z",
                runtimes: [
                    {
                        name: "node",
                        version: "24.1.0",
                        path: ".nvmrc",
                        line: 1,
                        urgency: "now",
                        securityReleases: 2,
                        upgradeTo: "24.3.0",
                    },
                ],
                packages: [],
            }}
        />,
    );
    expect(screen.queryByText(/No known vulnerabilities/)).toBeNull();
});

it("shows a pinned Node version that missed a security release, and other ecosystems by name", () => {
    render(
        <DependencyAdvisories
            scan={scan}
            initial={{
                enabled: true,
                tracked: 2,
                checkedAt: "2026-12-18T10:00:00Z",
                prompt: "prompt",
                runtimes: [
                    {
                        name: "node",
                        version: "24.1.0",
                        path: ".nvmrc",
                        line: 1,
                        urgency: "now",
                        securityReleases: 2,
                        upgradeTo: "24.3.0",
                    },
                ],
                packages: [
                    {
                        name: "django",
                        version: "4.2.1",
                        ecosystem: "PyPI",
                        direct: true,
                        urgency: "now",
                        advisories: [{ id: "PYSEC-1", severity: "high" }],
                    },
                    {
                        name: "stdlib",
                        version: "1.20.0",
                        ecosystem: "Go",
                        direct: true,
                        urgency: "soon",
                        advisories: [{ id: "GO-1", severity: "unknown" }],
                    },
                ],
            }}
        />,
    );
    expect(screen.getByText("Node.js 24.1.0")).toBeTruthy();
    expect(
        screen.getByText(/Upgrade to 24\.3\.0, the latest of its line/),
    ).toBeTruthy();
    expect(screen.getByText("PyPI")).toBeTruthy();
    expect(screen.getByText("Go 1.20.0")).toBeTruthy();
    expect(
        screen.getByText(
            "Upgrade to the fixed version each security notice names.",
        ),
    ).toBeTruthy();
});
it("says where the code uses each package, and never calls an unused one safe", () => {
    const pkg = (name: string, reach: object) => ({
        name,
        version: "1.0.0",
        direct: true as const,
        urgency: "now" as const,
        advisories: [{ id: "ID-" + name, severity: "high" as const }],
        reach,
    });
    render(
        <DependencyAdvisories
            scan={scan}
            initial={{
                enabled: true,
                checkedAt: new Date().toISOString(),
                tracked: 3,
                packages: [
                    pkg("net", {
                        status: "called",
                        file: "cmd/server.go",
                        line: 5,
                        functions: ["ServeConn"],
                    }),
                    pkg("web", {
                        status: "imported",
                        file: "src/a.ts",
                        line: 1,
                        functionsNotSeen: true,
                    }),
                    pkg("tool", { status: "unused" }),
                ] as never,
            }}
        />,
    );
    expect(
        screen.getByText(
            "Your code calls ServeConn, which the advisory lists, in cmd/server.go:5.",
        ),
    ).toBeTruthy();
    expect(
        screen.getByText(
            "Imported in src/a.ts:1. None of the functions the advisory lists was found by name.",
        ),
    ).toBeTruthy();
    expect(
        screen.getByText(
            "Not imported by your code. It may still run as a tool or a build step.",
        ),
    ).toBeTruthy();
});
it("marks what is used in real attacks, and says when that list was not read", () => {
    render(
        <DependencyAdvisories
            scan={scan}
            initial={{
                enabled: true,
                tracked: 1,
                exploitedUnread: true,
                packages: [
                    {
                        name: "web-lib",
                        version: "1.0.0",
                        urgency: "now",
                        exploited: true,
                        advisories: [
                            {
                                id: "GHSA-1",
                                severity: "low",
                                exploitedSince: "2026-01-02",
                            },
                        ],
                    },
                ],
            }}
        />,
    );
    expect(screen.getByText("Used in real attacks")).toBeTruthy();
    expect(screen.getByText(/CISA’s list since 2026-01-02/)).toBeTruthy();
    expect(screen.getByRole("status").textContent).toMatch(/Couldn’t read/);
});
it("says what changed in an advisory, even with nothing left to upgrade", () => {
    render(
        <DependencyAdvisories
            scan={scan}
            initial={{
                enabled: true,
                tracked: 1,
                packages: [],
                changes: [
                    {
                        id: "GHSA-a",
                        name: "lodash",
                        version: "4.17.20",
                        at: "2026-12-28T12:00:00.000Z",
                        kind: "withdrawn",
                    },
                ],
            }}
        />,
    );
    expect(screen.getByText("Changed since they were listed")).toBeTruthy();
    expect(screen.getByText("lodash@4.17.20")).toBeTruthy();
    expect(screen.getByText(/The advisory was withdrawn/)).toBeTruthy();
    expect(screen.getByText("GHSA-a").getAttribute("href")).toBe(
        "https://osv.dev/vulnerability/GHSA-a",
    );
});
