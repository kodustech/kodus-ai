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
    expect(screen.getByText(/1 count went up since the scan of/)).toBeTruthy();
    expect(screen.getByText("Credentials written in the code (all places)")).toBeTruthy();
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
            since={{ scanId: "s", at: "2026-12-12T00:00:00.000Z", changes: [], notComparable: [] }}
        />,
    );
    expect(container.innerHTML).toBe("");
});
