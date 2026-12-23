import { STATUS } from '@libs/core/infrastructure/config/types/database/status.type';
import {
    Action,
    ResourceType,
    Role,
} from '@libs/identity/domain/permissions/enums/permissions.enum';

import { AuthorizationService } from './authorization.service';
import { PermissionsAbilityFactory } from './permissionsAbility.factory';

/**
 * A check names the repositories it is about. A caller that found no
 * repository on the records it looked up sends an empty list; that asks for
 * the grant that is not tied to a repository, the same as sending none.
 */
const ASSIGNED = 'repo-assigned';

function serviceFor(role: Role) {
    const factory = new PermissionsAbilityFactory({
        findOne: async () => ({
            permissions: { assignedRepositoryIds: [ASSIGNED] },
        }),
    } as any);
    const user = {
        uuid: `u-${role}`,
        role,
        status: STATUS.ACTIVE,
        organization: { uuid: 'org-1' },
    } as any;
    const check = (
        action: Action,
        resource: ResourceType,
        repoIds?: string[],
    ) =>
        new AuthorizationService(factory).check({
            user,
            action,
            resource,
            repoIds,
        });
    return { check };
}

const SCOPED: Array<[Action, ResourceType]> = [
    [Action.Update, ResourceType.KodyRules],
    [Action.Create, ResourceType.KodyRules],
    [Action.Delete, ResourceType.KodyRules],
    [Action.Update, ResourceType.CodeReviewSettings],
    [Action.Create, ResourceType.CodeReviewSettings],
];

describe('AuthorizationService › a check that names no repository', () => {
    it.each(SCOPED)(
        'refuses a repository admin %s on %s with an empty list, as with none',
        async (action, resource) => {
            const { check } = serviceFor(Role.REPO_ADMIN);

            expect(await check(action, resource, undefined)).toBe(false);
            expect(await check(action, resource, [])).toBe(false);
        },
    );

    it.each(SCOPED)(
        'still lets a repository admin %s on %s of the repository assigned to them',
        async (action, resource) => {
            const { check } = serviceFor(Role.REPO_ADMIN);

            expect(await check(action, resource, [ASSIGNED])).toBe(true);
            expect(await check(action, resource, ['repo-other'])).toBe(false);
            expect(await check(action, resource, ['global'])).toBe(false);
        },
    );

    it('refuses a contributor, who holds no grant to update rules, with an empty list', async () => {
        const { check } = serviceFor(Role.CONTRIBUTOR);

        expect(await check(Action.Update, ResourceType.KodyRules, [])).toBe(
            false,
        );
    });

    it.each(SCOPED)(
        'lets an owner %s on %s either way',
        async (action, resource) => {
            const { check } = serviceFor(Role.OWNER);

            expect(await check(action, resource, undefined)).toBe(true);
            expect(await check(action, resource, [])).toBe(true);
        },
    );
});
