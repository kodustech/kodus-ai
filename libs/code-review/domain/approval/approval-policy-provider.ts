import { PlatformType } from '@libs/core/domain/enums/platform-type.enum';
import type { NamedApprovalPolicy } from '@libs/core/infrastructure/config/types/general/approval-policies';
import type { RiskCriterion } from '@libs/core/infrastructure/config/types/general/risk-assessment';

/** Hosts whose team membership Kody can read for a PR's author. */
const TEAM_PROVIDERS: readonly PlatformType[] = [
    PlatformType.GITHUB,
    PlatformType.GITLAB,
    PlatformType.AZURE_REPOS,
];
const TEAMS_UNAVAILABLE =
    'Author team conditions are unavailable on this provider. Use provider usernames instead.';

export function approvalPolicyProviderError(
    policies: NamedApprovalPolicy[],
    provider: PlatformType | null | undefined,
): string | undefined {
    const hasLabels = policies.some((policy) => !!policy.labels?.length);
    const hasTeams = policies.some((policy) => !!policy.authorTeams?.length);
    if (!hasLabels && !hasTeams) return undefined;
    if (!provider)
        return 'Connect a code provider before adding label or team conditions.';
    if (
        hasLabels &&
        [PlatformType.BITBUCKET, PlatformType.AZURE_REPOS].includes(provider)
    )
        return 'PR label conditions are unavailable on this provider.';
    if (hasTeams && !TEAM_PROVIDERS.includes(provider))
        return TEAMS_UNAVAILABLE;
    return undefined;
}

/** A risk rule may name teams only on a host whose teams Kody can read. */
export function riskCriteriaProviderError(
    criteria: readonly RiskCriterion[],
    provider: PlatformType | null | undefined,
): string | undefined {
    const hasTeams = criteria.some(
        (criterion) =>
            !!criterion.authorTeams?.length ||
            !!criterion.excludedAuthorTeams?.length,
    );
    if (!hasTeams) return undefined;
    if (!provider)
        return 'Connect a code provider before adding team conditions.';
    return TEAM_PROVIDERS.includes(provider) ? undefined : TEAMS_UNAVAILABLE;
}
