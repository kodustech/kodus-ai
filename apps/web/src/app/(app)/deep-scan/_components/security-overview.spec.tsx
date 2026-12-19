/** @jest-environment jsdom */
import type { SecurityScan } from "@services/security-scans/types";
import { fireEvent, render, screen } from "@testing-library/react";

import { SecurityOverview } from "./security-overview";

const scan = {
    repository: { fullName: "acme/api" },
    status: "completed",
    createdAt: "2026-12-17",
    analyses: ["code", "supply"],
    coverage: { unitsFailed: 1 },
} as SecurityScan;
it("shows the latest run per area and separates incomplete coverage from missing history", () => {
    const navigate = jest.fn();
    render(
        <SecurityOverview
            scans={[
                scan,
                {
                    ...scan,
                    repository: { ...scan.repository, fullName: "older/repo" },
                },
            ]}
            navigate={navigate}
        />,
    );
    expect(screen.queryByText("older/repo")).toBeNull();
    expect(screen.getAllByText("No recent scan")).toHaveLength(2);
    fireEvent.click(
        screen.getByRole("button", { name: /Code security.*Partial/ }),
    );
    fireEvent.click(
        screen.getByRole("button", { name: /Dependencies.*Completed/ }),
    );
    fireEvent.click(screen.getByRole("button", { name: /Cloud environments/ }));
    expect(navigate.mock.calls).toEqual([
        ["findings"],
        ["dependencies"],
        ["cloud"],
    ]);
});
it("takes a failed scan to its history instead of a previous report", () => {
    const navigate = jest.fn();
    render(
        <SecurityOverview
            scans={[{ ...scan, status: "failed", analyses: ["supply"] }, scan]}
            navigate={navigate}
        />,
    );
    fireEvent.click(
        screen.getByRole("button", { name: /Dependencies.*Failed/ }),
    );
    expect(navigate).toHaveBeenCalledWith("scans");
});

it("shows an area the scan only partly read as partial, with what was not read, though the list carries no report", () => {
    render(
        <SecurityOverview
            scans={[
                {
                    ...scan,
                    analyses: ["supply", "infrastructure", "cloud"],
                    coverage: undefined,
                    readGaps: ["cloud", "alerts-off", "secrets"],
                },
            ]}
            navigate={jest.fn()}
        />,
    );
    screen.getByRole("button", { name: /Dependencies.*Partial/ });
    screen.getByRole("button", { name: /Cloud environments.*Partial/ });
    screen.getByRole("button", { name: /Infrastructure as code.*Partial/ });
    screen.getByText(/turn on Dependency alerts/);
    screen.getByText(/possible secrets may be missing/i);
    expect(screen.queryByText("Completed")).toBeNull();
    // No scan reviewed the code: the row says how to get it.
    screen.getByText(/Select Code Security when you run a scan/);
});
it("keeps an area completed when nothing was left unread", () => {
    render(
        <SecurityOverview
            scans={[{ ...scan, analyses: ["supply"], readGaps: ["cloud"] }]}
            navigate={jest.fn()}
        />,
    );
    screen.getByRole("button", { name: /Dependencies.*Completed/ });
});
