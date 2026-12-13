/** @jest-environment jsdom */
import "@testing-library/jest-dom";

import type { ReactNode } from "react";
import { browserLanes } from "@services/runtime/model/__fixtures__/browser-lanes";
import {
    healthRegressionRun,
    healthRegressionView,
    newRouteRun,
    newRouteView,
    regressionRun,
    regressionView,
} from "@services/runtime/model/__fixtures__/run-detail";
import { buildFindings } from "@services/runtime/model/findings";
import {
    fireEvent,
    render,
    renderHook,
    screen,
    within,
} from "@testing-library/react";

import {
    findingAnchorId,
    RunFindingsView,
    useLinkedStep,
} from "./run-findings";

jest.mock("@services/runtime/queries", () => ({
    useFindingFeedback: jest.fn(),
    useRunReproduction: () => ({ isPending: true }),
}));
jest.mock("next/link", () => ({
    __esModule: true,
    default: ({
        href,
        children,
        ...rest
    }: {
        href: string;
        children: ReactNode;
    }) => (
        <a href={href} {...rest}>
            {children}
        </a>
    ),
}));
// Its media hook reads the API client (next-auth); browser-evidence.spec.tsx covers it.
jest.mock("./browser-evidence", () => ({
    BrowserEvidence: ({ focusStep }: { focusStep?: number }) => (
        <div
            role="region"
            aria-label="Browser evidence"
            data-focus-step={focusStep}
        />
    ),
}));
jest.mock("./evidence-link", () => ({
    EvidenceLink: ({ children }: { children: ReactNode }) => (
        <button type="button">{children}</button>
    ),
}));

const findings = () => buildFindings(regressionRun(), regressionView().steps);

describe("RunFindingsView", () => {
    it("shows the paired API proof above the technical details in the PR", () => {
        render(
            <RunFindingsView
                focused
                runId="run-2"
                findings={findings().slice(0, 1)}
            />,
        );
        const card = screen.getByRole("article");
        expect(card).toHaveTextContent("POST /orders");
        const proof = within(card).getByRole("region", {
            name: "Base and pull request comparison",
        });
        expect(proof).toHaveTextContent("This PR");
        expect(proof).toHaveTextContent("500");
    });

    it("keeps the recorded status comparison when the attempts are gone", () => {
        const run = regressionRun();
        const [recorded] = run.probes!;
        const [finding] = buildFindings(
            {
                ...run,
                findings: [
                    { ...recorded, statusChange: { base: 200, pr: 500 } },
                ],
                probes: [],
            },
            [],
        );
        render(<RunFindingsView focused runId="run-2" findings={[finding]} />);
        const proof = screen.getByRole("region", {
            name: "Base and pull request comparison",
        });
        expect(proof).toHaveTextContent("200");
        expect(proof).toHaveTextContent("500");
        expect(proof).not.toHaveTextContent("Response unavailable");
        expect(screen.queryByText("Attempts and logs")).not.toBeInTheDocument();
    });

    it("shows browser evidence directly in the selected finding, once", () => {
        const [finding] = findings();
        render(
            <RunFindingsView
                focused
                runId="run-2"
                findings={[{ ...finding, lanes: browserLanes() }]}
            />,
        );
        const browser = screen.getByRole("region", {
            name: "Browser evidence",
        });
        expect(browser.closest("details")).toBeNull();
        expect(screen.getAllByLabelText("Browser evidence")).toHaveLength(1);
    });

    it("votes per finding", () => {
        const onVote = jest.fn();
        render(
            <RunFindingsView
                runId="run-2"
                findings={findings()}
                onVote={onVote}
            />,
        );
        fireEvent.click(
            screen.getByRole("button", { name: "Useful: POST /orders" }),
        );
        expect(onVote).toHaveBeenCalledWith("orders-coupon", "up");
    });

    it("has an empty state when no regressions were found", () => {
        render(<RunFindingsView runId="run-1" findings={[]} />);
        expect(screen.getByText("No regressions found")).toBeInTheDocument();
        expect(
            screen.getByText(/Matched base version on every tested path/),
        ).toBeInTheDocument();
    });

    it("notes new routes when the PR adds a route main lacks", () => {
        render(
            <RunFindingsView
                runId="run-1"
                findings={[]}
                compared
                newEndpoints={1}
            />,
        );
        expect(screen.getByText("No regressions found")).toBeInTheDocument();
        expect(
            screen.getByText(/1 new route added by this PR/),
        ).toBeInTheDocument();
    });

    it("does not claim main and this PR agreed when nothing was compared", () => {
        render(
            <RunFindingsView runId="run-1" findings={[]} compared={false} />,
        );
        expect(
            screen.getByText("Could not compare base and PR"),
        ).toBeInTheDocument();
        expect(
            screen.queryByText(/No regressions found/),
        ).not.toBeInTheDocument();
    });

    it("says the finding is missing from the record instead of 'nothing compared'", () => {
        render(
            <RunFindingsView
                runId="run-1"
                findings={[]}
                compared={false}
                missing
            />,
        );
        expect(
            screen.getByText("Regression recorded — details unavailable"),
        ).toBeInTheDocument();
    });

    it("offers Copy prompt instead of Mark as intended", () => {
        render(
            <RunFindingsView
                runId="run-2"
                findings={findings()}
                onMarkIntended={jest.fn()}
            />,
        );
        expect(
            screen.getAllByRole("button", { name: "Copy prompt" }).length,
        ).toBeGreaterThan(0);
        expect(
            screen.queryByRole("button", { name: /Mark as intended/ }),
        ).not.toBeInTheDocument();
    });
});

describe("a finding with back-end evidence", () => {
    const health = () =>
        buildFindings(healthRegressionRun(), healthRegressionView().steps);

    it("shows the response diff, and keeps the replay closed with its takeaway on the summary", () => {
        render(<RunFindingsView runId="run-health" findings={health()} />);
        const table = screen.getByRole("table", {
            name: "Fields that differ in the answer",
        });
        expect(within(table).getByText('"failing"')).toBeInTheDocument();
        expect(within(table).getByText("removed")).toBeInTheDocument();
        const replay = screen.getByRole("region", {
            name: "Replay of GET /api/health on main and this PR",
        });
        const details = replay.querySelector("details")!;
        expect(details.open).toBe(false);
        expect(details.querySelector("summary")).toHaveTextContent(
            "Step-by-step replay" +
                "Same request; main answered 200 at +11 ms, this PR 503 at +16 ms; app logs differed first (this PR: database is locked at +12 ms); outbound calls also differed; database not captured.",
        );
        const first = replay.querySelectorAll("[data-first-difference]");
        expect(first).toHaveLength(2);
        expect(first[1]).toHaveTextContent("database is locked");
        // Requests and the database have nothing on either side: no row says "not captured" twice.
        expect(
            within(replay).queryByRole("rowheader", { name: "Request" }),
        ).toBeNull();
        expect(
            within(replay).queryByRole("rowheader", { name: "Database" }),
        ).toBeNull();
        expect(within(replay).queryByText(/not captured on this/)).toBeNull();
        expect(
            within(replay).getAllByRole("button", { name: /App logs of/ }),
        ).toHaveLength(2);
    });

    it("renders an older finding without any of it", () => {
        render(<RunFindingsView runId="run-2" findings={findings()} />);
        expect(screen.queryByRole("region", { name: /Replay/ })).toBeNull();
        expect(
            screen.queryByRole("table", {
                name: "Fields that differ in the answer",
            }),
        ).toBeNull();
    });
});

describe("progressive disclosure of the findings", () => {});

describe("new behavior that matches what the PR expected", () => {
    const announced = () => buildFindings(newRouteRun(), newRouteView().steps);
});

describe("a link from the PR comment to a browser step", () => {
    afterEach(() => window.history.replaceState(null, "", "/"));

    it("opens the linked finding's browser evidence at that step (0-based)", () => {
        const [finding] = findings();
        window.history.replaceState(
            null,
            "",
            `/runtime/runs/r?step=2#${findingAnchorId(finding.probeId)}`,
        );
        render(
            <RunFindingsView
                focused
                runId="run-2"
                findings={[{ ...finding, lanes: browserLanes() }]}
            />,
        );
        expect(
            screen.getByRole("region", { name: "Browser evidence" }),
        ).toHaveAttribute("data-focus-step", "1");
    });

    it("reads the 1-based step when the link points at this finding", () => {
        window.history.replaceState(
            null,
            "",
            "/runtime/runs/r?step=4#finding-orders-page",
        );
        expect(
            renderHook(() => useLinkedStep("orders-page")).result.current,
        ).toBe(3);
    });

    it("ignores it for another finding, or a step that is not a number", () => {
        window.history.replaceState(
            null,
            "",
            "/runtime/runs/r?step=4#finding-orders-page",
        );
        expect(
            renderHook(() => useLinkedStep("other")).result.current,
        ).toBeUndefined();
        window.history.replaceState(
            null,
            "",
            "/runtime/runs/r?step=x#finding-orders-page",
        );
        expect(
            renderHook(() => useLinkedStep("orders-page")).result.current,
        ).toBeUndefined();
    });
});
