import 'reflect-metadata';

import { ParametersKey } from '@libs/core/domain/enums';
import { STATUS } from '@libs/core/infrastructure/config/types/database/status.type';
import { Role } from '@libs/identity/domain/permissions/enums/permissions.enum';
import type { IUser } from '@libs/identity/domain/user/interfaces/user.interface';
import { PermissionsAbilityFactory } from '@libs/identity/infrastructure/adapters/services/permissions/permissionsAbility.factory';

import { ParametersController } from '../parameters.controller';

/**
 * A team parameter and the centralized config belong to the workspace. A
 * member whose grant on the code review settings is limited to the
 * repositories assigned to them edits those repositories, not the workspace.
 */
const ASSIGNED_REPO = 'repo-assigned';

async function abilityFor(role: Role) {
    const factory = new PermissionsAbilityFactory({
        findOne: async () => ({
            permissions: { assignedRepositoryIds: [ASSIGNED_REPO] },
        }),
    } as any);
    return factory.createForUser(
        {
            uuid: `u-${role}`,
            role,
            organization: { uuid: 'org-1' },
        } as unknown as IUser,
        [ASSIGNED_REPO],
    );
}

type Route =
    'createOrUpdate' | 'syncCentralizedConfig' | 'initializeCentralizedConfig';

async function allowed(
    route: Route,
    role: Role,
    body: Record<string, unknown>,
    status: STATUS = STATUS.ACTIVE,
): Promise<boolean> {
    const handlers = Reflect.getMetadata(
        'check_policy',
        ParametersController.prototype[route],
    ) as Array<(ability: unknown, request: unknown) => boolean>;
    const ability = await abilityFor(role);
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

const parameter = (key: unknown, extra: Record<string, unknown> = {}) => ({
    key,
    configValue: 'any',
    organizationAndTeamData: { teamId: 'team-1' },
    ...extra,
});

const WORKSPACE_KEYS = Object.values(ParametersKey).filter(
    (key) =>
        key !== ParametersKey.CODE_REVIEW_CONFIG &&
        key !== ParametersKey.ISSUE_CREATION_CONFIG,
);

describe('ParametersController › who may write a team parameter', () => {
    it.each(WORKSPACE_KEYS)(
        'keeps a repository admin from writing %s',
        async (key) => {
            expect(
                await allowed(
                    'createOrUpdate',
                    Role.REPO_ADMIN,
                    parameter(key),
                ),
            ).toBe(false);
        },
    );

    it.each(WORKSPACE_KEYS)('lets an owner write %s', async (key) => {
        expect(
            await allowed('createOrUpdate', Role.OWNER, parameter(key)),
        ).toBe(true);
    });

    it('is not moved by a repository named in the request', async () => {
        for (const extra of [
            { repositoryId: ASSIGNED_REPO },
            { repoId: ASSIGNED_REPO },
            {
                organizationAndTeamData: {
                    teamId: 'team-1',
                    repositoryId: ASSIGNED_REPO,
                },
            },
        ]) {
            expect(
                await allowed(
                    'createOrUpdate',
                    Role.REPO_ADMIN,
                    parameter(ParametersKey.CENTRALIZED_CONFIG, extra),
                ),
            ).toBe(false);
        }
    });

    it.each([
        ['no key', undefined],
        ['a list of keys', [ParametersKey.CODE_REVIEW_CONFIG]],
        ['an object', { key: ParametersKey.CODE_REVIEW_CONFIG }],
        ['a key that does not exist', 'not_a_parameter'],
    ])('refuses a repository admin sending %s', async (_what, key) => {
        expect(
            await allowed('createOrUpdate', Role.REPO_ADMIN, parameter(key)),
        ).toBe(false);
    });

    it('still takes the code review config to its use case, which authorizes each repository', async () => {
        expect(
            await allowed(
                'createOrUpdate',
                Role.REPO_ADMIN,
                parameter(ParametersKey.CODE_REVIEW_CONFIG),
            ),
        ).toBe(true);
    });

    it('lets a repository admin write the issue creation config, an issues setting they hold', async () => {
        expect(
            await allowed(
                'createOrUpdate',
                Role.REPO_ADMIN,
                parameter(ParametersKey.ISSUE_CREATION_CONFIG),
            ),
        ).toBe(true);
    });

    it.each([Role.CONTRIBUTOR, Role.BILLING_MANAGER])(
        'refuses a %s every key',
        async (role) => {
            for (const key of Object.values(ParametersKey)) {
                expect(
                    await allowed('createOrUpdate', role, parameter(key)),
                ).toBe(false);
            }
        },
    );

    it('refuses an owner who is not active', async () => {
        expect(
            await allowed(
                'createOrUpdate',
                Role.OWNER,
                parameter(ParametersKey.LANGUAGE_CONFIG),
                STATUS.PENDING,
            ),
        ).toBe(false);
    });
});

describe('ParametersController › who may start or sync the centralized config', () => {
    const init = {
        teamId: 'team-1',
        repository: { id: ASSIGNED_REPO, name: 'org/assigned' },
        syncOption: 'manual',
    };

    it('keeps a repository admin from starting it, even on the repository assigned to them', async () => {
        expect(
            await allowed('initializeCentralizedConfig', Role.REPO_ADMIN, init),
        ).toBe(false);
        expect(
            await allowed('initializeCentralizedConfig', Role.REPO_ADMIN, {
                ...init,
                repositoryId: ASSIGNED_REPO,
            }),
        ).toBe(false);
    });

    it('keeps a repository admin from syncing it', async () => {
        expect(
            await allowed('syncCentralizedConfig', Role.REPO_ADMIN, {
                teamId: 'team-1',
            }),
        ).toBe(false);
    });

    it('lets an owner start and sync it', async () => {
        expect(
            await allowed('initializeCentralizedConfig', Role.OWNER, init),
        ).toBe(true);
        expect(
            await allowed('syncCentralizedConfig', Role.OWNER, {
                teamId: 'team-1',
            }),
        ).toBe(true);
    });
});
