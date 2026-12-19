/** @jest-environment jsdom */
import "@testing-library/jest-dom";

import type { RuntimeSuiteRun } from "@services/runtime/contracts";
import { useRunSuite } from "@services/runtime/queries";
import { render, screen, within } from "@testing-library/react";

import { PrRuntimeTab } from "./runtime-tab";

// What the selected Run carries beyond the defaults (a test sets it, the next one resets it).
let mockRunPatch: Record<string, unknown> = {};
jest.mock("@services/runtime/queries", () => ({
    useRuntimeRuns: () => ({}),
    useRuntimeRun: (runId: string) => ({
        data: {
            runId,
            repositoryId: "repo",
            prNumber: 4,
            state: "regression",
            headSha: "abcd1234",
            ...mockRunPatch,
        },
    }),
    useRunStream: () => ({ view: { steps: [] } }),
    useRunSuite: jest.fn(),
}));
jest.mock("@services/permissions/hooks", () => ({
    usePermissionOnEvery: () => false,
}));
jest.mock("@components/runtime/run-actions", () => ({
    ApproveRunButton: () => null,
    RerunButton: () => null,
}));
jest.mock("@components/runtime/connected-findings", () => ({
    ConnectedFindings: () => null,
}));
jest.mock("@components/runtime/tested-paths", () => ({
    TestedPaths: () => null,
    testedSummary: () => "Tested paths",
}));
jest.mock("@components/ui/toaster/use-toast", () => ({ toast: jest.fn() }));

const suite: RuntimeSuiteRun = {
    suiteRunId: "suite",
    environmentId: "env",
    mode: "run",
    state: "failed",
    mainSha: "abcd1234",
    requestedAt: "2026-12-05T20:00:00Z",
    selection: { mode: "full", total: 2 },
    specs: { ran: 2, total: 2 },
    totals: { passed: 0, failed: 2, skipped: 0, notRun: 0 },
    classes: { regression: 1, preExisting: 1, flaky: 0, unclassified: 0 },
    hosts: 1,
    shards: [],
    hostTimes: [],
    specRows: [],
    passed: [],
    canRetry: false,
    failures: [
        {
            spec: "orders.spec.mjs",
            title: "Creates an order",
            group: "regression",
            detail: "regression",
            pr: { attempts: 2, failed: 2 },
            reachedBy: [],
            artifacts: [],
        },
        {
            spec: "promo-banner.spec.mjs",
            title: "Loads promotions",
            group: "pre_existing",
            detail: "pre_existing",
            pr: { attempts: 2, failed: 2 },
            reachedBy: [],
            artifacts: [],
        },
    ],
    quarantineDecisions: [
        {
            spec: "promo-banner.spec.mjs",
            version: 1,
            reason: "pre_existing",
            executed: true,
            suppressedTitles: ["Loads promotions"],
            newTitles: [],
        },
    ],
};

const proofTab = (
    <PrRuntimeTab
        repositoryId="repo"
        prNumber={4}
        selectedRunId="selected"
        latestRunId="latest"
    />
);

it("shows the selected run's suite verdict, failed tests and quarantine decisions inside Proof", () => {
    (useRunSuite as jest.Mock).mockReturnValue({ data: suite });
    render(proofTab);
    expect(useRunSuite).toHaveBeenCalledWith("selected", false);
    const section = within(screen.getByRole("region", { name: "Flows" }));
    expect(section.getByRole("region", { name: "Verdict" })).toHaveTextContent(
        "1 regression",
    );
    const failures = section.getByRole("region", { name: "Failed tests" });
    expect(failures).toHaveTextContent("orders.spec.mjs");
    expect(failures).toHaveTextContent("promo-banner.spec.mjs");
    expect(
        section.getByRole("region", { name: "Quarantine decisions" }),
    ).toHaveTextContent("1 quarantined specs executed");
});

it.each([undefined, null])(
    "omits the suite section when the query returns %s",
    (data) => {
        (useRunSuite as jest.Mock).mockReturnValue({ data });
        render(proofTab);
        expect(
            screen.queryByRole("region", { name: "Flows" }),
        ).not.toBeInTheDocument();
        expect(screen.getByText("What Kody tested")).toBeInTheDocument();
    },
);

it("a Run left only with changes no request reaches reads as its check does: review as code", () => {
    (useRunSuite as jest.Mock).mockReturnValue({ data: undefined });
    mockRunPatch = {
        state: "partly_tested",
        check: {
            conclusion: "neutral",
            title: "No request reaches these changes · review them as code",
        },
    };
    try {
        render(proofTab);
        expect(screen.getByText("Review as code")).toBeInTheDocument();
        expect(screen.queryByText("Partly tested")).not.toBeInTheDocument();
    } finally {
        mockRunPatch = {};
    }
});
