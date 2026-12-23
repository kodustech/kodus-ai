import { subject as caslSubject } from '@casl/ability';

import { ParametersKey } from '@libs/core/domain/enums';
import { STATUS } from '@libs/core/infrastructure/config/types/database/status.type';
import {
    Action,
    ResourceType,
} from '@libs/identity/domain/permissions/enums/permissions.enum';
import { PolicyHandlerCallback } from '@libs/identity/domain/permissions/types/policy.types';
import { checkWorkspacePermissions } from '@libs/identity/infrastructure/adapters/services/permissions/policy.handlers';

/**
 * Who may write a team parameter through `/parameters/create-or-update`.
 * A parameter is the team's own, so the grant asked is the one on the
 * workspace's settings, never one a member holds on some repository:
 *  - the code review config is authorized by its use case, per repository
 *    changed;
 *  - the issue creation config is an issues setting;
 *  - every other key is a workspace setting of the code review.
 */
export const checkTeamParameterPermissions =
    (): PolicyHandlerCallback => (ability, request) => {
        const organizationId = request.user?.organization?.uuid;
        if (!organizationId || request.user.status !== STATUS.ACTIVE) {
            return false;
        }

        const key = (request as { body?: { key?: unknown } }).body?.key;
        if (typeof key !== 'string') {
            return false;
        }

        if (key === ParametersKey.CODE_REVIEW_CONFIG) {
            return ability.can(Action.Create, ResourceType.CodeReviewSettings);
        }

        if (key === ParametersKey.ISSUE_CREATION_CONFIG) {
            return ability.can(
                Action.Create,
                caslSubject(ResourceType.IssuesSettings, {
                    organizationId,
                }) as any,
            );
        }

        return checkWorkspacePermissions({
            action: Action.Create,
            resource: ResourceType.CodeReviewSettings,
        })(ability, request) as boolean;
    };
