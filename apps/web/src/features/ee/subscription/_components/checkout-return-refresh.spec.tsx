/** @jest-environment jsdom */
import { useRouter, useSearchParams } from "next/navigation";
import { act, render } from "@testing-library/react";

import {
    CHECKOUT_REFRESH_DELAYS_MS,
    CHECKOUT_RETURN_PATH,
} from "../_utils/checkout-return";
import SuccessSubscription from "../../../../app/(setup)/setup/subscription/success/page";
import { CheckoutReturnRefresh } from "./checkout-return-refresh";

jest.mock("next/navigation", () => ({
    redirect: jest.fn(),
    useRouter: jest.fn(),
    useSearchParams: jest.fn(),
}));

const refresh = jest.fn();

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
        render(<CheckoutReturnRefresh />);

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
        render(<CheckoutReturnRefresh />);

        act(() => {
            jest.advanceTimersByTime(60_000);
        });
        expect(refresh).not.toHaveBeenCalled();
    });

    it("stops when the page is left", () => {
        at("?checkout=success");
        const { unmount } = render(<CheckoutReturnRefresh />);
        unmount();

        act(() => {
            jest.advanceTimersByTime(60_000);
        });
        expect(refresh).not.toHaveBeenCalled();
    });
});
