import { OrganizationAndTeamData } from '@libs/core/infrastructure/config/types/general/organizationAndTeamData';

export const CONDITIONAL_APPROVAL_ACCESS_SERVICE_TOKEN = Symbol.for(
    'CONDITIONAL_APPROVAL_ACCESS_SERVICE_TOKEN',
);

export interface IConditionalApprovalAccessService {
    /**
     * `false` also when the lookup failed, so nothing approves on an unknown
     * answer. A caller that must tell the two apart asks for the failure.
     */
    isEnabled(
        org: OrganizationAndTeamData,
        options?: { throwOnLookupFailure?: boolean },
    ): Promise<boolean>;
}
