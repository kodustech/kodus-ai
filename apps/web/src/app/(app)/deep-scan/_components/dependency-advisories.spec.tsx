/** @jest-environment jsdom */
import { configureAdvisories } from "@services/security-scans/fetch";
import type { SecurityScan } from "@services/security-scans/types";
import { fireEvent, render, screen } from "@testing-library/react";

import { DependencyAdvisories } from "./dependency-advisories";

jest.mock("@services/security-scans/fetch", () => ({
    configureAdvisories: jest.fn(),
}));
jest.mock("@services/permissions/hooks", () => ({ usePermission: () => true }));
const scan = { uuid: "scan", repository: { id: "123" } } as SecurityScan;
it("requires opt-in and shows published IDs for the checked version", async () => {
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
    render(<DependencyAdvisories scan={scan} initial={{ enabled: false }} />);
    expect(screen.getByText(/including private ones/)).toBeTruthy();
    expect(configureAdvisories).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("switch"));
    expect((await screen.findByRole("link")).getAttribute("href")).toBe(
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
