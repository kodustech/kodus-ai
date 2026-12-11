/** @jest-environment jsdom */
import "@testing-library/jest-dom";

import type { PullRequestDecision } from "@services/pull-requests";
import { fireEvent, render, screen } from "@testing-library/react";

import { DecisionCard } from "./decision-card";

let view: PullRequestDecision | null | undefined;
jest.mock("@services/pull-requests", () => ({
    usePullRequestDecision: () => ({ data: { data: view } }),
}));
jest.mock("src/core/providers/selected-team-context", () => ({
    useSelectedTeamId: () => ({ teamId: "team-1" }),
}));

const renderCard = (value: PullRequestDecision | null | undefined) => {
    view = value;
    return render(<DecisionCard repositoryId="repo-1" prNumber={7} />);
};

const base: PullRequestDecision = { executionId: "e1", policies: [] };

it("shows nothing when the run recorded no decision and no risk", () => {
    const { container } = renderCard(base);
    expect(container).toBeEmptyDOMElement();
    expect(renderCard(null).container).toBeEmptyDOMElement();
});

it("lists each policy with its reason and the eligibility rationale, other authors last", () => {
    renderCard({
        ...base,
        decision: {
            kind: "out-of-scope",
            reason: "No approval policy matched.\n- Docs: x",
        },
        policies: [
            {
                id: "p2",
                name: "Bots",
                status: "not-matched",
                reason: "author-mismatch",
                reasonText: "The PR author did not match.",
            },
            {
                id: "p1",
                name: "Docs",
                status: "not-matched",
                reason: "instruction-mismatch",
                reasonText: "The eligibility instruction did not match.",
                rationale: "It touches src/payments/charge.ts.",
            },
        ],
    });
    expect(screen.getByText("No policy matched")).toBeInTheDocument();
    const names = screen
        .getAllByRole("listitem")
        .map((item) => item.textContent ?? "");
    expect(names[0]).toContain("Docs");
    expect(names[0]).toContain("It touches src/payments/charge.ts.");
    expect(names[1]).toContain("Bots");
});

it("renders model prose as text, never as markup", () => {
    renderCard({
        ...base,
        decision: {
            kind: "hold",
            reason: "Risk rule: Payments.",
            heldBy: "risk",
        },
        risk: {
            status: "assessed",
            riskIdentified: true,
            reason: "<img src=x onerror=alert(1)> changes the charge flow",
            rules: [{ id: "r1", name: "Payments" }],
        },
    });
    expect(screen.getByText("Held by risk")).toBeInTheDocument();
    expect(screen.getByText("Risk found")).toBeInTheDocument();
    expect(
        screen.getByText(
            /<img src=x onerror=alert\(1\)> changes the charge flow/,
        ),
    ).toBeInTheDocument();
    expect(document.querySelector("img")).toBeNull();
});

it("starts collapsed for an approval and expands on request", () => {
    renderCard({
        ...base,
        decision: {
            kind: "approve",
            reason: "Approved by policy Docs.",
            matchedPolicy: { id: "p1", name: "Docs" },
        },
        policies: [
            {
                id: "p1",
                name: "Docs",
                status: "matched",
                reason: "matched",
                reasonText: "Matched.",
            },
        ],
    });
    expect(screen.getByText("Approved by policy Docs.")).toBeInTheDocument();
    expect(screen.queryByRole("list")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Show details" }));
    expect(screen.getByRole("list")).toBeInTheDocument();
});

it("names the files and the line counts that failed a condition", () => {
    renderCard({
        ...base,
        decision: {
            kind: "out-of-scope",
            reason: "No approval policy matched.",
        },
        policies: [
            {
                id: "p1",
                name: "Docs",
                status: "not-matched",
                reason: "outside-included-files",
                reasonText: "The PR changes files outside the included paths.",
                detail: { files: ["src/a.ts", "src/b.ts"], moreFiles: 3 },
            },
            {
                id: "p2",
                name: "Small",
                status: "not-matched",
                reason: "line-limit-exceeded",
                reasonText: "The changed-line limit was exceeded.",
                detail: { changedLines: 312, maxChangedLines: 200 },
            },
        ],
    });
    expect(
        screen.getByText("src/a.ts, src/b.ts and 3 more"),
    ).toBeInTheDocument();
    expect(
        screen.getByText("312 changed lines, over the limit of 200."),
    ).toBeInTheDocument();
});

it("does not claim policy approval for a decision that was held after the policy matched", () => {
    renderCard({
        ...base,
        decision: {
            kind: "hold",
            reason: "Automatic approval could not be confirmed. Run a new review if the PR changed.",
            matchedPolicy: { id: "p1", name: "Docs" },
        },
    });
    expect(screen.queryByText(/Approved by policy/)).not.toBeInTheDocument();
    expect(
        screen.getByText(/Automatic approval could not be confirmed/),
    ).toBeInTheDocument();
});

it("says when a mismatched instruction has no stored justification", () => {
    renderCard({
        ...base,
        decision: { kind: "out-of-scope", reason: "No approval policy matched." },
        policies: [
            {
                id: "p1",
                name: "Docs",
                status: "not-matched",
                reason: "instruction-mismatch",
                reasonText: "The eligibility instruction did not match.",
            },
        ],
    });
    expect(
        screen.getByText("No justification was stored for this review."),
    ).toBeInTheDocument();
});

it("flags a decision that comes from an earlier review", () => {
    renderCard({
        ...base,
        isLatestRun: false,
        decision: { kind: "hold", reason: "Risk rule: `Billing`." },
    });
    expect(
        screen.getByText(/From an earlier review\. The latest finished review stored no decision\./),
    ).toBeInTheDocument();
    renderCard({ ...base, isLatestRun: true, decision: { kind: "hold", reason: "x" } });
});

it("says a review is running instead of calling the decision outdated", () => {
    renderCard({
        ...base,
        isLatestRun: true,
        reviewInProgress: true,
        decision: { kind: "hold", reason: "x" },
    });
    expect(screen.getByText(/A review is running/)).toBeInTheDocument();
    expect(screen.queryByText(/From an earlier review/)).not.toBeInTheDocument();
});

it("says both that a review runs and that the decision is from an earlier review", () => {
    renderCard({
        ...base,
        isLatestRun: false,
        reviewInProgress: true,
        decision: { kind: "hold", reason: "x" },
    });
    expect(screen.getByText(/A review is running\./)).toBeInTheDocument();
    expect(screen.getByText(/From an earlier review/)).toBeInTheDocument();
    expect(screen.queryByText(/decision of the previous one/)).not.toBeInTheDocument();
});

describe("a decision made for another commit", () => {
    const held: PullRequestDecision = {
        ...base,
        reviewedHeadSha: "aaaaaaa1111",
        decision: { kind: "hold", reason: "Held." },
    };

    it("says which commit it is for and where the PR is now", () => {
        renderCard({ ...held, currentHeadSha: "bbbbbbb2222" });
        expect(
            screen.getByText(/This decision is for commit aaaaaaa\./),
        ).toHaveTextContent(
            "This decision is for commit aaaaaaa. The PR is now at bbbbbbb. Run a new review to update it.",
        );
    });

    it("promises the update only while a review is running", () => {
        renderCard({
            ...held,
            currentHeadSha: "bbbbbbb2222",
            reviewInProgress: true,
        });
        expect(
            screen.getByText(/This decision is for commit aaaaaaa\./),
        ).toHaveTextContent("A new review will update it.");
    });

    it("says nothing when the commits match or one is unknown", () => {
        renderCard({ ...held, currentHeadSha: "aaaaaaa1111" });
        expect(screen.queryByText(/This decision is for commit/)).toBeNull();
        renderCard(held);
        expect(screen.queryByText(/This decision is for commit/)).toBeNull();
        renderCard({
            ...held,
            reviewedHeadSha: undefined,
            currentHeadSha: "bbbbbbb2222",
        });
        expect(screen.queryByText(/This decision is for commit/)).toBeNull();
    });
});
