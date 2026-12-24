import Link from "next/link";
import { redirect } from "next/navigation";
import { SvgKodus } from "@components/ui/icons/SvgKodus";
import { MagicModalPortal } from "@components/ui/magic-modal";
import {
    getOrganizationId,
    getOrganizationName,
} from "@services/organizations/fetch";
import { getTeamParametersNoCache } from "@services/parameters/fetch";
import { ParametersConfigKey } from "@services/parameters/types";
import { getTeams } from "@services/teams/fetch";
import { Team } from "@services/teams/types";
import { auth } from "src/core/config/auth";
import { SupportDropdown } from "src/core/layout/navbar/_components/support";
import { AllTeamsProvider } from "src/core/providers/all-teams-context";
import { AuthProvider } from "src/core/providers/auth.provider";
import { SelectedTeamProvider } from "src/core/providers/selected-team-context";
import { TEAM_STATUS } from "src/core/types";
import { getCurrentPathnameOnServerComponents } from "src/core/utils/headers";
import { OrganizationProvider } from "src/features/organization/_providers/organization-context";

import { SetupGithubStars } from "./_components/setup-github-stars";
import { SetupUserNav } from "./_components/setup-user-nav";
import { SetupProgressSaver } from "./setup/_components/setup-step-tracker";
import {
    MCP_OAUTH_CALLBACK_PATH,
    mustWaitForOwner,
    WAITING_FOR_OWNER_PATH,
} from "./setup/_config/setup-access";

export default async function Layout(props: React.PropsWithChildren) {
    const [teams, organizationId, organizationName, session] =
        await Promise.all([
            getTeams(),
            getOrganizationId(),
            getOrganizationName(),
            auth(),
        ]);

    // Read the selected-team cookie server-side and pass it to
    // SelectedTeamProvider so its first client render matches the server —
    // otherwise the client-only cookie read diverges the tree and shifts the
    // Radix useId()s under SupportDropdown / SetupUserNav (hydration mismatch).
    const { cookies } = await import("next/headers");
    const selectedTeamIdFromCookie = (await cookies()).get(
        "global-selected-team-id",
    )?.value;

    const userStatus = session?.user?.status
        ? String(session.user.status).toLowerCase()
        : undefined;

    if (userStatus && ["pending", "pending_email"].includes(userStatus)) {
        redirect("/confirm-email");
    }

    const candidateTeamId = teams?.find(
        (t: Team) => t.status === TEAM_STATUS.ACTIVE,
    )?.uuid;
    if (candidateTeamId) {
        const platformConfigs = await getTeamParametersNoCache<{
            configValue: { finishOnboard?: boolean };
        }>({
            key: ParametersConfigKey.PLATFORM_CONFIGS,
            teamId: candidateTeamId,
        }).catch(() => null);
        if (platformConfigs?.configValue?.finishOnboard) {
            const currentPath = await getCurrentPathnameOnServerComponents();
            const isMcpOauthCallback =
                currentPath === MCP_OAUTH_CALLBACK_PATH ||
                currentPath?.startsWith(`${MCP_OAUTH_CALLBACK_PATH}/`);

            if (!isMcpOauthCallback) {
                redirect("/");
            }
        }
    }

    // Only the owner sets up the workspace; the API refuses everyone else's
    // setup writes. Anyone else waits until the owner is done.
    if (
        session?.user?.role &&
        mustWaitForOwner(
            session.user.role,
            await getCurrentPathnameOnServerComponents(),
        )
    ) {
        redirect(WAITING_FOR_OWNER_PATH);
    }

    return (
        <AuthProvider session={session}>
            <OrganizationProvider
                organization={{
                    id: organizationId,
                    name: organizationName,
                }}>
                <AllTeamsProvider teams={teams}>
                    <SelectedTeamProvider
                        initialTeamId={selectedTeamIdFromCookie}>
                        <SetupProgressSaver />
                        <div className="bg-background relative min-h-screen">
                            <div className="border-primary-dark bg-card-lv1 fixed inset-x-0 top-0 z-50 flex h-16 items-center gap-2 border-b-2 px-4 sm:gap-4 sm:px-6">
                                <Link href="/" className="shrink-0">
                                    <SvgKodus className="text-text-primary h-8 max-w-max" />
                                </Link>

                                <div className="ml-auto flex min-w-0 items-center gap-2 sm:gap-4">
                                    {/* Stars are promotional; below sm they push
                                        the user menu off a phone screen. */}
                                    <div className="hidden sm:block">
                                        <SetupGithubStars />
                                    </div>
                                    <SupportDropdown />
                                    <SetupUserNav />
                                </div>
                            </div>
                            {/* Single scroll container for every setup page:
                                exactly the viewport area below the fixed 4rem
                                topbar, so any page taller than the screen gets
                                a scrollbar instead of clipping its CTA. */}
                            <div className="mt-16 h-[calc(100dvh-4rem)] overflow-y-auto">
                                {props.children}
                            </div>
                        </div>
                        <MagicModalPortal />
                    </SelectedTeamProvider>
                </AllTeamsProvider>
            </OrganizationProvider>
        </AuthProvider>
    );
}
