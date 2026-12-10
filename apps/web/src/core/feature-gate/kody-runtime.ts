import { getRuntimeEntitlement } from "@services/runtime/entitlement";

/**
 * How the web shows Kody Runtime to the signed-in org, as the API decides it
 * (`GET /runtime/entitlement`, `libs/ee/runtime/`):
 * - `enabled`: released to the org AND licensed to it. The same gate every
 *   Runtime route asks, so a screen never shows what the API would 404.
 * - `locked`: released to the org (alpha track) without a license, as a
 *   plan without the Runtime or a license that cannot be read. The nav
 *   entries show a padlock and /runtime renders the locked preview with the
 *   plan CTA, like the Cockpit, SSO and Activity logs.
 * - `hidden`: not released to the org, or an answer that cannot be read.
 */
export type KodyRuntimeAccess = "enabled" | "locked" | "hidden";

export const getKodyRuntimeAccess = async (): Promise<KodyRuntimeAccess> => {
    try {
        const answer = await getRuntimeEntitlement();
        if (answer?.enabled === true) return "enabled";
        if (answer?.released === true) return "locked";
        return "hidden";
    } catch {
        return "hidden";
    }
};

/**
 * Whether Kody Runtime is open to the signed-in org (`enabled` above).
 * Decides the screens that need it working: the PR list column, the PR page,
 * the repository's Runtime settings and the Usage tab. An answer that cannot
 * be read is a no.
 */
export const isKodyRuntimeReleased = async (): Promise<boolean> =>
    (await getKodyRuntimeAccess()) === "enabled";
