/** @jest-environment jsdom */
import { unpinnedActionTable } from "@libs/security-scan/domain/repository-checks";
import { fireEvent, render, screen } from "@testing-library/react";

import { UnpinnedActionsTable } from "./unpinned-actions-table";

const table = () =>
    unpinnedActionTable([
        {
            repository: { fullName: "o/r" },
            resources: [],
            agentRisks: [
                {
                    rule: "workflow-unpinned-action",
                    severity: "high",
                    path: ".github/workflows/deploy.yml",
                    facts: [],
                    reach: { release: true },
                    idTokenJobs: [{ job: "plan", needed: false }],
                    uses: [1, 2, 3, 4, 5].map((line) => ({
                        action: "x/ship",
                        ref: "v2",
                        line,
                    })),
                },
            ],
        },
    ]);

describe("UnpinnedActionsTable", () => {
    it("shows the headline, the row, the badge and folds places after three", () => {
        render(<UnpinnedActionsTable table={table()} />);
        expect(
            screen.getByText(
                "1 action is not pinned to a commit, in 1 workflow file.",
            ),
        ).toBeTruthy();
        expect(screen.getByText("x/ship")).toBeTruthy();
        expect(screen.getByText("publish or deploy")).toBeTruthy();
        expect(screen.queryByText(".github/workflows/deploy.yml:4")).toBeNull();
        fireEvent.click(screen.getByText("Show 2 more"));
        expect(screen.getByText(".github/workflows/deploy.yml:5")).toBeTruthy();
        expect(screen.getByText("Copy lookup commands")).toBeTruthy();
        expect(
            screen.getByText(/no step is known to use it: plan@/),
        ).toBeTruthy();
    });
});
