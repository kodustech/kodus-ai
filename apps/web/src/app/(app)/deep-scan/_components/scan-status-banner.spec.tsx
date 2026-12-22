/** @jest-environment jsdom */
import { act, fireEvent, render, screen } from "@testing-library/react";

import { ScanStatusBanner } from "./scan-status-banner";

jest.mock("@services/permissions/hooks", () => ({ usePermission: () => true }));
jest.mock("@tanstack/react-query", () => ({
    useQueryClient: () => ({ invalidateQueries: jest.fn() }),
}));
jest.mock("@services/security-scans/fetch", () => ({
    securityScansPath: () => "/security-scans",
    startSecurityScan: jest.fn(),
}));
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

    it("moves before the first file ends: the clock, and the checks done", () => {
        jest.useFakeTimers();
        try {
            const early = scan("a", "acme/api", "running");
            early.coverage.unitsDone = 0;
            early.coverage.forecast = { lensRuns: 20, refinedAfter: 6 };
            render(<ScanStatusBanner scans={[early]} />);

            expect(
                screen.getByText(
                    /0 of 10 files finished, at least 6 of 20 checks done/,
                ),
            ).toBeTruthy();
            expect(screen.queryByText(/5 minutes ago/)).toBeNull();
            act(() => {
                jest.advanceTimersByTime(5 * 60_000);
            });
            expect(screen.getByText(/5 minutes ago/)).toBeTruthy();
        } finally {
            jest.useRealTimers();
        }
    });

    it("shows a single running scan without a count", () => {
        render(<ScanStatusBanner scans={[scan("a", "acme/api", "running")]} />);

        expect(screen.queryByText(/scans running/)).toBeNull();
        expect(screen.getByText("Scanning acme/api")).toBeTruthy();
    });

    it("shows the last scan when none is running", () => {
        const whole = scan("c", "acme/old", "completed");
        whole.coverage.unitsDone = 10;
        render(<ScanStatusBanner scans={[whole]} />);

        expect(screen.getByText(/acme\/old was scanned/)).toBeTruthy();
    });

    it("does not read as clean when the scan read 4 of 2,027 files", () => {
        const part = scan("c", "acme/big", "completed");
        part.coverage = {
            unitsTotal: 2027,
            unitsDone: 4,
            unitsFailed: 0,
            unitsSkippedByBudget: 0,
            filesBeyondPlan: 3896,
        };
        const { container } = render(<ScanStatusBanner scans={[part]} />);

        expect(
            screen.getByText(/acme\/big: 4 of 2,027 files read/),
        ).toBeTruthy();
        expect(screen.queryByText(/was scanned/)).toBeNull();
        expect(container.firstElementChild?.className).toContain(
            "border-warning",
        );
        expect(container.firstElementChild?.className).not.toContain(
            "border-success",
        );
        // The files the plan left out show for a completed scan too.
        expect(
            screen.getByText(/3896 files past the plan's limit not read/),
        ).toBeTruthy();
    });

    it("keeps a scan that read everything green", () => {
        const whole = scan("c", "acme/old", "completed");
        whole.coverage.unitsDone = 10;
        const { container } = render(<ScanStatusBanner scans={[whole]} />);
        expect(container.firstElementChild?.className).toContain(
            "border-success",
        );
    });

    it("keeps the files past the plan in a failed scan's banner", () => {
        const failed = scan("c", "acme/old", "failed");
        failed.error = "The model provider refused.";
        failed.coverage.filesBeyondPlan = 12;
        render(<ScanStatusBanner scans={[failed]} />);
        expect(
            screen.getByText(/The model provider refused\. · 12 files past/),
        ).toBeTruthy();
    });

    it("wraps a 300-character detail to three lines, shows all of it in the title and opens on Show more", () => {
        const failed = scan("c", "acme/old", "failed");
        failed.error = "x".repeat(300);
        render(<ScanStatusBanner scans={[failed]} />);
        const detail = screen.getByTitle("x".repeat(300));
        expect(detail.className).toContain("line-clamp-3");
        expect(detail.className).toContain("wrap-anywhere");
        fireEvent.click(screen.getByRole("button", { name: "Show more" }));
        expect(detail.className).not.toContain("line-clamp-3");
        screen.getByRole("button", { name: "Show less" });
    });
});

describe("ScanStatusBanner filtered to a repository", () => {
    it("does not claim a repository was never scanned", () => {
        render(<ScanStatusBanner scans={[]} filtered />);

        expect(screen.getByText("No scan of this repository yet")).toBeTruthy();
        expect(screen.queryByText("No repository scanned yet")).toBeNull();
    });
});

it("keeps mapping indeterminate and respects reduced motion", () => {
    const mapping = scan("a", "acme/api", "running");
    delete mapping.coverage;
    const { container, rerender } = render(
        <ScanStatusBanner scans={[mapping]} />,
    );
    expect(screen.getByRole("progressbar").hasAttribute("aria-valuenow")).toBe(
        false,
    );
    const sweep = () =>
        container
            .getElementsByClassName(
                "motion-safe:animate-[spin_3s_linear_infinite]",
            )
            .item(0);
    expect(sweep()).toBeTruthy();
    rerender(<ScanStatusBanner scans={[scan("a", "acme/api", "running")]} />);
    expect(screen.getByRole("progressbar").getAttribute("aria-valuenow")).toBe(
        "40",
    );
    rerender(<ScanStatusBanner scans={[scan("a", "acme/api", "completed")]} />);
    expect(sweep()).toBeNull();
});

it("does not call a scan clean when the plan could not hold every file", () => {
    const done = scan("a", "acme/api", "completed");
    done.coverage = {
        ...done.coverage,
        unitsDone: 10,
        filesBeyondPlan: 3,
        mapFailedLanguages: ["Go"],
    };
    render(<ScanStatusBanner scans={[done]} />);

    expect(
        screen.getByText(/3 files past the plan's limit not read/),
    ).toBeTruthy();
    expect(screen.getByText(/could not map Go files/)).toBeTruthy();
});

it("says how much the code read when the scan stopped at the spending limit, without promising a continuation", () => {
    const stopped = scan("a", "acme/api", "stopped_by_budget");
    stopped.coverage = {
        unitsTotal: 2028,
        unitsDone: 6,
        unitsFailed: 0,
        unitsSkippedByBudget: 3,
        filesBeyondPlan: 3896,
    };
    render(<ScanStatusBanner scans={[stopped]} />);

    expect(
        screen.getByText(
            "Code: 6 of 2,028 files read in full. A next run that is not a full scan carries on with the files not yet read if the branch has not moved.",
        ),
    ).toBeTruthy();
    expect(
        screen.getByText(
            "3,896 more files fall past the plan limit and are not planned.",
        ),
    ).toBeTruthy();
    expect(screen.queryByText(/run it again to continue/)).toBeNull();
});

const FORECAST = {
    plan: 2028,
    hitBearing: 537,
    lensRuns: 12_000,
    hitBearingLensRuns: 1349,
    lensCounts: "6".repeat(2028),
    usdPerLensRun: { low: 0.0465, high: 0.064 },
    basis: "last_scan",
};

describe("ScanStatusBanner forecast and stopped scans", () => {
    it("says on a stopped scan how many files were read, how many were not examined and where the next run starts", () => {
        const stopped = scan("s", "acme/api", "stopped_by_budget");
        stopped.budget = { maxUsd: 3 };
        stopped.coverage = {
            unitsTotal: 2028,
            unitsDone: 6,
            unitsFailed: 0,
            unitsSkippedByBudget: 3,
            filesBeyondPlan: 3896,
            forecast: FORECAST,
        };
        render(<ScanStatusBanner scans={[stopped]} />);

        expect(
            screen.getByText(
                "Code: 6 of 2,028 files read in full. A next run that is not a full scan carries on with the files not yet read if the branch has not moved.",
            ),
        ).toBeTruthy();
        expect(
            screen.getByText(
                "3,896 more files fall past the plan limit and are not planned.",
            ),
        ).toBeTruthy();
        expect(
            screen.getByText(
                "Forecast at this limit: about 7-10 files. Read in full: 6.",
            ),
        ).toBeTruthy();
        expect(document.body.textContent).not.toMatch(
            /run it again to continue/i,
        );
    });

    it("puts the files read before the rest of the detail", () => {
        const stopped = scan("s", "acme/api", "stopped_by_budget");
        stopped.coverage = {
            unitsTotal: 10,
            unitsDone: 4,
            unitsFailed: 0,
            unitsSkippedByBudget: 6,
        };
        const { container } = render(<ScanStatusBanner scans={[stopped]} />);

        const paragraphs = [...container.querySelectorAll("p")].map(
            (p) => p.textContent,
        );
        expect(paragraphs[1]).toMatch(/^Code: 4 of 10 files read in full\./);
    });

    it("shows the forecast under the progress bar once the plan is made, as a range with its basis", () => {
        const running = scan("a", "acme/api", "running");
        running.budget = { maxUsd: 3 };
        running.coverage = {
            unitsTotal: 2028,
            unitsDone: 1,
            unitsFailed: 0,
            unitsSkippedByBudget: 0,
            forecast: FORECAST,
        };
        render(<ScanStatusBanner scans={[running]} />);

        expect(
            screen.getByText(
                "USD 3 reads about 7-10 of 2,028 files. Based on the last scan of this repository.",
            ),
        ).toBeTruthy();
    });

    it("shows no forecast while the repository is still being mapped", () => {
        const running = scan("a", "acme/api", "running");
        running.coverage = { ...running.coverage, unitsTotal: 0 };
        render(<ScanStatusBanner scans={[running]} />);

        expect(screen.queryByText(/files with a route/)).toBeNull();
    });
});

describe("a running scan whose cloud read already failed", () => {
    const running = (over: Record<string, unknown> = {}) => ({
        ...scan("a", "acme/api", "running"),
        teamId: "team",
        cloudProgress: [
            {
                connectionId: "c_" + "a".repeat(32),
                name: "Prod",
                status: "failed",
                cause: "trust-denied",
                at: new Date().toISOString(),
            },
            {
                connectionId: "c_" + "b".repeat(32),
                name: "Dev",
                status: "read",
                at: new Date().toISOString(),
            },
        ],
        ...over,
    });

    it("names the account and its cause, and holds the re-run until the scan ends", () => {
        render(<ScanStatusBanner scans={[running()]} />);

        expect(screen.getByText(/Prod was not read:/)).toBeTruthy();
        expect(screen.getByText(/does not trust this connection/)).toBeTruthy();
        expect(screen.queryByText(/Dev was not read/)).toBeNull();
        const button = screen.getByRole("button", {
            name: "Re-run this account",
        });
        expect((button as HTMLButtonElement).disabled).toBe(true);
        screen.getByText("Available when this scan ends");
        expect(
            screen
                .getByRole("link", { name: "Open the connection" })
                .getAttribute("href"),
        ).toBe("/settings/plugins#cloud");
    });

    it("shows nothing about the cloud when no account failed", () => {
        render(
            <ScanStatusBanner
                scans={[running({ cloudProgress: undefined })]}
            />,
        );
        expect(screen.queryByText(/was not read/)).toBeNull();
    });
});
