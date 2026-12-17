import { Suspense } from "react";
import { isRedirectError } from "next/dist/client/components/redirect-error";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { getTeams } from "@services/teams/fetch";
import type { Team } from "@services/teams/types";
import { auth } from "src/core/config/auth";
import {
    githubIntegrationReturnPath,
    isGithubInstallationId,
} from "src/core/integrations/github-installation-path";
import { TEAM_STATUS } from "src/core/types";

import GithubIntegrationClient, {
    type IntegrationTeam,
} from "./component/github-integration";

// Public page: GitHub sends here everyone who installs the app, signed in or
// not. A signed-in visitor who did not pick a team in settings (an install
// from the Marketplace) links to the team the app has selected, or the first
// active one. A failed team lookup is not "no team": it throws to error.tsx,
// which offers a retry. An expired session still signs out, and comes back
// here after the next login so the installation is not lost.
async function defaultTeam(
    installationId: string | undefined,
): Promise<IntegrationTeam | null> {
    let teams: Team[];
    try {
        teams = await getTeams();
    } catch (error) {
        if (isRedirectError(error) && isGithubInstallationId(installationId)) {
            const back = githubIntegrationReturnPath(installationId);
            redirect(`/sign-out?callbackUrl=${encodeURIComponent(back)}`);
        }
        throw error;
    }
    const active = (Array.isArray(teams) ? teams : []).filter(
        (t: Team) => t.status === TEAM_STATUS.ACTIVE,
    );
    if (!active.length) return null;

    const selectedId = (await cookies()).get("global-selected-team-id")?.value;
    const team = active.find((t) => t.uuid === selectedId) ?? active[0];
    return { uuid: team.uuid, name: team.name };
}

export default async function GithubIntegrationPage({
    searchParams,
}: {
    searchParams: Promise<{ installation_id?: string | string[] }>;
}) {
    const { installation_id } = await searchParams;
    const installationId =
        typeof installation_id === "string" ? installation_id : undefined;
    const session = await auth();
    const signedIn = !!session?.user;

    return (
        <Suspense>
            <GithubIntegrationClient
                signedIn={signedIn}
                defaultTeam={
                    signedIn ? await defaultTeam(installationId) : null
                }
            />
        </Suspense>
    );
}
