/** @jest-environment jsdom */
import "@testing-library/jest-dom";

import { render, renderHook, screen } from "@testing-library/react";
import { useFetch } from "src/core/utils/reactQuery";
import { SubscriptionProvider } from "src/features/ee/subscription/_providers/subscription-context";
import type { OrganizationLicense } from "src/features/ee/subscription/_services/billing/types";

import { KodyRulesAutoPauseSetting } from "./auto-pause-setting";
import { useKodyRulesHealth } from "./rule-health";

jest.mock("src/core/providers/auth.provider", () => ({
    useAuth: () => ({ organizationId: "org-1" }),
}));
jest.mock("src/core/utils/reactQuery", () => ({ useFetch: jest.fn() }));
jest.mock("src/core/providers/selected-team-context", () => ({
    useSelectedTeamId: () => ({ teamId: "team-1" }),
}));
jest.mock("@services/permissions/hooks", () => ({
    usePermission: () => true,
}));
jest.mock("@hooks/use-invalidate-queries", () => ({
    useReactQueryInvalidateQueries: () => ({
        invalidateQueries: jest.fn(),
        generateQueryKey: jest.fn(),
    }),
}));
jest.mock("@services/parameters/fetch", () => ({
    createOrUpdateCodeReviewParameter: jest.fn(),
}));
jest.mock("../../../../_components/context", () => ({
    useCodeReviewConfig: () => ({}),
}));
jest.mock("../../../../_hooks", () => ({
    useCodeReviewRouteParams: () => ({
        repositoryId: "global",
        directoryId: undefined,
    }),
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
 * The app layout's provider with several Git connections (#2715): the
 * selected workspace answers with its primary connection's plan, the
 * organization's best plan is read apart.
 */
const appLayout = (
    workspace: OrganizationLicense,
    organization: OrganizationLicense,
) =>
    function AppLayoutProviders({ children }: React.PropsWithChildren) {
        return (
            <SubscriptionProvider
                license={workspace}
                usersWithAssignedLicense={[]}
                organization={{
                    license: organization,
                    usersWithAssignedLicense: [],
                }}>
                {children}
            </SubscriptionProvider>
        );
    };

const healthRow = { ruleId: "rule-1", state: "healthy" };

/** The org-wide health request for the 30 days up to 2026-12-12. */
const healthRequest = [
    "/api/proxy/api/review-analytics/tables/kody-rules-health",
    {
        params: {
            organizationId: "org-1",
            startDate: "2026-11-12",
            endDate: "2026-12-12",
        },
    },
];

describe("Kody Rules' Cockpit-tier features read the organization's plan", () => {
    afterEach(() => jest.useRealTimers());

    beforeEach(() => {
        jest.clearAllMocks();
        jest.useFakeTimers({ now: new Date("2026-12-12T12:00:00Z") });
        (useFetch as jest.Mock).mockImplementation(
            (_url: string, _config: unknown, enabled: boolean) => ({
                data: enabled ? [healthRow] : undefined,
                isLoading: false,
            }),
        );
    });

    it("shows rule health on Teams bought for a non-primary connection", () => {
        const { result } = renderHook(() => useKodyRulesHealth(), {
            wrapper: appLayout(free, teams),
        });

        expect(result.current.enabled).toBe(true);
        expect(result.current.byRuleId?.get("rule-1")).toEqual(healthRow);
        expect(useFetch).toHaveBeenCalledWith(...healthRequest, true);
    });

    it("hides rule health when no plan in the organization has the Cockpit", () => {
        const { result } = renderHook(() => useKodyRulesHealth(), {
            wrapper: appLayout(teams, free),
        });

        expect(result.current).toEqual({
            enabled: false,
            isLoading: false,
            byRuleId: null,
        });
        expect(useFetch).toHaveBeenCalledWith(...healthRequest, false);
    });

    it("offers the auto-pause toggle on Teams bought for a non-primary connection", () => {
        render(<KodyRulesAutoPauseSetting />, {
            wrapper: appLayout(free, teams),
        });

        expect(
            screen.getByText("Pause ignored, noisy and unused rules"),
        ).toBeVisible();
    });

    it("hides the auto-pause toggle when no plan in the organization has the Cockpit", () => {
        const { container } = render(<KodyRulesAutoPauseSetting />, {
            wrapper: appLayout(teams, free),
        });

        expect(container).toBeEmptyDOMElement();
    });
});
