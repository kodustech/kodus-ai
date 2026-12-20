/** @jest-environment jsdom */
import { render, screen } from "@testing-library/react";

import { ScanForecast, ScanPlanLine } from "./scan-forecast";

const scans: any[] = [];
jest.mock("@services/security-scans/hooks", () => ({
    useSecurityScans: () => ({ data: scans }),
}));

const lastScan = (over: Record<string, unknown> = {}) => ({
    repository: { id: "repo-1" },
    status: "stopped_by_budget",
    coverage: {
        forecast: {
            plan: 2028,
            hitBearing: 537,
            lensRuns: 12_000,
            hitBearingLensRuns: 1349,
            lensCounts: "6".repeat(2028),
            usdPerLensRun: { low: 0.04, high: 0.05 },
            basis: "default",
            actual: { lensRuns: 55, usd: 2.84 },
        },
    },
    ...over,
});

beforeEach(() => {
    scans.length = 0;
});

describe("ScanForecast", () => {
    it("says what the limit reaches on a repository scanned before, from what that scan spent per lens run", () => {
        scans.push(lastScan());
        render(<ScanForecast repositoryId="repo-1" maxUsd={3} />);

        const text = screen.getByTestId("scan-forecast").textContent!;
        expect(text).toContain("USD 3 reads about 7-10 of 2,028 files.");
        expect(text).toContain("Based on the last scan of this repository.");
        // Every dollar figure but the limit typed is a range.
        const money = text.match(/USD [\d.]+(?:-[\d.]+)?/g)!;
        expect(money.filter((m) => !m.includes("-"))).toEqual(["USD 3"]);
        expect(text).not.toMatch(/reaches the end|run it again/i);
    });

    it("shows what the files with a hit need when no limit is typed", () => {
        scans.push(lastScan());
        render(<ScanForecast repositoryId="repo-1" />);

        expect(screen.getByTestId("scan-forecast").textContent).toMatch(
            /The 537 files with a route, check or risky call need about USD \d+-\d+\./,
        );
    });

    it("shows nothing for a repository never scanned, or a scan with no forecast", () => {
        scans.push(lastScan({ repository: { id: "other" } }));
        scans.push(lastScan({ coverage: {} }));
        scans.push(lastScan({ status: "failed" }));
        const { container } = render(
            <ScanForecast repositoryId="repo-1" maxUsd={3} />,
        );
        expect(container.innerHTML).toBe("");
    });

    it("is silent when the picked model or the mode is not the last scan's", () => {
        scans.push(lastScan({ modelId: "expensive" }));
        const { container, rerender } = render(
            <ScanForecast repositoryId="repo-1" maxUsd={3} modelId="cheap" />,
        );
        expect(container.innerHTML).toBe("");
        rerender(
            <ScanForecast
                repositoryId="repo-1"
                maxUsd={3}
                modelId="expensive"
                mode="incremental"
            />,
        );
        expect(container.innerHTML).toBe("");
        rerender(
            <ScanForecast
                repositoryId="repo-1"
                maxUsd={3}
                modelId="expensive"
                mode="full"
            />,
        );
        expect(screen.getByTestId("scan-forecast")).toBeTruthy();
    });
});

describe("ScanPlanLine", () => {
    it("says how many of the repository's files the last plan holds, from the same forecast", () => {
        scans.push(
            lastScan({
                coverage: {
                    filesBeyondPlan: 3896,
                    forecast: lastScan().coverage.forecast,
                },
            }),
        );
        render(<ScanPlanLine repositoryId="repo-1" mode="full" />);

        expect(screen.getByTestId("scan-plan").textContent).toBe(
            "Plan: 2,028 of 5,924 files in this repository. 3,896 are past the plan's limit and are never read.",
        );
    });

    it("makes no estimate for a repository never scanned and says when the plan appears", () => {
        scans.push(lastScan({ repository: { id: "other" } }));
        render(<ScanPlanLine repositoryId="repo-1" mode="full" />);

        const text = screen.getByTestId("scan-plan").textContent!;
        expect(text).toBe(
            "The plan is made when the scan starts. Its size appears in the banner within a minute.",
        );
        expect(text).not.toMatch(/\d/);
    });

    it("is silent for an incremental run of a repository that has a plan", () => {
        scans.push(lastScan());
        const { container } = render(
            <ScanPlanLine repositoryId="repo-1" mode="incremental" />,
        );
        expect(container.innerHTML).toBe("");
    });
});
