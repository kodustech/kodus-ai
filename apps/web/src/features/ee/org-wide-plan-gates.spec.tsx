import { LockedFeatureOverlay } from "@components/system/locked-feature-overlay";
import { Page as PageLayout } from "@components/ui/page";

import CockpitLayout from "./cockpit/layout";
import ReviewSuggestionsPage from "./cockpit/review-suggestions/page";
import { ClientSsoOrganizationSettingsPage } from "./sso/_page-component";
import SsoOrganizationSettingsPage from "./sso/page";
import {
    validateOrganizationLicense,
    validateOrganizationWideLicense,
} from "./subscription/_services/billing/fetch";
import type { OrganizationLicense } from "./subscription/_services/billing/types";
import { UserLogsPageClient } from "./user-logs/_components/page.client";
import UserLogsPage from "./user-logs/page";

/**
 * Several Git connections (#2715): the workspace's own read answers with the
 * primary connection's plan (Free here), while the plan was bought for
 * another connection. The org-level gates read the plan org-wide, like the
 * API's `CockpitTierGuard` and `EnterpriseTierGuard`, so they open.
 */
jest.mock("./subscription/_services/billing/fetch", () => ({
    validateOrganizationLicense: jest.fn(async () => ({
        valid: true,
        subscriptionStatus: "active",
        planType: "free_byok",
        numberOfLicenses: 0,
    })),
    validateOrganizationWideLicense: jest.fn(),
}));
jest.mock("next/headers", () => ({
    cookies: jest.fn(async () => ({ get: () => undefined })),
}));
jest.mock("src/core/config/auth", () => ({
    auth: jest.fn(async () => ({ user: { email: "a@b.c" } })),
}));
jest.mock("src/core/utils/gate-hit", () => ({ captureGateHit: jest.fn() }));
jest.mock("src/core/utils/get-global-selected-team-id", () => ({
    getGlobalSelectedTeamId: jest.fn(async () => "team-1"),
}));
jest.mock("@services/ssoConfig/fetch", () => ({
    getSSOConfig: jest.fn(async () => null),
}));
jest.mock("@services/organizationParameters/fetch", () => ({
    getCockpitMetricsVisibility: jest.fn(async () => ({
        tabs: {},
        summary: {},
        details: {},
    })),
}));
jest.mock("@services/pull-requests/fetch", () => ({
    getReviewedPullRequestCount: jest.fn(async () => 3),
}));
jest.mock("@services/organizations/release-track", () => ({
    getOrganizationReleaseTrack: jest.fn(async () => "ga"),
}));
jest.mock("src/core/feature-gate/resolver", () => ({
    isFeatureEnabled: jest.fn(async () => false),
}));
jest.mock("./cockpit/_helpers/get-selected-repository", () => ({
    getSelectedRepository: jest.fn(async () => undefined),
}));
jest.mock("./cockpit/_helpers/get-selected-date-range", () => ({
    getSelectedDateRange: jest.fn(async () => ({
        startDate: "2026-11-01",
        endDate: "2026-12-01",
    })),
}));
jest.mock("./cockpit/_services/analytics/fetch", () => ({
    getAnalyticsStatus: jest.fn(async () => ({ hasData: true })),
}));
jest.mock("./cockpit/_services/analytics/utils", () => ({
    mayReadCockpit: jest.fn(async () => true),
}));
jest.mock("./cockpit/_services/analytics/review/explorer-fetch", () => ({
    searchSuggestions: jest.fn(async () => ({ items: [], total: 0 })),
    listExplorerCustomAgents: jest.fn(async () => []),
}));
// The unlocked screens' client trees are not under test here.
jest.mock("./sso/_page-component", () => ({
    ClientSsoOrganizationSettingsPage:
        function ClientSsoOrganizationSettingsPage() {
            return null;
        },
}));
jest.mock("./user-logs/_components/page.client", () => ({
    UserLogsPageClient: function UserLogsPageClient() {
        return null;
    },
}));

const teamsOnAnotherConnection = {
    valid: true,
    subscriptionStatus: "active",
    planType: "teams_byok",
    numberOfLicenses: 5,
} as OrganizationLicense;
const enterpriseOnAnotherConnection = {
    valid: true,
    subscriptionStatus: "active",
    planType: "enterprise_byok",
    numberOfLicenses: 5,
} as OrganizationLicense;
const free = {
    valid: true,
    subscriptionStatus: "active",
    planType: "free_byok",
    numberOfLicenses: 0,
} as OrganizationLicense;

const orgWide = (license: OrganizationLicense) =>
    (validateOrganizationWideLicense as jest.Mock).mockResolvedValue(license);

/** The Cockpit layout awaits the license inside its Suspense boundary. */
const renderCockpitBody = async () => {
    const shell = CockpitLayout({
        children: null,
        bugRatioAnalytics: null,
        deployFrequencyAnalytics: null,
        prCycleTimeAnalytics: null,
        prSizeAnalytics: null,
        leadTimeBreakdownChart: null,
        prCycleTimeChart: null,
        prsOpenedVsClosedChart: null,
        prsMergedByDeveloperChart: null,
        teamActivityChart: null,
        kodusReviewTab: null,
    });
    const body = shell.props.children;
    return body.type(body.props);
};

const isLocked = (element: { type?: unknown } | null) =>
    element?.type === LockedFeatureOverlay;

describe("the org-level gates read the plan org-wide", () => {
    beforeEach(() => jest.clearAllMocks());

    it.each([
        ["Cockpit", renderCockpitBody],
        [
            "suggestion history",
            () => ReviewSuggestionsPage({ searchParams: Promise.resolve({}) }),
        ],
    ])(
        "the %s opens on Teams bought for a non-primary connection",
        async (_screen, render) => {
            orgWide(teamsOnAnotherConnection);

            expect((await render())?.type).toBe(PageLayout.Root);
            expect(validateOrganizationWideLicense).toHaveBeenCalled();
            expect(validateOrganizationLicense).not.toHaveBeenCalled();
        },
    );

    it.each([
        ["Cockpit", renderCockpitBody],
        [
            "suggestion history",
            () => ReviewSuggestionsPage({ searchParams: Promise.resolve({}) }),
        ],
    ])(
        "the %s stays locked when no plan in the organization opens it",
        async (_screen, render) => {
            orgWide(free);

            expect(isLocked(await render())).toBe(true);
        },
    );

    it.each([
        ["SSO", SsoOrganizationSettingsPage, ClientSsoOrganizationSettingsPage],
        ["activity logs", UserLogsPage, UserLogsPageClient],
    ])(
        "%s opens on Enterprise bought for a non-primary connection",
        async (_screen, Page, Screen) => {
            orgWide(enterpriseOnAnotherConnection);

            expect((await Page())?.type).toBe(Screen);
            expect(validateOrganizationWideLicense).toHaveBeenCalled();
            expect(validateOrganizationLicense).not.toHaveBeenCalled();
        },
    );

    it.each([
        ["SSO", SsoOrganizationSettingsPage],
        ["activity logs", UserLogsPage],
    ])("%s stays locked below Enterprise", async (_screen, Page) => {
        orgWide(teamsOnAnotherConnection);

        expect(isLocked(await Page())).toBe(true);
    });
});
