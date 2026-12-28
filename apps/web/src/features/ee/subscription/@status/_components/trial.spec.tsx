/** @jest-environment jsdom */
import "@testing-library/jest-dom";

import { render, screen } from "@testing-library/react";

import { Trial } from "./trial";

jest.mock("next/navigation", () => ({
    useRouter: () => ({ push: jest.fn() }),
}));
jest.mock("@services/permissions/hooks", () => ({
    usePermission: () => false,
}));
jest.mock("../../_hooks/use-subscription-status", () => ({
    useSubscriptionStatus: () => ({ status: "expired" }),
}));
jest.mock("../../_components/trial-credits-summary", () => ({
    TrialCreditsSummary: () => null,
}));
jest.mock("../../_components/plan-sheet", () => ({
    PlanSheet: ({ summary }: { summary?: React.ReactNode }) => (
        <p data-testid="summary">{summary}</p>
    ),
    PlanFact: () => null,
}));

describe("Trial — ended trial page", () => {
    it("tells a team whose trial ended that reviews continue on the free plan with their own key", () => {
        render(<Trial members={[]} forceShow />);

        const summary = screen.getByTestId("summary");
        expect(summary).toHaveTextContent(
            "Your Team trial has ended. Your workspace moves to the free plan, where reviews continue on your own AI key.",
        );
        expect(summary).toHaveTextContent(
            "Connect one to keep PR reviews running, or upgrade for the Team features.",
        );
        expect(summary).not.toHaveTextContent(
            "Upgrade to keep PR reviews running",
        );
    });
});
