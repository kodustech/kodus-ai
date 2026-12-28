"use client";

import { createContext, useContext } from "react";
import type { AwaitedReturnType } from "src/core/types";
import { isSelfHosted } from "src/core/utils/self-hosted";

import type {
    getUsersWithLicense,
    validateOrganizationLicense,
} from "../_services/billing/fetch";

type License = {
    license: AwaitedReturnType<typeof validateOrganizationLicense>;
};
type UsersWithAssignedLicense = {
    usersWithAssignedLicense: AwaitedReturnType<typeof getUsersWithLicense>;
};
/** The organization's best plan and the seat holders of the pool it bills,
 *  null when that pool cannot be told (another workspace's, a failed read). */
type OrganizationPlan = License & {
    usersWithAssignedLicense:
        UsersWithAssignedLicense["usersWithAssignedLicense"] | null;
};
/** The org-wide read, when it is not the workspace's own (Cloud). */
type OrganizationPlanFlag = { organization?: OrganizationPlan };
/** The org has a model routed by the Kodus provider ("Kodus as the
 *  provider"), so its prepaid-credit balance is load-bearing. Derived by the
 *  app layout from the LLM config status (local config is the source of
 *  truth, not billing). */
type KodusProviderFlag = { usesKodusProvider?: boolean };

const SubscriptionContext = createContext<
    License &
        UsersWithAssignedLicense &
        OrganizationPlanFlag &
        KodusProviderFlag
>({
    usersWithAssignedLicense: [],
    license: {
        valid: true,
        subscriptionStatus: "self-hosted",
    },
    usesKodusProvider: false,
});

/**
 * `license` is the workspace's plan (its primary Git connection's, or the
 * connection the subscription page is on): what reviews and the plan-gated
 * review features run on.
 */
export const useSubscriptionContext = () => {
    const context = useContext(SubscriptionContext);
    return context;
};

/**
 * The organization's best plan, read org-wide: the plan in the sidebar and
 * the org-level gates (Cockpit, SSO, activity logs) read it, like the page
 * guards and the API's tier guards. On Cloud the layout always sets it (an
 * unconfirmed stand-in when billing did not answer); the workspace's plan
 * stands in only where there is no separate org-wide read (self-hosted).
 */
export const useOrganizationPlan = (): OrganizationPlan => {
    const context = useContext(SubscriptionContext);
    return (
        context.organization ?? {
            license: context.license,
            usersWithAssignedLicense: context.usersWithAssignedLicense,
        }
    );
};

export const SubscriptionProvider = ({
    children,
    license,
    usersWithAssignedLicense,
    organization,
    usesKodusProvider,
}: React.PropsWithChildren & {
    license: AwaitedReturnType<typeof validateOrganizationLicense>;
    usersWithAssignedLicense: AwaitedReturnType<typeof getUsersWithLicense>;
    organization?: OrganizationPlan;
    usesKodusProvider?: boolean;
}) => {
    // Skip provider only for unlicensed self-hosted (uses context default)
    if (isSelfHosted && license.subscriptionStatus === "self-hosted") {
        return children;
    }

    return (
        <SubscriptionContext.Provider
            value={{
                license,
                usersWithAssignedLicense,
                organization,
                usesKodusProvider: usesKodusProvider ?? false,
            }}>
            {children}
        </SubscriptionContext.Provider>
    );
};
