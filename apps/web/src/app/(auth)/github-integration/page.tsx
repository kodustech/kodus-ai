import { Suspense } from "react";
import { cookies } from "next/headers";
import { getTeams } from "@services/teams/fetch";
import type { Team } from "@services/teams/types";
import { auth } from "src/core/config/auth";
import { TEAM_STATUS } from "src/core/types";

import GithubIntegrationClient, {
    type IntegrationTeam,
} from "./component/github-integration";

// Public page: GitHub sends here everyone who installs the app, signed in or
// not. A signed-in visitor who did not pick a team in settings (an install
// from the Marketplace) links to the team the app has selected, or the first
// active one. A failed team lookup is not "no team": it throws to error.tsx,
// which offers a retry, and an expired session's redirect goes through.
async function defaultTeam(): Promise<IntegrationTeam | null> {
    const teams = await getTeams();
    const active = (Array.isArray(teams) ? teams : []).filter(
        (t: Team) => t.status === TEAM_STATUS.ACTIVE,
    );
    if (!active.length) return null;

    const selectedId = (await cookies()).get("global-selected-team-id")?.value;
    const team = active.find((t) => t.uuid === selectedId) ?? active[0];
    return { uuid: team.uuid, name: team.name };
}

export default async function GithubIntegrationPage() {
    const session = await auth();
    const signedIn = !!session?.user;

    return (
        <Suspense>
            <GithubIntegrationClient
                signedIn={signedIn}
                defaultTeam={signedIn ? await defaultTeam() : null}
            />
        </Suspense>
    );
}
