import { PlatformType } from '@libs/core/domain/enums/platform-type.enum';

/** Hosts whose team membership Kody can check (`getApprovalTeamMembership`). */
export const FINDING_DISMISSAL_TEAM_PROVIDERS: readonly PlatformType[] = [
    PlatformType.GITHUB,
    PlatformType.GITLAB,
    PlatformType.AZURE_REPOS,
];

/** Why team entries cannot be saved for this provider, if they cannot. */
export function findingDismissalProviderError(
    provider: PlatformType | null | undefined,
): string | undefined {
    if (!provider) return 'Connect a code provider before listing teams.';
    return FINDING_DISMISSAL_TEAM_PROVIDERS.includes(provider)
        ? undefined
        : 'Team entries are unavailable on this provider. List people instead.';
}
