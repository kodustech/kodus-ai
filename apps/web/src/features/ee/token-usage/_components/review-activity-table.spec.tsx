/** @jest-environment jsdom */
import { render, screen } from "@testing-library/react";

import { ReviewActivityTable } from "./review-activity-table";

const row = (model: string, total: number, missing = false) => ({
    model,
    review: "run",
    input: 1,
    output: 0,
    total: 1,
    outputReasoning: 0,
    cacheRead: 0,
    cacheWrite: 0,
    kodusPricingMissing: missing,
    kodusCost: { input: total, output: 0, cacheRead: 0, cacheWrite: 0, total },
});

const priced = row("priced", 2);
const missing = row("missing", 0, true);

it.each([
    [[priced, missing], "$2.00 (partial)"],
    [[missing, priced], "$2.00 (partial)"],
    [[row("missing", 1, true)], "$1.00 (partial)"],
    [[missing], "—"],
    [[priced], "$2.00"],
    [[row("priced", 0)], "$0.00"],
] as const)("shows the known cost for %j as %s", (rows, expected) => {
    render(
        <ReviewActivityTable
            rows={[...rows]}
            selectedModels={["priced", "missing"]}
            pricing={{}}
        />,
    );
    expect(screen.getAllByRole("cell").at(-1)?.textContent).toBe(expected);
});
