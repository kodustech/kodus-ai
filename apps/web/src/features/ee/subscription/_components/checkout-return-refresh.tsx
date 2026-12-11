"use client";

import { useEffect } from "react";
import { useRouter, useSearchParams } from "next/navigation";

import {
    CHECKOUT_REFRESH_DELAYS_MS,
    CHECKOUT_RETURN_PARAM,
    CHECKOUT_RETURN_SUCCESS,
} from "../_utils/checkout-return";

/**
 * Back from Stripe's checkout, billing may not have the new plan yet: it
 * arrives with Stripe's webhook, moments after the redirect. The app layout
 * read the license once, so the plan in the sidebar and the gates would stay
 * on the old plan until a reload. This re-renders the server tree (the app
 * layout's license reads included) a few times while the webhook lands, then
 * drops the marker so a reload does not start over.
 */
export const CheckoutReturnRefresh = () => {
    const router = useRouter();
    const searchParams = useSearchParams();
    const returned =
        searchParams.get(CHECKOUT_RETURN_PARAM) === CHECKOUT_RETURN_SUCCESS;

    useEffect(() => {
        if (!returned) return;

        const last = CHECKOUT_REFRESH_DELAYS_MS.length - 1;
        const timers = CHECKOUT_REFRESH_DELAYS_MS.map((delay, index) =>
            setTimeout(() => {
                router.refresh();
                if (index === last) dropMarker();
            }, delay),
        );
        return () => timers.forEach(clearTimeout);
    }, [returned, router]);

    return null;
};

const dropMarker = () => {
    const url = new URL(window.location.href);
    url.searchParams.delete(CHECKOUT_RETURN_PARAM);
    window.history.replaceState(window.history.state, "", url);
};
