import 'reflect-metadata';

import { STATUS } from '@libs/core/infrastructure/config/types/database/status.type';
import { Role } from '@libs/identity/domain/permissions/enums/permissions.enum';
import type { IUser } from '@libs/identity/domain/user/interfaces/user.interface';
import { PermissionsAbilityFactory } from '@libs/identity/infrastructure/adapters/services/permissions/permissionsAbility.factory';

import { KodyRulesController } from '../kodyRules.controller';

/**
 * The repositories global rules are imported from, and the resync of those
 * rules, change what every repository of the workspace is reviewed against.
 * A member whose grant on Kody Rules is limited to the repositories assigned
 * to them edits the rules of those repositories, not the workspace's.
 */
const ASSIGNED_REPO = 'repo-assigned';

type Route = 'setGlobalSourceRepositories' | 'resyncGlobalRules';

async function allowed(
    route: Route,
    role: Role,
    body: Record<string, unknown>,
    status: STATUS = STATUS.ACTIVE,
): Promise<boolean> {
    const factory = new PermissionsAbilityFactory({
        findOne: async () => ({
            permissions: { assignedRepositoryIds: [ASSIGNED_REPO] },
        }),
    } as any);
    const ability = await factory.createForUser(
        {
            uuid: `u-${role}`,
            role,
            organization: { uuid: 'org-1' },
        } as unknown as IUser,
        [ASSIGNED_REPO],
    );
    const handlers = Reflect.getMetadata(
        'check_policy',
        KodyRulesController.prototype[route],
    ) as Array<(ability: unknown, request: unknown) => boolean>;
    const request = {
        user: {
            uuid: `u-${role}`,
            role,
            status,
            organization: { uuid: 'org-1' },
        },
        params: {},
        query: {},
        body,
    };
    return handlers.every((handler) => handler(ability, request));
}

const BODIES: Array<[Route, string, Record<string, unknown>]> = [
    [
        'setGlobalSourceRepositories',
        'an empty selection',
        { teamId: 'team-1', repositories: [] },
    ],
    [
        'setGlobalSourceRepositories',
        'the repository assigned to them',
        {
            teamId: 'team-1',
            repositories: [{ id: ASSIGNED_REPO, name: 'assigned' }],
        },
    ],
    [
        'setGlobalSourceRepositories',
        'the repository assigned to them, also named as the request repository',
        {
            teamId: 'team-1',
            repositoryId: ASSIGNED_REPO,
            repositories: [{ id: ASSIGNED_REPO, name: 'assigned' }],
        },
    ],
    ['resyncGlobalRules', 'a team', { teamId: 'team-1' }],
    [
        'resyncGlobalRules',
        'a team and the repository assigned to them',
        { teamId: 'team-1', repositoryId: ASSIGNED_REPO },
    ],
];

describe('KodyRulesController › who may change the sources of global rules', () => {
    it.each(BODIES)(
        'keeps a repository admin from %s with %s',
        async (route, _what, body) => {
            expect(await allowed(route, Role.REPO_ADMIN, body)).toBe(false);
        },
    );

    it.each(BODIES)(
        'lets an owner call %s with %s',
        async (route, _what, body) => {
            expect(await allowed(route, Role.OWNER, body)).toBe(true);
        },
    );

    it.each([Role.CONTRIBUTOR, Role.BILLING_MANAGER])(
        'refuses a %s',
        async (role) => {
            for (const [route, , body] of BODIES) {
                expect(await allowed(route, role, body)).toBe(false);
            }
        },
    );

    it('refuses an owner who is not active', async () => {
        for (const [route, , body] of BODIES) {
            expect(await allowed(route, Role.OWNER, body, STATUS.PENDING)).toBe(
                false,
            );
        }
    });
});
