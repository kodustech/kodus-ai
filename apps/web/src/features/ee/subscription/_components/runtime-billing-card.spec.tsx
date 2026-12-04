/** @jest-environment jsdom */
import "@testing-library/jest-dom";

import { useRuntimeBillingSummary } from "@services/runtime/queries";
import { render, screen } from "@testing-library/react";

import { RuntimeBillingCard } from "./runtime-billing-card";

jest.mock("@services/runtime/queries", () => ({
    useRuntimeBillingSummary: jest.fn(),
}));
jest.mock("src/features/ee/byok/_hooks/use-kodus-credit-balance", () => ({
    KODUS_CREDITS_PATH: "/byok#kodus",
}));
const result = (data: unknown) =>
    (useRuntimeBillingSummary as jest.Mock).mockReturnValue({ data });
it("hides compute when Runtime is unreleased", () => {
    result(null);
    expect(render(<RuntimeBillingCard />).container).toBeEmptyDOMElement();
});
it("shows the org allowance, wallet and machine rate", () => {
    result({
        plan: "teams",
        paidSeats: 2,
        includedMinutes: 2000,
        usedStandardMinutes: 10,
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
    expect(screen.getByText("10 / 2,000 S-min used this month")).toBeVisible();
    expect(screen.getByText("Teams · 1,000 S-min/seat/mo")).toBeVisible();
    expect(screen.getByText("$7.50")).toBeVisible();
    expect(screen.getByText("$0.001")).toBeVisible();
    expect(screen.getByText(/Manage balance/)).toHaveAttribute(
        "href",
        "/byok#kodus",
    );
});
