import { AbilityBuilder, createMongoAbility } from '@casl/ability';

import { STATUS } from '@libs/core/infrastructure/config/types/database/status.type';
import {
    Action,
    ResourceType,
} from '@libs/identity/domain/permissions/enums/permissions.enum';

import { checkRepoPermissions } from './policy.handlers';

/**
 * Repository-scoped checks read the repository id only where the policy says
 * the handler reads it, and only as a single id.
 */
const ORG = 'org-1';
const ALLOWED = 'repo-allowed';
const OTHER = 'repo-other';

// Same condition shape the ability factory builds for an assigned member.
function memberAbility() {
    const { can, build } = new AbilityBuilder(createMongoAbility);
    can(Action.Read, ResourceType.CodeReviewSettings, {
        organizationId: ORG,
        repoId: { $in: [ALLOWED] },
    } as any);
    return build() as any;
}

function request(parts: { params?: any; query?: any; body?: any }) {
    return {
        user: { organization: { uuid: ORG }, status: STATUS.ACTIVE },
        params: parts.params ?? {},
        query: parts.query ?? {},
        body: parts.body ?? {},
    } as any;
}

const bodyKeyed = checkRepoPermissions({
    action: Action.Read,
    resource: ResourceType.CodeReviewSettings,
    repo: { key: { body: 'repositoryId' } },
});
const queryKeyed = checkRepoPermissions({
    action: Action.Read,
    resource: ResourceType.CodeReviewSettings,
    repo: { key: { query: 'repositoryId' } },
});

describe('checkRepoPermissions repository id source', () => {
    it('allows the assigned repository and refuses another one', () => {
        const ability = memberAbility();
        expect(
            bodyKeyed(ability, request({ body: { repositoryId: ALLOWED } })),
        ).toBe(true);
        expect(
            bodyKeyed(ability, request({ body: { repositoryId: OTHER } })),
        ).toBe(false);
    });

    it('does not read a source the policy has no key for', () => {
        const ability = memberAbility();
        // `?=<allowed>` used to land in query[''] and satisfy a body-keyed check.
        expect(
            bodyKeyed(
                ability,
                request({
                    query: { '': ALLOWED },
                    body: { repositoryId: OTHER },
                }),
            ),
        ).toBe(false);
        expect(
            bodyKeyed(
                ability,
                request({
                    params: { '': ALLOWED },
                    body: { repositoryId: OTHER },
                }),
            ),
        ).toBe(false);
        expect(
            queryKeyed(
                ability,
                request({
                    body: { '': ALLOWED },
                    query: { repositoryId: OTHER },
                }),
            ),
        ).toBe(false);
    });

    it('refuses a list of ids even when one of them is assigned', () => {
        const ability = memberAbility();
        expect(
            queryKeyed(
                ability,
                request({ query: { repositoryId: [ALLOWED, OTHER] } }),
            ),
        ).toBe(false);
        expect(
            bodyKeyed(
                ability,
                request({ body: { repositoryId: { $ne: null } } }),
            ),
        ).toBe(false);
    });
});
