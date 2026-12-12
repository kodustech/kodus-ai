import { LockedFeatureOverlay } from "@components/system/locked-feature-overlay";
import { LockedFeatureUnlocks } from "@components/system/locked-feature-unlocks";
import { LockedPagePreview } from "@components/system/locked-page-preview";
import {
    availabilityLine,
    planCtaTarget,
} from "@components/system/plan-cta-target";
import { captureGateHit } from "src/core/utils/gate-hit";
import { validateOrganizationWideLicense } from "src/features/ee/subscription/_services/billing/fetch";

const PLAN_READ_TIMEOUT_MS = 2_000;

/**
 * What an org the Kody Runtime is released to (alpha track) sees without a
 * license that grants it, the Cockpit's pattern: a static preview behind the
 * blur, what the Runtime unlocks, and the plan CTA (a license key on a
 * self-hosted install). No Runtime data is fetched: the API refuses it to
 * this org anyway. Teams and Enterprise, as `libs/ee/runtime/kody-runtime-plan.ts`.
 */
export async function RuntimeLockedPreview() {
    // The plan the API's Runtime gate decided on (org-wide), for the gate-hit
    // telemetry only: bounded, so a slow billing never holds the preview.
    const license = await validateOrganizationWideLicense({
        signal: AbortSignal.timeout(PLAN_READ_TIMEOUT_MS),
    }).catch(() => null);
    const planCta = planCtaTarget();

    await captureGateHit({
        feature: "kody_runtime",
        surface: "locked_preview",
        planType: license?.planType,
        subscriptionStatus: license?.subscriptionStatus,
    });

    return (
        <LockedFeatureOverlay
            title="Unlock Kody Runtime"
            description={`Kody reads the code. Kody Runtime runs it: it boots your app for a pull request's base and head and proves the change works. ${availabilityLine()}`}
            details={
                <LockedFeatureUnlocks
                    items={[
                        "Environments that boot your app the way your team runs it",
                        "Proof runs on every pull request, base against head",
                        "The result on the pull request, with the evidence behind it",
                    ]}
                />
            }
            cta={{
                label: planCta.label,
                href: planCta.href,
                feature: "kody_runtime",
                surface: "locked_preview",
                planType: license?.planType,
                subscriptionStatus: license?.subscriptionStatus,
            }}>
            <LockedPagePreview title="Kody Runtime" rows={4} />
        </LockedFeatureOverlay>
    );
}
