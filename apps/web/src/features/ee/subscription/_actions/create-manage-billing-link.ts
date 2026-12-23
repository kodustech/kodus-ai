"use server";

import { createManageBillingLink } from "../_services/billing/fetch";
import { canManageBilling } from "../_services/billing/permission";

export const createManageBillingLinkAction = async ({
    teamId,
}: {
    teamId: string;
}) => {
    if (!(await canManageBilling())) throw new Error("FORBIDDEN");

    try {
        const { url } = await createManageBillingLink({ teamId });
        return { url };
    } catch (error) {
        console.error("Failed to create billing link:", error);
        throw new Error("Failed to create billing management link");
    }
};
