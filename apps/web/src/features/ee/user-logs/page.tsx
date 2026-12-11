import { LockedFeatureOverlay } from "@components/system/locked-feature-overlay";
import { LockedFeatureUnlocks } from "@components/system/locked-feature-unlocks";
import { LockedPagePreview } from "@components/system/locked-page-preview";
import { planCtaTarget } from "@components/system/plan-cta-target";
import { captureGateHit } from "src/core/utils/gate-hit";
import { isEnterprisePlan } from "src/features/ee/byok/_utils";
import { validateOrganizationWideLicense } from "src/features/ee/subscription/_services/billing/fetch";

import { UserLogsPageClient } from "./_components/page.client";

export default async function UserLogsPage() {
    // The plan is the organization's, read org-wide like the API's
    // `EnterpriseTierGuard` on the activity-log endpoints.
    const license = await validateOrganizationWideLicense().catch(() => null);

    // Activity logs is enterprise-only (trials get a preview). Mirrors the
    // dropdown visibility in core/layout/navbar/_components/user-nav.tsx —
    // the menu hides the link, this guard blocks direct URL access.
    const isTrial = license?.subscriptionStatus === "trial";
    const isEnterprise = license ? isEnterprisePlan(license) : false;
    if (!isEnterprise && !isTrial) {
        await captureGateHit({
            feature: "activity_logs",
            surface: "locked_preview",
            planType: license?.planType,
            subscriptionStatus: license?.subscriptionStatus,
        });
        return (
            <LockedFeatureOverlay
                title="Unlock activity logs"
                description="Kody Rules, review settings and integrations change as your team works. Right now, nothing records who changed what."
                details={
                    <LockedFeatureUnlocks
                        items={[
                            "Every settings, rule and integration change, with who made it",
                            "Filter by person, action and date",
                            "The trail an audit or a bad review run asks for",
                        ]}
                    />
                }
                cta={{
                    ...planCtaTarget(),
                    feature: "activity_logs",
                    surface: "locked_preview",
                    planType: license?.planType,
                    subscriptionStatus: license?.subscriptionStatus,
                }}>
                <LockedPagePreview title="Activity logs" rows={4} />
            </LockedFeatureOverlay>
        );
    }

    return <UserLogsPageClient />;
}
