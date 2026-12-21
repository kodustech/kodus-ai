/** @jest-environment jsdom */
import { render, screen } from "@testing-library/react";

import { ReportChanges } from "./report-changes";

it("shows what went up and what went down, and names what was not compared", () => {
    render(
        <ReportChanges
            since={{
                scanId: "s1",
                at: "2026-12-12T00:00:00.000Z",
                changes: [
                    { area: "secrets", before: 1, now: 3 },
                    { area: "cloud", account: "prod", before: 4, now: 1 },
                ],
                notComparable: [{ area: "vulnerable-packages" }],
            }}
        />,
    );
    expect(
        screen.getByText(/1 count went up\. Compared with the scan of/),
    ).toBeTruthy();
    expect(
        screen.getByText("Credentials written in the code (all places)"),
    ).toBeTruthy();
    expect(screen.getByText("1 → 3")).toBeTruthy();
    expect(
        screen.getByText("Critical and high cloud findings · prod"),
    ).toBeTruthy();
    expect(screen.getByText("4 → 1")).toBeTruthy();
    expect(
        screen.getByText(
            /Not compared: Packages with known vulnerabilities \(not every lockfile was read or checked\)/,
        ),
    ).toBeTruthy();
});

it("shows nothing on a first scan or when nothing moved", () => {
    const { container, rerender } = render(<ReportChanges />);
    expect(container.innerHTML).toBe("");
    rerender(
        <ReportChanges
            since={{
                scanId: "s",
                at: "2026-12-12T00:00:00.000Z",
                changes: [],
                notComparable: [],
            }}
        />,
    );
    expect(container.innerHTML).toBe("");
});

it("names the earlier scan and the cause, and the scan a change was compared with", () => {
    render(
        <ReportChanges
            since={{
                scanId: "6b27c342ffff",
                at: "2026-12-20T00:00:00.000Z",
                changes: [
                    {
                        area: "secrets",
                        before: 1,
                        now: 3,
                        against: {
                            scanId: "6b26f0cdaaaa",
                            at: "2026-12-19T00:00:00.000Z",
                        },
                    },
                ],
                notComparable: [
                    {
                        area: "agents",
                        reason: "earlier-unread",
                        detail: "did not read every agent file",
                        against: {
                            scanId: "6b27c342ffff",
                            at: "2026-12-20T00:00:00.000Z",
                        },
                    },
                ],
            }}
        />,
    );
    expect(
        screen.getByText(
            /Compared with the scan of 20 Dec 2026 \(6b27c342\)\./,
        ),
    ).toBeTruthy();
    expect(
        screen.getByText(
            "Compared with the scan of 19 Dec 2026 (6b26f0cd): the scan of 20 Dec 2026 did not read it in full.",
        ),
    ).toBeTruthy();
    expect(
        screen.getByText(
            "Not compared: High and critical agent risk rows. The scan of 20 Dec 2026 (6b27c342) did not read every agent file.",
        ),
    ).toBeTruthy();
});

it("names the unit of a count and keeps old counts without one plain", () => {
    render(
        <ReportChanges
            since={{
                scanId: "s",
                at: "2026-12-20T00:00:00.000Z",
                changes: [
                    {
                        area: "agents",
                        before: 3,
                        now: 5,
                        unit: "agent risk rows",
                    },
                    { area: "secrets", before: 1, now: 2 },
                ],
                notComparable: [],
            }}
        />,
    );
    expect(screen.getByText("5 agent risk rows (was 3)")).toBeTruthy();
    expect(screen.getByText("1 → 2")).toBeTruthy();
    expect(screen.queryByText(/files/)).toBeNull();
});

it("never reads as compared when no count moved and no area was compared", () => {
    const since = {
        scanId: "6b26f0cdffff",
        at: "2026-12-19T00:00:00.000Z",
        changes: [],
        notComparable: [
            {
                area: "secrets" as const,
                reason: "earlier-unread" as const,
                detail: "found more credential places than it lists",
            },
        ],
    };
    const { rerender } = render(
        <ReportChanges since={{ ...since, unchanged: 0 }} />,
    );
    expect(
        screen.getByText(
            "Not compared with the scan of 19 Dec 2026 (6b26f0cd): no area was read in full by both scans.",
        ),
    ).toBeTruthy();
    expect(screen.queryByText(/^Compared with the scan of/)).toBeNull();
    rerender(<ReportChanges since={{ ...since, unchanged: 2 }} />);
    expect(
        screen.getByText(
            "No count changed since the scan of 19 Dec 2026 (6b26f0cd) in the 2 areas both scans read in full.",
        ),
    ).toBeTruthy();
    // Stored before the count of compared areas: says some could not be compared.
    rerender(<ReportChanges since={since} />);
    expect(
        screen.getByText(
            "No change found against the scan of 19 Dec 2026 (6b26f0cd), but some areas could not be compared.",
        ),
    ).toBeTruthy();
});
