import { Suspense } from "react";
import { cookies } from "next/headers";
import { unstable_rethrow } from "next/navigation";
import { getLLMConfigStatus } from "@services/organizationParameters/fetch";
import {
    getDefaultCodeReviewParameterNoCache,
    getFormattedCodeReviewParameterNoCache,
    getPlatformConfigParameterNoCache,
    getTeamParametersNoCache,
} from "@services/parameters/fetch";
import { ParametersConfigKey } from "@services/parameters/types";
import { isClientNavigationOnServerComponents } from "src/core/utils/headers";

import { SettingsLayout } from "../_components/_layout";
import { resolveInitialSettingsTeamId } from "../_components/settings-initial-state";
import { SettingsShellSkeleton } from "../_components/settings-shell-skeleton";
import { getTeamsCached } from "../../_helpers/get-layout-data";

/**
 * Upper bound on every server-side fetch below. An upstream that hangs used
 * to surface as a 500 on the document itself, with no failing XHR in the
 * browser and no exception in the API (which was not erroring — it was still
 * waiting). Bounded + guarded, a slow upstream degrades to a client-side
 * fetch instead of taking the route down.
 */
const SERVER_FETCH_TIMEOUT_MS = 5_000;

function unavailable(error: unknown) {
    unstable_rethrow(error);
    return null;
}

export default function Layout({ children }: React.PropsWithChildren) {
    return (
        <Suspense fallback={<SettingsShellSkeleton />}>
            <SettingsShellServer>{children}</SettingsShellServer>
        </Suspense>
    );
}

async function SettingsShellServer({ children }: React.PropsWithChildren) {
    const [cookieStore, teams] = await Promise.all([
        cookies(),
        getTeamsCached(),
    ]);
    const initialTeamId = resolveInitialSettingsTeamId(
        teams,
        cookieStore.get("global-selected-team-id")?.value,
    );

    if (!initialTeamId) {
        return null;
    }

    // The formatted config is the heavy seed (~0.5 MB for an org with a dozen
    // repositories, every level carrying its full prompt overrides). It only
    // pays off on a document load, where it lets the first HTML paint the
    // real page. On a client navigation — an RSC request — it would travel in
    // the flight payload and be parsed before hydration, and the client
    // refetches the complete config right after mounting anyway (the seed
    // lacks the kodus-config.yml overlay; see useCodeReviewSettingsShell).
    // Skipping it there turns "enter Code Review" into a small round-trip plus
    // the XHR that was already going to happen.
    const isClientNavigation = await isClientNavigationOnServerComponents();
    const timeout = () => AbortSignal.timeout(SERVER_FETCH_TIMEOUT_MS);

    // The model selector reads llmConfigStatus.models directly.
    const [
        initialLLMConfigStatus,
        initialShellConfig,
        initialDefaultConfig,
        initialPlatformConfig,
        initialLanguageConfig,
    ] = await Promise.all([
        getLLMConfigStatus({ signal: timeout() }).catch(unavailable),
        isClientNavigation
            ? Promise.resolve(null)
            : getFormattedCodeReviewParameterNoCache(initialTeamId, {
                  // The overlay is a live git-provider read that can queue
                  // behind the org's background workload; the client fetches
                  // it after hydration and shows its status.
                  includeFileOverlay: false,
                  signal: timeout(),
              }).catch(unavailable),
        getDefaultCodeReviewParameterNoCache({ signal: timeout() }).catch(
            unavailable,
        ),
        getPlatformConfigParameterNoCache(initialTeamId, {
            signal: timeout(),
        }).catch(unavailable),
        getTeamParametersNoCache<{
            uuid: string;
            configKey: string;
            configValue: string;
        }>(
            {
                key: ParametersConfigKey.LANGUAGE_CONFIG,
                teamId: initialTeamId,
            },
            { signal: timeout() },
        ).catch(unavailable),
    ]);

    // Anything missing here is seeded as undefined rather than blanking the
    // page: the client hooks fetch it themselves, suspending inside the
    // boundary instead of rendering an empty shell.
    return (
        <SettingsLayout
            initialTeamId={initialTeamId}
            initialConfigValue={initialShellConfig?.configValue}
            initialDefaultConfig={initialDefaultConfig ?? undefined}
            initialPlatformConfig={initialPlatformConfig ?? undefined}
            initialParameters={{
                [ParametersConfigKey.LANGUAGE_CONFIG]: initialLanguageConfig,
            }}
            initialModelData={{
                llmConfigStatus: initialLLMConfigStatus,
            }}>
            {children}
        </SettingsLayout>
    );
}
