import { getRuntimeEntitlement } from "@services/runtime/entitlement";

/**
 * Whether Kody Runtime is open to the signed-in org, as the API decides it:
 * `GET /runtime/entitlement` answers the bound release gate (released to the
 * org AND licensed to it, `libs/ee/runtime/`), the same gate every Runtime
 * route asks, so a screen never shows what the API would 404. Decides the
 * nav entries, the /runtime routes, the repository's Runtime settings and
 * the PR list column. An answer that cannot be read is a no.
 */
export const isKodyRuntimeReleased = async (): Promise<boolean> => {
    try {
        return (await getRuntimeEntitlement())?.enabled === true;
    } catch {
        return false;
    }
};
