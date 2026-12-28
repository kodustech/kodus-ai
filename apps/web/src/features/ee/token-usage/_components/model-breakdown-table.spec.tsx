/** @jest-environment jsdom */
import { render, screen } from "@testing-library/react";

import { ModelBreakdownTable } from "./model-breakdown-table";

const row = (model: string, priceEstimated?: boolean) =>
    ({
        model,
        input: 1,
        output: 1,
        total: 2,
        outputReasoning: 0,
        cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, total: 2 },
        pricingSource: "catalog",
        priceEstimated,
    }) as never;

it("marks only the models whose price is a guess, and says where to enter it", () => {
    const view = render(
        <ModelBreakdownTable rows={[row("known-1")]} pricing={{}} />,
    );
    expect(screen.queryByText(/Estimated price/)).toBeNull();

    view.rerender(
        <ModelBreakdownTable
            rows={[row("known-1"), row("open-7b", true)]}
            pricing={{}}
        />,
    );
    expect(screen.getAllByText("Estimated price")).toHaveLength(1);
    expect(
        screen
            .getByRole("link", { name: "Enter the price" })
            .getAttribute("href"),
    ).toBe("/byok?tab=budget");
});
