/** @jest-environment jsdom */
import { renderHook } from "@testing-library/react";
import { useMainNavItems } from "src/core/layout/navbar/use-main-nav-items";
import { SubsciptionStatusProvider } from "src/core/providers/byok.provider";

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

/**
 * The app layout's providers: the workspace's plan (the primary Git
 * connection's) and, on Cloud, the organization's best plan, with the
 * SSO/activity-log flags the layout derives from the latter.
 */
const wrapperFor = ({
    workspace,
    organization,
    isEnterprise = false,
}: {
    workspace: OrganizationLicense;
    organization?: OrganizationLicense;
    isEnterprise?: boolean;
}) => {
    function AppLayoutProviders({ children }: React.PropsWithChildren) {
        return (
            <SubsciptionStatusProvider
                isBYOK={false}
                isTrial={false}
                isEnterprise={isEnterprise}>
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
            </SubsciptionStatusProvider>
        );
    }
    return AppLayoutProviders;
};

const cockpitBadge = (wrapper: ReturnType<typeof wrapperFor>) =>
    renderHook(() => useMainNavItems(), { wrapper }).result.current.find(
        (item) => item.id === "cockpit",
    )?.badge;

describe("the org-level gates in the menus", () => {
    // Several Git connections (#2715): the primary is on Free, Teams was
    // bought for another connection. The Cockpit page and the API read the
    // plan org-wide, so the menu must not show a padlock the page won't.
    it("open the Cockpit on a plan bought for a non-primary Git connection", () => {
        const wrapper = wrapperFor({ workspace: free, organization: teams });

        expect(
            renderHook(() => useFeatureGates(), { wrapper }).result.current
                .cockpit,
        ).toBe(true);
        expect(cockpitBadge(wrapper)).toBeUndefined();
    });

    it("keep the padlock when no plan in the organization opens it", () => {
        const wrapper = wrapperFor({ workspace: free, organization: free });

        expect(
            renderHook(() => useFeatureGates(), { wrapper }).result.current
                .cockpit,
        ).toBe(false);
        expect(cockpitBadge(wrapper)).toBeDefined();
    });

    it("fall back to the workspace's plan when there is no org-wide read", () => {
        expect(
            renderHook(() => useFeatureGates(), {
                wrapper: wrapperFor({ workspace: teams }),
            }).result.current.cockpit,
        ).toBe(true);
        expect(
            renderHook(() => useFeatureGates(), {
                wrapper: wrapperFor({ workspace: free }),
            }).result.current.cockpit,
        ).toBe(false);
    });

    it("open SSO and activity logs from the flags the layout derives from the org-wide plan", () => {
        const gates = renderHook(() => useFeatureGates(), {
            wrapper: wrapperFor({
                workspace: free,
                organization: teams,
                isEnterprise: true,
            }),
        }).result.current;

        expect(gates.sso).toBe(true);
        expect(gates.activityLogs).toBe(true);
    });
});
