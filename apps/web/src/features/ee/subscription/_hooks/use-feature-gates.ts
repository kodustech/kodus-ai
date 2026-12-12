"use client";

import { isEnterprisePlan } from "src/features/ee/byok/_utils";
import { isCockpitTierAllowed } from "src/features/ee/cockpit/_helpers/tier-policy";

import { useOrganizationPlan } from "../_providers/subscription-context";

export type GatedFeatureKey = "cockpit" | "sso" | "activityLogs";

/** The plan that unlocks each gated feature, for tags next to a padlock. */
export const GATE_PLAN_LABEL: Record<GatedFeatureKey, string> = {
    cockpit: "Teams",
    sso: "Enterprise",
    activityLogs: "Enterprise",
};

/**
 * What the organization's plan unlocks. `true` = unlocked. Mirrors the
 * server-side guards on each page (cockpit layout, sso/page, user-logs/page)
 * and the API's tier guards, which all read the plan org-wide: menus show
 * every gated entry with a padlock instead of hiding it, and the page itself
 * renders the locked preview when the tier is missing.
 */
export const useFeatureGates = (): Record<GatedFeatureKey, boolean> => {
    const { license } = useOrganizationPlan();
    // SSO and activity logs are Enterprise-only; a trial gets a preview.
    const enterpriseOrTrial =
        isEnterprisePlan(license) || license.subscriptionStatus === "trial";
    return {
        cockpit: isCockpitTierAllowed(license),
        sso: enterpriseOrTrial,
        activityLogs: enterpriseOrTrial,
    };
};
