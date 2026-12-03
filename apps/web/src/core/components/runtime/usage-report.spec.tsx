/** @jest-environment jsdom */
import "@testing-library/jest-dom";

import { usePermission } from "@services/permissions/hooks";
import { getRuntimeUsageCsv } from "@services/runtime/api";
import type { RuntimeUsageReport } from "@services/runtime/contracts";
import {
    useRuntimeEnvironments,
    useRuntimeSettings,
    useRuntimeUsageReport,
} from "@services/runtime/queries";
import {
    fireEvent,
    render,
    screen,
    waitFor,
    within,
} from "@testing-library/react";

import { RuntimeUsageContent } from "./usage-report";

jest.mock("recharts", () => ({
    ResponsiveContainer: () => null,
}));
jest.mock("next/navigation", () => ({
    usePathname: () => "/token-usage",
}));
jest.mock("@services/permissions/hooks", () => ({ usePermission: jest.fn() }));
jest.mock("@services/runtime/queries", () => ({
    useRuntimeUsageReport: jest.fn(),
    useRuntimeSettings: jest.fn(),
    useRuntimeEnvironments: jest.fn(),
}));
jest.mock("@services/runtime/api", () => ({ getRuntimeUsageCsv: jest.fn() }));
jest.mock("@components/ui/toaster/use-toast", () => ({ toast: jest.fn() }));

const machine = {
    claims: 2,
    gbMinutes: 40,
    vcpuMinutes: null,
    buildMinutes: 2,
    unmeasured: { memory: 0, cpu: 2 },
    hostUsd: 0.01,
    hostUnpriced: 0,
    unitUsd: null,
};
const report: RuntimeUsageReport = {
    organizationId: "org-a",
    month: "2026-11",
    from: "2026-11-01T00:00:00.000Z",
    to: "2026-12-01T00:00:00.000Z",
    filters: {},
    generatedAt: "2026-11-20T12:00:00.000Z",
    counts: {
        runs: 1,
        runsListed: 1,
        prs: 1,
        setups: 0,
        sandboxSessions: 0,
        sandboxOperations: {
            total: 0,
            refused: 0,
            failed: 0,
            durationMs: 0,
            partial: false,
        },
        claimsTruncated: false,
    },
    wallTime: {
        runs: { count: 1, p50Minutes: 12, p95Minutes: 12, totalMinutes: 12 },
        setups: {
            count: 0,
            p50Minutes: null,
            p95Minutes: null,
            totalMinutes: 0,
        },
        sandboxSessions: {
            count: 0,
            p50Minutes: null,
            p95Minutes: null,
            totalMinutes: 0,
        },
    },
    machine: {
        total: machine,
        byConsumer: [{ consumer: "runtime", side: "pr", ...machine }],
        unitPrices: null,
    },
    llm: { source: "not_measured", total: null, byAgent: [] },
    cost: {
        perRun: {
            runs: 1,
            completeRuns: 0,
            pricedUsd: 0.01,
            unpricedParts: { machines: 0, llm: 1, total: 1 },
            perCompleteRun: null,
        },
        kodusUsd: 0.01,
        complete: false,
    },
    pricing: {
        hosts: [],
        ownHostUsdPerHour: null,
        effectiveUsdPerGbHour: null,
        llmModels: [],
    },
    runs: [
        {
            runId: "run-1",
            repositoryId: "repo-1",
            repositoryName: "acme/shop",
            environmentId: "env-1",
            prNumber: 7,
            trigger: "comment",
            state: "regression",
            verdict: "final",
            requestedAt: "2026-11-03T10:00:00.000Z",
            finishedAt: "2026-11-03T10:12:00.000Z",
            wallMinutes: 12,
            start: "pool",
            bootMs: 120_000,
            phaseMs: { boot: 90_000, apply: 30_000 },
            bootPhases: {},
            capacityWaitMs: null,
            machine: {
                claims: 2,
                gbMinutes: 40,
                vcpuMinutes: null,
                buildMinutes: 2,
                unmeasured: { memory: 0, cpu: 2 },
                unitUsd: null,
                usd: 0.01,
                paidBy: "kodus",
            },
            llm: {
                tokens: 0,
                usd: null,
                customerUsd: 0,
                source: "not_measured",
            },
            totalUsd: 0.01,
            complete: false,
        },
    ],
};

beforeEach(() => {
    (useRuntimeSettings as jest.Mock).mockReturnValue({
        data: {
            repositories: [
                { repositoryId: "repo-1", repositoryName: "acme/shop" },
            ],
        },
    });
    (useRuntimeEnvironments as jest.Mock).mockReturnValue({ data: [] });
    (useRuntimeUsageReport as jest.Mock).mockReturnValue({
        data: report,
        isLoading: false,
        isError: false,
    });
    (getRuntimeUsageCsv as jest.Mock).mockReset().mockResolvedValue({
        filename: "kody-runtime-usage-2026-11.csv",
        text: "run_id\r\n",
    });
});

describe("the Runtime usage content", () => {
    it("charts machine usage, groups retries, and keeps LLM spend out of the report", () => {
        (usePermission as jest.Mock).mockReturnValue(true);
        const first = report.runs[0];
        (useRuntimeUsageReport as jest.Mock).mockReturnValue({
            data: {
                ...report,
                runs: [
                    first,
                    { ...first, runId: "retry" },
                    {
                        ...first,
                        runId: "other-repo",
                        repositoryId: "repo-2",
                        repositoryName: "acme/api",
                    },
                ],
            },
            isLoading: false,
            isError: false,
        });
        render(<RuntimeUsageContent />);

        expect(
            screen.getByText("Machine usage by pull request"),
        ).toBeInTheDocument();
        expect(
            screen.getByRole("img", { name: /Cost by pull request/ }),
        ).toBeInTheDocument();
        const table = screen.getByRole("table", {
            name: "Machine usage per pull request",
        });
        expect(within(table).getAllByRole("row")).toHaveLength(3);
        expect(
            within(table).getByRole("link", { name: "#7 · acme/shop" }),
        ).toHaveAttribute("href", "/pull-requests/repo-1/7?tab=runtime");
        expect(within(table).getByText("$0.02")).toBeInTheDocument();
        fireEvent.click(
            within(table).getByRole("button", {
                name: "View 2 runs for #7 · acme/shop",
            }),
        );
        expect(
            table.querySelector('a[href="/runtime/runs/retry"]'),
        ).toBeInTheDocument();
        fireEvent.click(screen.getByRole("button", { name: "CPU" }));
        expect(
            screen.getByText("No cpu data for these pull requests."),
        ).toBeInTheDocument();
        expect(
            screen.queryByText(/LLM by agent|Token usage|Total cost/),
        ).not.toBeInTheDocument();
    });

    it("filters the chart and activity by exact PR number in the selected report", () => {
        (usePermission as jest.Mock).mockReturnValue(true);
        const first = report.runs[0];
        (useRuntimeUsageReport as jest.Mock).mockReturnValue({
            data: {
                ...report,
                runs: [first, { ...first, runId: "run-2", prNumber: 70 }],
            },
            isLoading: false,
            isError: false,
        });
        render(<RuntimeUsageContent />);

        const filters = screen.getByRole("group", {
            name: "Machine usage filters",
        });
        for (const name of ["Month", "Repository", "Environment"]) {
            expect(
                within(filters).getByRole("combobox", { name }),
            ).toBeInTheDocument();
        }
        const input = screen.getByRole("searchbox", {
            name: "Filter by PR number",
        });
        fireEvent.change(input, { target: { value: "#7" } });
        expect(
            screen.getByRole("link", { name: "#7 · acme/shop" }),
        ).toBeInTheDocument();
        expect(
            screen.queryByRole("link", { name: "#70 · acme/shop" }),
        ).not.toBeInTheDocument();

        fireEvent.change(input, { target: { value: "8" } });
        expect(
            screen.getByText("No matching pull requests in this report."),
        ).toBeInTheDocument();
        expect(
            screen.queryByRole("img", { name: /Cost by pull request/ }),
        ).not.toBeInTheDocument();
    });

    it("adds an e2e suite table when the month has suite runs: a line per kind with runs and machine minutes, and only the savings it measured", () => {
        (usePermission as jest.Mock).mockReturnValue(true);
        (useRuntimeUsageReport as jest.Mock).mockReturnValue({
            data: {
                ...report,
                suite: {
                    lines: [
                        { kind: "pr", runs: 212, minutes: 1140 },
                        { kind: "baseline", runs: 31, minutes: 390 },
                        { kind: "rerun", runs: 64, minutes: 150 },
                        { kind: "shadow", runs: 9, minutes: 160 },
                    ],
                    unmeasuredRuns: 0,
                    saved: { minutes: 520, shadowedRuns: 9 },
                },
            },
            isLoading: false,
            isError: false,
        });
        render(<RuntimeUsageContent />);
        fireEvent.click(screen.getByText("Machine usage details"));
        const suite = screen.getByRole("region", { name: "e2e suite" });
        expect(suite).toHaveTextContent("1,840 machine minutes");
        const rows = within(suite)
            .getAllByRole("row")
            .slice(1)
            .map((r) =>
                Array.from(r.querySelectorAll("td,th")).map(
                    (c) => c.textContent,
                ),
            );
        expect(rows).toEqual([
            ["PR", "First pass on each pull request", "212", "1,140"],
            ["Baseline", "Whole suite on main, with coverage", "31", "390"],
            [
                "Re-run",
                "Failed specs again, on the PR and on main",
                "64",
                "150",
            ],
            [
                "Shadow",
                "Whole suite in the background to check selection",
                "9",
                "160",
            ],
        ]);
        expect(suite).toHaveTextContent(
            "In the 9 selected runs a full shadow run also covered, selection saved 520 minutes.",
        );
    });

    it("has no e2e suite table for a month without suite runs", () => {
        (usePermission as jest.Mock).mockReturnValue(true);
        (useRuntimeUsageReport as jest.Mock).mockReturnValue({
            data: { ...report, suite: { lines: [], unmeasuredRuns: 0 } },
            isLoading: false,
            isError: false,
        });
        render(<RuntimeUsageContent />);
        expect(
            screen.queryByRole("region", { name: "e2e suite" }),
        ).not.toBeInTheDocument();
    });

    it("exports the month's CSV with the chosen filters", async () => {
        (usePermission as jest.Mock).mockReturnValue(true);
        const createObjectURL = jest.fn(() => "blob:usage");
        Object.assign(URL, { createObjectURL, revokeObjectURL: jest.fn() });
        const saved = jest
            .spyOn(HTMLAnchorElement.prototype, "click")
            .mockImplementation(() => undefined);
        render(<RuntimeUsageContent />);

        fireEvent.click(screen.getByRole("button", { name: "Export CSV" }));

        await waitFor(() => expect(saved).toHaveBeenCalled());
        saved.mockRestore();
        expect(getRuntimeUsageCsv).toHaveBeenCalledWith({
            month: expect.stringMatching(/^\d{4}-\d{2}$/),
        });
    });

    it("asks anyone but the owner to ask the owner, and never fetches the report for them", () => {
        (usePermission as jest.Mock).mockReturnValue(false);
        render(<RuntimeUsageContent />);
        expect(
            screen.getByText("Usage is for the organization's owner"),
        ).toBeInTheDocument();
        expect(
            screen.queryByRole("button", { name: "Export CSV" }),
        ).not.toBeInTheDocument();
        expect(
            (useRuntimeUsageReport as jest.Mock).mock.calls.at(-1)?.[1],
        ).toBe(false);
    });
});
