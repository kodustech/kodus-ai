/** @jest-environment jsdom */
import "@testing-library/jest-dom";

import { useRuntimeBillingSummary } from "@services/runtime/queries";
import { fireEvent, render, screen } from "@testing-library/react";

import { RuntimeBillingCard } from "./runtime-billing-card";

jest.mock("@services/runtime/queries", () => ({
    useRuntimeBillingSummary: jest.fn(),
}));
const result = (data: unknown) =>
    (useRuntimeBillingSummary as jest.Mock).mockReturnValue({ data });

it("hides compute when Runtime is unreleased", () => {
    result(null);
    expect(render(<RuntimeBillingCard />).container).toBeEmptyDOMElement();
});

it("shows compact allowance strip, reset date, and collapsible machine rates", () => {
    result({
        period: {
            start: "2026-12-01T00:00:00.000Z",
            end: "2027-01-01T00:00:00.000Z",
        },
        plan: "teams",
        paidSeats: 2,
        includedMinutes: 2000,
        usedStandardMinutes: 10,
        overageUsd: 0,
        prepaidBalanceUsd: 7.5,
        rates: [
            {
                preset: "small",
                label: "S",
                memoryMb: 8192,
                cpus: 4,
                usdPerVmMinute: 0.001,
                multiplier: 1,
            },
        ],
    });
    render(<RuntimeBillingCard />);
    expect(screen.getByText("Included compute")).toBeVisible();
    expect(screen.getByText("Teams · 1,000 min/seat/mo")).toBeVisible();
    expect(screen.getByText("10")).toBeVisible();
    expect(screen.getByText("/ 2,000 min")).toBeVisible();
    expect(screen.getByText("Resets Jan 1")).toBeVisible();
    expect(screen.getByRole("link", { name: /Usage/ })).toHaveAttribute(
        "href",
        "/runtime/settings/usage",
    );

    expect(
        screen.queryByRole("table", { name: "Runtime machine rates" }),
    ).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /Machine rates/ }));
    expect(screen.getByText("$0.001")).toBeVisible();
});
