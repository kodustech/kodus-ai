/** @jest-environment jsdom */
import type { IssueListItem } from "@services/issues/types";
import { getSecurityScan } from "@services/security-scans/fetch";
import type { SecurityScan } from "@services/security-scans/types";
import { fireEvent, render, screen } from "@testing-library/react";

import { FixQueue } from "./fix-queue";

jest.mock("@services/security-scans/fetch", () => ({
    getSecurityScan: jest.fn(),
}));

const report = (secret: boolean) => ({
    applicationReport: {
        catalog: false,
        partial: false,
        buckets: [],
        sources: [
            {
                repository: { fullName: "org/app" },
                packages: [],
                resources: [],
                partial: false,
                secretRisks: secret
                    ? [
                          {
                              rule: "repository-secret",
                              severity: "high",
                              path: "src/config.ts",
                              line: 3,
                          },
                      ]
                    : [],
            },
        ],
    },
});

it("lists code, repository and earlier-scan fixes in one queue", async () => {
    jest.mocked(getSecurityScan)
        .mockResolvedValueOnce(report(false) as never)
        .mockResolvedValueOnce(report(true) as never);
    const scans = [
        { uuid: "new", status: "completed", contextProfile: "repository" },
        { uuid: "old", status: "completed", contextProfile: "repository" },
    ] as SecurityScan[];
    const findings = [
        {
            uuid: "f1",
            title: "IDOR on invoices",
            severity: "high",
            status: "open",
            filePath: "src/invoices.ts",
        },
    ] as IssueListItem[];
    render(<FixQueue scans={scans} findings={findings} />);
    expect(screen.getByText("IDOR on invoices")).toBeTruthy();
    expect(screen.getByText("Confirmed by a second agent")).toBeTruthy();
    expect(await screen.findByText(/1 fixed since the last scan/)).toBeTruthy();
});

it("opens the lower priority items and closes them again", () => {
    const findings = [
        { uuid: "h", title: "High one", severity: "high", status: "open" },
        { uuid: "m", title: "Medium one", severity: "medium", status: "open" },
    ] as IssueListItem[];
    render(<FixQueue scans={[]} findings={findings} />);
    expect(screen.queryByText("Medium one")).toBeNull();
    fireEvent.click(screen.getByText("Show 1 lower priority"));
    expect(screen.getByText("Medium one")).toBeTruthy();
    fireEvent.click(screen.getByText("Show only the first to fix"));
    expect(screen.queryByText("Medium one")).toBeNull();
});
