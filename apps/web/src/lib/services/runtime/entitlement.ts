import { cache } from "react";
import { authorizedFetch } from "@services/fetch";

import { pathToApiUrl } from "src/core/utils/helpers";

export type RuntimeEntitlementAnswer = {
    /** Released to the org AND licensed to it: the Runtime is open. */
    enabled: boolean;
    /** Released to the org (its release track), licensed or not. */
    released?: boolean;
};

/**
 * Server-side fetch of whether Kody Runtime is open to the signed-in org
 * (`GET /runtime/entitlement`): the API's bound release gate (`enabled`,
 * released AND licensed) and the release check alone (`released`). Wrapped
 * in React `cache` so the app layout, the /runtime layout and the Usage page
 * ask once per request. Throws on any failure; the caller decides
 * (`src/core/feature-gate/kody-runtime.ts` hides).
 */
export const getRuntimeEntitlement = cache(
    async (): Promise<RuntimeEntitlementAnswer> =>
        authorizedFetch<RuntimeEntitlementAnswer>(
            pathToApiUrl("/runtime/entitlement"),
        ),
);
