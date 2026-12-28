import { STATUS } from '@libs/core/infrastructure/config/types/database/status.type';
import {
    Action,
    ResourceType,
    Role,
} from '@libs/identity/domain/permissions/enums/permissions.enum';
import { CONNECTION_SCOPED_READS } from '@libs/identity/domain/permissions/policies/role-policies';

import { AuthorizationService } from './authorization.service';
import { PermissionsAbilityFactory } from './permissionsAbility.factory';
import {
    checkPermissions,
    isConnectionScopedReadPolicy,
} from './policy.handlers';

// A member granted only some Git connections reads the Runs and the
// environments of the repositories those connections list, like every other
// read of repository data. Real ability factory and authorization service;
// the grants are a stub.

/** Granted the connection that lists repo-a; repo-b belongs to another connection. */
const connectionAccess = {
    readScopeFor: async () => ({
        kind: 'connections',
        connectionIds: ['conn-a'],
        repositoryIds: ['repo-a'],
        repositoryNames: ['acme/repo-a'],
    }),
} as any;
const everyConnection = { readScopeFor: async () => ({ kind: 'all' }) } as any;
const permissionsService = {
    findOne: async () => ({ permissions: { assignedRepositoryIds: [] } }),
} as any;

const user = (role: Role) =>
    ({
        uuid: 'user-1',
        role,
        status: STATUS.ACTIVE,
        organization: { uuid: 'org-1' },
    }) as any;

const RUNTIME_READS = [
    ResourceType.RuntimeRun,
    ResourceType.RuntimeEnvironment,
];

describe('Runtime reads of a member granted some Git connections', () => {
    const restricted = new AuthorizationService(
        new PermissionsAbilityFactory(permissionsService, connectionAccess),
    );
    const unrestricted = new AuthorizationService(
        new PermissionsAbilityFactory(permissionsService, everyConnection),
    );
    const reads = (
        service: AuthorizationService,
        role: Role,
        resource: ResourceType,
        repoIds: string[],
    ) =>
        service.check({
            user: user(role),
            action: Action.Read,
            resource,
            repoIds,
        });

    describe.each([Role.CONTRIBUTOR, Role.REPO_ADMIN])('%s', (role) => {
        it.each(RUNTIME_READS)(
            'reads %s of a repository of a granted connection, and of no other',
            async (resource) => {
                expect(
                    await reads(restricted, role, resource, ['repo-a']),
                ).toBe(true);
                expect(
                    await reads(restricted, role, resource, ['repo-b']),
                ).toBe(false);
                // An environment of several repositories is read with all of them.
                expect(
                    await reads(restricted, role, resource, [
                        'repo-a',
                        'repo-b',
                    ]),
                ).toBe(false);
            },
        );

        it.each(RUNTIME_READS)(
            'lists %s within the granted repositories',
            async (resource) => {
                const scope = await restricted.getRepositoryScope({
                    user: user(role),
                    action: Action.Read,
                    resource,
                });
                expect(scope).not.toBeNull();
                expect(scope).toContain('repo-a');
                expect(scope).not.toContain('repo-b');
            },
        );

        it.each(RUNTIME_READS)(
            'reads %s of every repository when granted every connection',
            async (resource) => {
                expect(
                    await reads(unrestricted, role, resource, ['repo-b']),
                ).toBe(true);
                expect(
                    await unrestricted.getRepositoryScope({
                        user: user(role),
                        action: Action.Read,
                        resource,
                    }),
                ).toBeNull();
            },
        );
    });

    it.each(RUNTIME_READS)(
        'a route that reads %s is held to members granted every connection unless it narrows the read',
        (resource) => {
            expect(CONNECTION_SCOPED_READS.has(resource)).toBe(true);
            expect(
                isConnectionScopedReadPolicy(
                    checkPermissions({ action: Action.Read, resource }),
                ),
            ).toBe(true);
        },
    );
});
