import { cache } from "react";
import { authorizedFetch } from "@services/fetch";

import { pathToApiUrl } from "src/core/utils/helpers";

/**
 * Server-side fetch of whether Kody Runtime is open to the signed-in org
 * (`GET /runtime/entitlement`): the API's bound release gate, released AND
 * licensed. Wrapped in React `cache` so the app layout, the /runtime layout
 * and the Usage page ask once per request. Throws on any failure; the
 * caller decides (`src/core/feature-gate/kody-runtime.ts` hides).
 */
export const getRuntimeEntitlement = cache(
    async (): Promise<{ enabled: boolean }> =>
        authorizedFetch<{ enabled: boolean }>(
            pathToApiUrl("/runtime/entitlement"),
        ),
);
