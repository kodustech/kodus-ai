/** @jest-environment jsdom */
// @ts-nocheck
import "@testing-library/jest-dom";

import { TooltipProvider } from "@components/ui/tooltip";
import { fireEvent, render, screen, within } from "@testing-library/react";

import { PrListItem, ReviewNotices } from "./pr-list-item";

// The row only reaches outside itself for the display timezone and the review
// prefetch; neither has anything to do with the link under test.
jest.mock("@services/organizationParameters/hooks", () => ({
    useGetTimezone: () => "UTC",
}));

// The timeline's Run implementation has its own specs.
jest.mock("./pr-runtime", () => ({
    RequestRunButton: () => null,
    RuntimeExecutionStep: () => <li>Kody Runtime</li>,
}));

jest.mock("@services/pull-requests", () => {
    const actual = jest.requireActual("@services/pull-requests/utils");
    return {
        ...actual,
        usePrefetchPullRequestReview: () => jest.fn(),
    };
});

const execution = (overrides = {}) => ({
    prId: "pr-1",
    prNumber: 42,
    repositoryId: "repo-1",
    repositoryName: "kodus-ai",
    title: "feat: something",
    headBranchRef: "feature",
    merged: false,
    createdAt: "2026-08-01T00:00:00.000Z",
    author: { name: "someone" },
    suggestionsCount: { sent: 3, filtered: 1 },
    ...overrides,
});

const group = (latest) => ({
    prId: latest.prId,
    latest,
    executions: [latest],
    reviewCount: 1,
});

// The row is full of Radix tooltips, which need their provider in scope.
const renderRow = (latest) =>
    render(
        <TooltipProvider>
            <PrListItem group={group(latest)} />
        </TooltipProvider>,
    );

it("expands the production review card with Runtime in the same step list", () => {
    const latest = execution({
        reviewedCommitSha: "a".repeat(40),
        codeReviewTimeline: [
            {
                uuid: "step-1",
                stageLabel: "Checking Commits",
                status: "success",
                message: "Checking Commits",
            },
        ],
    });
    render(
        <TooltipProvider>
            <PrListItem
                group={group(latest)}
                runtime={{
                    canRead: true,
                    data: {
                        repositoryId: "repo-1",
                        prNumber: 42,
                        environment: null,
                        latest: null,
                        commits: [
                            {
                                runId: "run-1",
                                headSha: latest.reviewedCommitSha,
                            },
                        ],
                    },
                }}
            />
        </TooltipProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: /feat: something/ }));
    expect(screen.getByRole("button", { name: /Review 1/ })).toHaveAttribute(
        "aria-expanded",
        "true",
    );
    const steps = screen.getByRole("list", { name: "Execution steps" });
    expect(within(steps).getByText("Checking Commits")).toBeInTheDocument();
    expect(within(steps).getByText("Kody Runtime")).toBeInTheDocument();
});

/**
 * The suggestion count is the entry point the Cloud evaluator used and could
 * not follow (issue #1728): on a large PR it dropped them at the top of the
 * diff. It only lands on the finding if the backend's firstSentSuggestion
 * actually reaches this href — the piece no other test covers.
 */
describe("PrListItem — suggestion count link", () => {
    // Several things in the row link to the review page (the title among
    // them); target the count link by its accessible name, not by href.
    const countLink = () =>
        screen.getByRole("link", {
            name: "Open review at the delivered suggestions",
        });

    it("deep-links to the first delivered suggestion when the backend supplies one", () => {
        renderRow(
            execution({
                firstSentSuggestion: {
                    id: "sugg-abc",
                    filePath: "src/deep/file.ts",
                },
            }),
        );

        expect(countLink()).toHaveAttribute(
            "href",
            "/pull-requests/repo-1/42?file=src%2Fdeep%2Ffile.ts&suggestion=sugg-abc",
        );
    });

    it("falls back to the plain review URL when there is no delivered suggestion", () => {
        renderRow(execution({ firstSentSuggestion: null }));

        expect(countLink()).toHaveAttribute("href", "/pull-requests/repo-1/42");
    });

    it("still renders a usable link when the field is absent entirely (older API response)", () => {
        renderRow(execution());

        expect(countLink()).toHaveAttribute("href", "/pull-requests/repo-1/42");
    });
});

describe("PrListItem — conditional approval notice", () => {
    it("keeps an actionable unverified note visible after the review succeeds and the PR merges", async () => {
        renderRow(
            execution({
                merged: true,
                automationExecution: { status: "success" },
                approvalReasonDeliveryFailure: {
                    decision: "hold",
                    reason: "A person must approve this path.",
                    occurredAt: "2026-10-24T00:00:00.000Z",
                },
            }),
        );

        expect(
            screen.getByText("Approval note unverified"),
        ).toBeInTheDocument();
        expect(screen.getByText("Merged")).toBeInTheDocument();
        fireEvent.focus(screen.getByText("Approval note unverified"));
        expect(await screen.findByRole("tooltip")).toHaveTextContent(
            "A person must approve this path.",
        );
    });

    it("does not show the notice when the PR has no delivery failure", () => {
        renderRow(execution({ approvalReasonDeliveryFailure: null }));

        expect(
            screen.queryByText("Approval note unverified"),
        ).not.toBeInTheDocument();
    });
});

describe("PrListItem — approval decision chip", () => {
    it("says a risk hold is a risk hold, and why on hover", async () => {
        renderRow(
            execution({
                approvalDecision: {
                    kind: "hold",
                    reason: "Risk rule: Payments.",
                    heldBy: "risk",
                },
            }),
        );

        fireEvent.focus(screen.getByText("Held by risk"));
        expect(await screen.findByRole("tooltip")).toHaveTextContent(
            "Risk rule: Payments.",
        );
    });

    it("names the policy that approved", async () => {
        renderRow(
            execution({
                approvalDecision: {
                    kind: "approve",
                    reason: "Approved by policy Docs.",
                    matchedPolicy: { id: "p1", name: "Docs" },
                },
            }),
        );

        fireEvent.focus(screen.getByText("Auto-approved"));
        expect(await screen.findByRole("tooltip")).toHaveTextContent(
            "Approved by policy Docs.",
        );
    });

    it("shows the hold reason, not the policy, when approval was held after a match", async () => {
        renderRow(
            execution({
                approvalDecision: {
                    kind: "hold",
                    reason: "Automatic approval could not be confirmed.",
                    matchedPolicy: { id: "p1", name: "Docs" },
                },
            }),
        );

        fireEvent.focus(screen.getByText("Approval held"));
        expect(await screen.findByRole("tooltip")).toHaveTextContent(
            "Automatic approval could not be confirmed.",
        );
        expect(
            screen.queryByText(/Approved by policy/),
        ).not.toBeInTheDocument();
    });

    it("stays quiet when no policy matched or approval is off", () => {
        renderRow(
            execution({
                approvalDecision: {
                    kind: "out-of-scope",
                    reason: "No approval policy matched.",
                },
            }),
        );

        expect(screen.queryByText("Auto-approved")).not.toBeInTheDocument();
        expect(screen.queryByText("Approval held")).not.toBeInTheDocument();
    });
});

const warning = (overrides = {}) => ({
    kind: "PROMPT_COMPACTED",
    reason: "small_context_window",
    contextWindowTokens: 16000,
    modelName: "llama",
    ...overrides,
});

/**
 * #2066: a review that lost its checkout, its call graph or some findings is
 * not a context-window counter-measure, and must not read as one ("has a
 * context window of 0 tokens").
 */
describe("ReviewNotices — each loss under its own cause", () => {
    it("lists a lost checkout as a review that ran with less context", () => {
        render(
            <ReviewNotices
                warnings={[
                    warning({
                        kind: "SANDBOX_UNAVAILABLE",
                        reason: "sandbox_unavailable",
                        contextWindowTokens: 0,
                        detail: "read only the diff",
                    }),
                ]}
            />,
        );

        expect(
            screen.getByText("Review ran with less context"),
        ).toBeInTheDocument();
        expect(
            screen.getByText(
                "Reviewed the diff only (repository not checked out)",
            ),
        ).toBeInTheDocument();
        expect(
            screen.queryByText("Review fidelity reduced"),
        ).not.toBeInTheDocument();
    });

    it("keeps small-context-window counter-measures in the fidelity notice", () => {
        render(
            <ReviewNotices
                warnings={[
                    warning(),
                    warning({
                        kind: "RULE_CONTEXT_UNAVAILABLE",
                        reason: "lookup_unavailable",
                        contextWindowTokens: 0,
                    }),
                ]}
            />,
        );

        expect(screen.getByText("Review fidelity reduced")).toBeInTheDocument();
        expect(
            screen.getByText("Review ran with less context"),
        ).toBeInTheDocument();
        expect(
            screen.getByText(
                "Kody Rules not evaluated (repository context unavailable)",
            ),
        ).toBeInTheDocument();
    });
});

const multiRow = (executions) =>
    render(
        <TooltipProvider>
            <PrListItem
                group={{
                    prId: executions[0].prId,
                    latest: executions[0],
                    executions,
                    reviewCount: executions.length,
                }}
            />
        </TooltipProvider>,
    );

/** #2578: the review mode is a tag on the PR, never a second status. */
describe("PrListItem — review mode", () => {
    it("shows a skipped run's status alone and the mode of the last run that reviewed", () => {
        multiRow([
            execution({ automationExecution: { status: "skipped" } }),
            execution({
                automationExecution: { status: "success" },
                reviewMode: "heavy",
            }),
        ]);

        const skipped = screen.getByText("Skipped");
        expect(skipped.parentElement).not.toHaveTextContent("Heavy");
        expect(screen.getByText("Heavy")).toBeInTheDocument();
    });

    it("shows the newest reviewing run's mode over an older one", () => {
        multiRow([
            execution({
                automationExecution: { status: "success" },
                reviewMode: "balanced",
            }),
            execution({
                automationExecution: { status: "success" },
                reviewMode: "heavy",
            }),
        ]);

        expect(screen.getByText("Balanced")).toBeInTheDocument();
        expect(screen.queryByText("Heavy")).not.toBeInTheDocument();
    });

    it("tags a balanced review as Balanced", () => {
        renderRow(
            execution({
                automationExecution: { status: "success" },
                reviewMode: "balanced",
            }),
        );

        expect(screen.getByText("Balanced")).toBeInTheDocument();
    });

    it("shows no mode when no run reviewed", () => {
        renderRow(execution({ automationExecution: { status: "skipped" } }));

        expect(screen.queryByText("Balanced")).not.toBeInTheDocument();
        expect(screen.queryByText("Heavy")).not.toBeInTheDocument();
    });
});

describe("PrListItem — approval badge", () => {
    const row = (status, overrides = {}) =>
        execution({ automationExecution: { status }, ...overrides });
    const renderRow = (latest, executions = [latest]) =>
        render(
            <TooltipProvider>
                <PrListItem
                    group={{
                        prId: "pr-1",
                        latest,
                        executions,
                        reviewCount: executions.length,
                    }}
                />
            </TooltipProvider>,
        );
    const approve = { kind: "approve", reason: "All met." };
    const hold = { kind: "hold", reason: "No policy matched." };

    it("shows the decision the PR stands on when the newest run was skipped", () => {
        renderRow(row("skipped", { prApprovalDecision: approve }));
        expect(screen.getByText("Auto-approved")).toBeInTheDocument();
    });

    it("shows the PR's decision, not the held one of the row's own run", () => {
        renderRow(
            row("success", {
                approvalDecision: hold,
                prApprovalDecision: approve,
            }),
        );
        expect(screen.getByText("Auto-approved")).toBeInTheDocument();
        expect(screen.queryByText("Approval held")).not.toBeInTheDocument();
    });

    it("falls back to the run's own decision when the server sent none", () => {
        renderRow(row("success", { approvalDecision: hold }));
        expect(screen.getByText("Approval held")).toBeInTheDocument();
    });

    it("shows no badge while the newest review is still running", () => {
        renderRow(row("in_progress", { prApprovalDecision: approve }));
        expect(screen.queryByText("Auto-approved")).not.toBeInTheDocument();
    });
});
