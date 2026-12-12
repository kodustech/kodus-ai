/** @jest-environment jsdom */
import { renderHook } from "@testing-library/react";
import { LockIcon } from "lucide-react";
import { useMainNavItems } from "src/core/layout/navbar/use-main-nav-items";

import { SubscriptionProvider } from "../_providers/subscription-context";
import type { OrganizationLicense } from "../_services/billing/types";
import { useFeatureGates } from "./use-feature-gates";

jest.mock("@services/permissions/hooks", () => ({
    usePermission: () => true,
}));
jest.mock("@services/mcp-manager/hooks", () => ({
    useMCPAvailability: () => ({ data: true }),
}));
jest.mock("src/app/(app)/settings/_components/context", () => ({
    useFeatureFlags: () => ({}),
}));
jest.mock("src/features/ee/byok/_hooks/use-kodus-credit-balance", () => ({
    useKodusCreditBalance: () => ({ usesKodusProvider: false }),
}));

const free = {
    valid: true,
    subscriptionStatus: "active",
    planType: "free_byok",
    numberOfLicenses: 0,
} as OrganizationLicense;
const teams = {
    valid: true,
    subscriptionStatus: "active",
    planType: "teams_byok",
    numberOfLicenses: 5,
} as OrganizationLicense;
const enterprise = {
    valid: true,
    subscriptionStatus: "active",
    planType: "enterprise_byok",
    numberOfLicenses: 5,
} as OrganizationLicense;
/** The app layout's stand-in when billing did not answer. */
const unconfirmed = {
    valid: false,
    subscriptionStatus: "inactive",
    numberOfLicenses: 0,
} as OrganizationLicense;

/**
 * The app layout's provider: the workspace's plan (the primary Git
 * connection's) and, on Cloud, the organization's best plan.
 */
const wrapperFor = ({
    workspace,
    organization,
}: {
    workspace: OrganizationLicense;
    organization?: OrganizationLicense;
}) => {
    function AppLayoutProviders({ children }: React.PropsWithChildren) {
        return (
            <SubscriptionProvider
                license={workspace}
                usersWithAssignedLicense={[]}
                organization={
                    organization
                        ? {
                              license: organization,
                              usersWithAssignedLicense: [],
                          }
                        : undefined
                }>
                {children}
            </SubscriptionProvider>
        );
    }
    return AppLayoutProviders;
};

const gatesFor = (plans: Parameters<typeof wrapperFor>[0]) =>
    renderHook(() => useFeatureGates(), { wrapper: wrapperFor(plans) }).result
        .current;

const cockpitBadgeFor = (plans: Parameters<typeof wrapperFor>[0]) =>
    renderHook(() => useMainNavItems(), {
        wrapper: wrapperFor(plans),
    }).result.current.find((item) => item.id === "cockpit")?.badge;

describe("the org-level gates in the menus", () => {
    // Several Git connections (#2715): the primary is on Free, the plan was
    // bought for another connection. The pages and the API read the plan
    // org-wide, so the menus must not show a padlock the page won't.
    it("open the Cockpit on Teams bought for a non-primary Git connection", () => {
        const plans = { workspace: free, organization: teams };

        expect(gatesFor(plans)).toEqual({
            cockpit: true,
            sso: false,
            activityLogs: false,
        });
        expect(cockpitBadgeFor(plans)).toBeUndefined();
    });

    it("open SSO and activity logs on Enterprise bought for a non-primary Git connection", () => {
        expect(gatesFor({ workspace: free, organization: enterprise })).toEqual(
            { cockpit: true, sso: true, activityLogs: true },
        );
    });

    it("keep every padlock when no plan in the organization opens them", () => {
        const plans = { workspace: free, organization: free };

        expect(gatesFor(plans)).toEqual({
            cockpit: false,
            sso: false,
            activityLogs: false,
        });
        expect(cockpitBadgeFor(plans)?.type).toBe(LockIcon);
    });

    // The pages fail closed when billing does not answer; the menus agree
    // instead of trusting the primary connection's plan.
    it("stay closed while the organization's plan is unconfirmed", () => {
        expect(
            gatesFor({ workspace: teams, organization: unconfirmed }),
        ).toEqual({ cockpit: false, sso: false, activityLogs: false });
    });

    it("read the install's plan where there is no separate org-wide read (self-hosted)", () => {
        expect(gatesFor({ workspace: enterprise })).toEqual({
            cockpit: true,
            sso: true,
            activityLogs: true,
        });
        expect(gatesFor({ workspace: free })).toEqual({
            cockpit: false,
            sso: false,
            activityLogs: false,
        });
    });
});
