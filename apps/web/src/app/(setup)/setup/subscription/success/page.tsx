import { redirect } from "next/navigation";
import { CHECKOUT_RETURN_PATH } from "src/features/ee/subscription/_utils/checkout-return";

/** Stripe's checkout success return: the subscription page reads the plan
 *  again while billing's webhook lands (`CheckoutReturnRefresh`). */
export default function SuccessSubscription() {
    redirect(CHECKOUT_RETURN_PATH);
}
