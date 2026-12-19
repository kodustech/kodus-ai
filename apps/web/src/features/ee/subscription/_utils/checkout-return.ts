/** Set on the subscription page by Stripe's checkout success return. */
export const CHECKOUT_RETURN_PARAM = "checkout";
export const CHECKOUT_RETURN_SUCCESS = "success";

/** Where Stripe's checkout success return lands. */
export const CHECKOUT_RETURN_PATH = `/settings/subscription?${CHECKOUT_RETURN_PARAM}=${CHECKOUT_RETURN_SUCCESS}`;

/** When to read the plan again after the return, from the page's mount. */
export const CHECKOUT_REFRESH_DELAYS_MS = [2_000, 6_000, 15_000] as const;
