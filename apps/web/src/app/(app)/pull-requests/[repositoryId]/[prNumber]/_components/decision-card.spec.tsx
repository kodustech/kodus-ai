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
