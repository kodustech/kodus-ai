/** @jest-environment jsdom */
import { render, screen } from "@testing-library/react";

import { ScanStatusBanner } from "./scan-status-banner";

jest.mock("./cancel-scan-button", () => ({
    CancelScanButton: ({ scan }: { scan: { uuid: string } }) => (
        <button type="button">Cancel {scan.uuid}</button>
    ),
}));

const scan = (uuid: string, fullName: string, status: string) =>
    ({
        uuid,
        status,
        repository: { id: uuid, fullName },
        coverage: {
            unitsTotal: 10,
            unitsDone: 4,
            unitsFailed: 0,
            unitsSkippedByBudget: 0,
        },
        spend: { usd: 0.5, inputTokens: 0, outputTokens: 0, requests: 0 },
        budget: {},
        startedAt: new Date().toISOString(),
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
    }) as any;

describe("ScanStatusBanner", () => {
    it("shows every running scan with its own repository and cancel", () => {
        render(
            <ScanStatusBanner
                scans={[
                    scan("a", "acme/api", "running"),
                    scan("b", "acme/web", "running"),
                    scan("c", "acme/old", "completed"),
                ]}
            />,
        );

        expect(screen.getByText("2 scans running")).toBeTruthy();
        expect(screen.getByText("Scanning acme/api")).toBeTruthy();
        expect(screen.getByText("Scanning acme/web")).toBeTruthy();
        expect(screen.getAllByRole("progressbar")).toHaveLength(2);
        expect(screen.getByText("Cancel a")).toBeTruthy();
        expect(screen.getByText("Cancel b")).toBeTruthy();
        expect(screen.queryByText(/acme\/old/)).toBeNull();
    });

    it("shows a single running scan without a count", () => {
        render(<ScanStatusBanner scans={[scan("a", "acme/api", "running")]} />);

        expect(screen.queryByText(/scans running/)).toBeNull();
        expect(screen.getByText("Scanning acme/api")).toBeTruthy();
    });

    it("shows the last scan when none is running", () => {
        render(
            <ScanStatusBanner scans={[scan("c", "acme/old", "completed")]} />,
        );

        expect(screen.getByText(/acme\/old was scanned/)).toBeTruthy();
    });
});

describe("ScanStatusBanner filtered to a repository", () => {
    it("does not claim a repository was never scanned", () => {
        render(<ScanStatusBanner scans={[]} filtered />);

        expect(
            screen.getByText("No recent scan of this repository"),
        ).toBeTruthy();
        expect(screen.queryByText("No repository scanned yet")).toBeNull();
    });
});
