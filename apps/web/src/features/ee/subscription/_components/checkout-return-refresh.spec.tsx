/** @jest-environment jsdom */
import "@testing-library/jest-dom";

import type { ReactNode } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { getRuntimeBillingSummary } from "@services/runtime/api";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen } from "@testing-library/react";

import {
    CHECKOUT_REFRESH_DELAYS_MS,
    CHECKOUT_RETURN_PATH,
} from "../_utils/checkout-return";
import SuccessSubscription from "../../../../app/(setup)/setup/subscription/success/page";
import { CheckoutReturnRefresh } from "./checkout-return-refresh";
import { RuntimeBillingCard } from "./runtime-billing-card";

jest.mock("next/navigation", () => ({
    redirect: jest.fn(),
    useRouter: jest.fn(),
    useSearchParams: jest.fn(),
}));
jest.mock("@services/runtime/api", () => ({
    getRuntimeBillingSummary: jest.fn(),
}));
jest.mock("src/core/providers/selected-team-context", () => ({
    useSelectedTeamId: () => ({ teamId: "team-1" }),
}));

const refresh = jest.fn();

const renderWithQueries = (ui: ReactNode) => {
    const queryClient = new QueryClient();
    return render(
        <QueryClientProvider client={queryClient}>{ui}</QueryClientProvider>,
    );
};

const at = (search: string) => {
    window.history.replaceState(null, "", `/settings/subscription${search}`);
    (useSearchParams as jest.Mock).mockReturnValue(new URLSearchParams(search));
};

describe("the return from Stripe's checkout", () => {
    beforeEach(() => {
        jest.useFakeTimers();
        refresh.mockReset();
        (useRouter as jest.Mock).mockReturnValue({ refresh });
    });
    afterEach(() => jest.useRealTimers());

    it("lands on the subscription page with the marker", () => {
        const { redirect } = jest.requireMock("next/navigation");
        SuccessSubscription();
        expect(redirect).toHaveBeenCalledWith(CHECKOUT_RETURN_PATH);
        expect(CHECKOUT_RETURN_PATH).toBe(
            "/settings/subscription?checkout=success",
        );
    });

    it("reads the plan again while billing's webhook lands, then drops the marker", () => {
        at("?checkout=success&tab=prs");
        renderWithQueries(<CheckoutReturnRefresh />);

        expect(refresh).not.toHaveBeenCalled();
        CHECKOUT_REFRESH_DELAYS_MS.forEach((_, index) => {
            act(() => {
                jest.advanceTimersByTime(
                    CHECKOUT_REFRESH_DELAYS_MS[index] -
                        (CHECKOUT_REFRESH_DELAYS_MS[index - 1] ?? 0),
                );
            });
            expect(refresh).toHaveBeenCalledTimes(index + 1);
        });

        expect(window.location.search).toBe("?tab=prs");
        act(() => {
            jest.advanceTimersByTime(60_000);
        });
        expect(refresh).toHaveBeenCalledTimes(
            CHECKOUT_REFRESH_DELAYS_MS.length,
        );
    });

    it("does nothing on a plain visit", () => {
        at("");
        renderWithQueries(<CheckoutReturnRefresh />);

        act(() => {
            jest.advanceTimersByTime(60_000);
        });
        expect(refresh).not.toHaveBeenCalled();
    });

    it("stops when the page is left", () => {
        at("?checkout=success");
        const { unmount } = renderWithQueries(<CheckoutReturnRefresh />);
        unmount();

        act(() => {
            jest.advanceTimersByTime(60_000);
        });
        expect(refresh).not.toHaveBeenCalled();
    });

    it("reads the included compute again, so its card shows the new plan", async () => {
        const summary = (plan: "free" | "teams", includedMinutes: number) => ({
            plan,
            paidSeats: plan === "free" ? 0 : 2,
            includedMinutes,
            usedStandardMinutes: 10,
            overageUsd: 0,
            prepaidBalanceUsd: 0,
            rates: [],
        });
        (getRuntimeBillingSummary as jest.Mock).mockResolvedValue(
            summary("free", 300),
        );
        at("?checkout=success");
        renderWithQueries(
            <>
                <CheckoutReturnRefresh />
                <RuntimeBillingCard />
            </>,
        );
        expect(await screen.findByText("Free · 300 min/mo")).toBeVisible();

        // Stripe's webhook lands: billing now answers with Teams.
        (getRuntimeBillingSummary as jest.Mock).mockResolvedValue(
            summary("teams", 2000),
        );
        await act(async () => {
            jest.advanceTimersByTime(CHECKOUT_REFRESH_DELAYS_MS[0]);
        });

        expect(
            await screen.findByText("Teams · 1,000 min/seat/mo"),
        ).toBeVisible();
        expect(screen.queryByText("Free · 300 min/mo")).toBeNull();
    });
});
