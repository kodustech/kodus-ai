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
