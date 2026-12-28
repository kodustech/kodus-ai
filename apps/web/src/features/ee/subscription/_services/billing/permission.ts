import { canAccess } from "@services/permissions/fetch";
import { Action, ResourceType } from "@services/permissions/types";

/**
 * Whether the signed-in caller manages billing, as the API answers for
 * their role now. The billing service checks no caller of its own, so the
 * web asks before it signs a request that changes or shows an
 * organization's billing. No answer reads as no.
 */
export const canManageBilling = async (): Promise<boolean> => {
    try {
        const result: unknown = await canAccess(
            ResourceType.Billing,
            Action.Update,
        );
        return (
            result === true ||
            (typeof result === "object" &&
                result !== null &&
                (result as { canAccess?: unknown }).canAccess === true)
        );
    } catch (error) {
        console.error("[billing] permission check failed; denying", {
            error: error instanceof Error ? error.message : String(error),
        });
        return false;
    }
};
