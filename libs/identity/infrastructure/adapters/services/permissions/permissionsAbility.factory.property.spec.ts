import { subject as caslSubject } from '@casl/ability';
import * as fc from 'fast-check';

import { STATUS } from '@libs/core/infrastructure/config/types/database/status.type';
import {
    Action,
    ResourceType,
    Role,
} from '@libs/identity/domain/permissions/enums/permissions.enum';
import { ROLE_POLICIES } from '@libs/identity/domain/permissions/policies/role-policies';
import { AppAbility } from '@libs/identity/domain/permissions/types/permissions.types';
import { IUser } from '@libs/identity/domain/user/interfaces/user.interface';

import { AuthorizationService } from './authorization.service';
import { PermissionsAbilityFactory } from './permissionsAbility.factory';
import { checkPermissions, checkRepoPermissions } from './policy.handlers';

const RUNS = { numRuns: 500 };

const roles = Object.values(Role);
const actions = Object.values(Action);
const resources = Object.values(ResourceType);
const statuses = Object.values(STATUS);

const roleArb = fc.constantFrom(...roles);
const actionArb = fc.constantFrom(...actions);
const resourceArb = fc.constantFrom(...resources);
const repoIdArb = fc.constantFrom('r1', 'r2', 'r3', 'r4', 'global');
const optionalRepoArb = fc.option(repoIdArb, { nil: undefined });
const assignedArb = fc.uniqueArray(fc.constantFrom('r1', 'r2', 'r3', 'r4'), {
    maxLength: 4,
});
const ORG = 'org-a';
const OTHER_ORG = 'org-b';

const userOf = (
    role: unknown,
    org: string | null = ORG,
    status: STATUS = STATUS.ACTIVE,
) =>
    ({
        uuid: 'user-1',
        role,
        status,
        organization: org ? { uuid: org } : undefined,
    }) as unknown as IUser;

const factoryFor = (assigned: string[], connectionRepos?: string[]) =>
    new PermissionsAbilityFactory(
        {
            findOne: async () => ({
                permissions: { assignedRepositoryIds: assigned },
            }),
        } as any,
        connectionRepos
            ? ({
                  readScopeFor: async () => ({
                      kind: 'connections',
                      connectionIds: ['c1'],
                      repositoryIds: connectionRepos,
                      repositoryNames: [],
                  }),
              } as any)
            : undefined,
    );

const check = (
    ability: AppAbility,
    action: Action,
    resource: ResourceType,
    organizationId: string,
    repoId?: string,
) =>
    ability.can(
        action,
        caslSubject(resource, {
            organizationId,
            ...(repoId ? { repoId } : {}),
        }) as any,
    );

const rulesNaming = (role: Role, action: Action, resource: ResourceType) =>
    ROLE_POLICIES[role].filter(
        (rule) =>
            (rule.action === action || rule.action === Action.Manage) &&
            (rule.resource === resource || rule.resource === ResourceType.All),
    );

/** What the declarative role table says, read independently of CASL. */
const declared = (
    role: Role,
    action: Action,
    resource: ResourceType,
    assigned: string[],
    repoId?: string,
) =>
    rulesNaming(role, action, resource).some(
        (rule) =>
            rule.scope === 'org' ||
            (repoId !== undefined && assigned.includes(repoId)),
    );

describe('permissions ability (properties)', () => {
    it('never grants anything on a resource that belongs to another organization', async () => {
        await fc.assert(
            fc.asyncProperty(
                roleArb,
                actionArb,
                resourceArb,
                assignedArb,
                optionalRepoArb,
                async (role, action, resource, assigned, repoId) => {
                    const ability = await factoryFor(assigned).createForUser(
                        userOf(role),
                    );
                    return !check(ability, action, resource, OTHER_ORG, repoId);
                },
            ),
            RUNS,
        );
    });

    it('grants exactly what the role table declares inside the own organization', async () => {
        await fc.assert(
            fc.asyncProperty(
                roleArb,
                actionArb,
                resourceArb,
                assignedArb,
                optionalRepoArb,
                async (role, action, resource, assigned, repoId) => {
                    const ability = await factoryFor(assigned).createForUser(
                        userOf(role),
                    );
                    return (
                        check(ability, action, resource, ORG, repoId) ===
                        declared(role, action, resource, assigned, repoId)
                    );
                },
            ),
            RUNS,
        );
    });

    it('a repo-scoped grant never reaches a repository the user is not assigned to', async () => {
        await fc.assert(
            fc.asyncProperty(
                roleArb.filter((r) => r !== Role.OWNER),
                actionArb,
                resourceArb,
                assignedArb,
                repoIdArb,
                async (role, action, resource, assigned, repoId) => {
                    const matching = rulesNaming(role, action, resource);
                    const repoScopedOnly =
                        matching.length > 0 &&
                        matching.every((rule) => rule.scope === 'repo');
                    fc.pre(
                        repoScopedOnly &&
                            !(assigned as string[]).includes(repoId),
                    );
                    const ability = await factoryFor(assigned).createForUser(
                        userOf(role),
                    );
                    return !check(ability, action, resource, ORG, repoId);
                },
            ),
            { ...RUNS, numRuns: 300, maxSkipsPerRun: 10000 } as any,
        );
    });

    it('assigning more repositories never takes an access away', async () => {
        await fc.assert(
            fc.asyncProperty(
                roleArb,
                actionArb,
                resourceArb,
                assignedArb,
                assignedArb,
                optionalRepoArb,
                async (role, action, resource, fewer, extra, repoId) => {
                    const more = [...new Set([...fewer, ...extra])];
                    const small = await factoryFor(fewer).createForUser(
                        userOf(role),
                    );
                    const big = await factoryFor(more).createForUser(
                        userOf(role),
                    );
                    return (
                        !check(small, action, resource, ORG, repoId) ||
                        check(big, action, resource, ORG, repoId)
                    );
                },
            ),
            RUNS,
        );
    });

    it('a member limited to some Git connections never gains access over an unlimited member of the same role', async () => {
        await fc.assert(
            fc.asyncProperty(
                roleArb,
                actionArb,
                resourceArb,
                assignedArb,
                assignedArb,
                optionalRepoArb,
                async (role, action, resource, assigned, scope, repoId) => {
                    const limited = await factoryFor(
                        assigned,
                        scope,
                    ).createForUser(userOf(role));
                    const unlimited = await factoryFor(assigned).createForUser(
                        userOf(role),
                    );
                    return (
                        !check(limited, action, resource, ORG, repoId) ||
                        check(unlimited, action, resource, ORG, repoId)
                    );
                },
            ),
            RUNS,
        );
    });

    it('the owner keeps every grant whatever Git connections are listed for them', async () => {
        await fc.assert(
            fc.asyncProperty(
                actionArb,
                resourceArb,
                assignedArb,
                optionalRepoArb,
                async (action, resource, assigned, repoId) => {
                    const ability = await factoryFor(
                        assigned,
                        [],
                    ).createForUser(userOf(Role.OWNER));
                    return check(ability, action, resource, ORG, repoId);
                },
            ),
            RUNS,
        );
    });

    it('denies everything when the user has no role or no organization', async () => {
        await fc.assert(
            fc.asyncProperty(
                fc.constantFrom<unknown>(undefined, null, ''),
                roleArb,
                actionArb,
                resourceArb,
                assignedArb,
                async (noRole, role, action, resource, assigned) => {
                    const noRoleAbility = await factoryFor(
                        assigned,
                    ).createForUser(userOf(noRole));
                    const noOrgAbility = await factoryFor(
                        assigned,
                    ).createForUser(userOf(role, null));
                    return (
                        !noRoleAbility.can(action, resource) &&
                        !noOrgAbility.can(action, resource) &&
                        !check(noRoleAbility, action, resource, ORG, 'r1') &&
                        !check(noOrgAbility, action, resource, ORG, 'r1')
                    );
                },
            ),
            RUNS,
        );
    });

    it('denies everything for a role string the system does not define', async () => {
        const defined = new Set<string>(roles);
        await fc.assert(
            fc.asyncProperty(
                fc
                    .string({ minLength: 1 })
                    .filter((s) => !defined.has(s) && !(s in {})),
                actionArb,
                resourceArb,
                assignedArb,
                async (role, action, resource, assigned) => {
                    const ability = await factoryFor(assigned).createForUser(
                        userOf(role),
                    );
                    return (
                        !ability.can(action, resource) &&
                        !check(ability, action, resource, ORG, 'r1')
                    );
                },
            ),
            RUNS,
        );
    });

    it('a role string that names an Object.prototype member is denied instead of throwing', async () => {
        await fc.assert(
            fc.asyncProperty(
                fc.constantFrom('constructor', '__proto__', 'toString'),
                async (role) => {
                    const ability = await factoryFor([]).createForUser(
                        userOf(role),
                    );
                    return !ability.can(Action.Read, ResourceType.Issues);
                },
            ),
            RUNS,
        );
    });
});

describe('policy handlers agree with the ability (properties)', () => {
    const requestFor = (user: IUser, extra: object = {}) =>
        ({ user, params: {}, query: {}, body: {}, ...extra }) as any;

    it('a permission handler passes exactly when the member is active and the ability grants the action', async () => {
        await fc.assert(
            fc.asyncProperty(
                roleArb,
                actionArb,
                resourceArb,
                assignedArb,
                fc.constantFrom(...statuses),
                async (role, action, resource, assigned, status) => {
                    const user = userOf(role, ORG, status);
                    const ability =
                        await factoryFor(assigned).createForUser(user);
                    const passed = await checkPermissions({ action, resource })(
                        ability,
                        requestFor(user),
                    );
                    return (
                        passed ===
                        (status === STATUS.ACTIVE &&
                            rulesNaming(role, action, resource).length > 0)
                    );
                },
            ),
            RUNS,
        );
    });

    it('a repository handler passes exactly when the ability grants that repository', async () => {
        await fc.assert(
            fc.asyncProperty(
                roleArb,
                actionArb,
                resourceArb,
                assignedArb,
                repoIdArb,
                async (role, action, resource, assigned, repoId) => {
                    const user = userOf(role);
                    const ability =
                        await factoryFor(assigned).createForUser(user);
                    const passed = await checkRepoPermissions({
                        action,
                        resource,
                        repo: { key: { params: 'repositoryId' } },
                    })(
                        ability,
                        requestFor(user, { params: { repositoryId: repoId } }),
                    );
                    return (
                        passed ===
                        declared(role, action, resource, assigned, repoId)
                    );
                },
            ),
            RUNS,
        );
    });

    it('the authorization service answers like the role table for one repository, and refuses inactive members', async () => {
        await fc.assert(
            fc.asyncProperty(
                roleArb,
                actionArb,
                resourceArb,
                assignedArb,
                repoIdArb,
                fc.constantFrom(...statuses),
                async (role, action, resource, assigned, repoId, status) => {
                    const service = new AuthorizationService(
                        factoryFor(assigned),
                    );
                    const allowed = await service.check({
                        user: userOf(role, ORG, status),
                        action,
                        resource,
                        repoIds: [repoId],
                    });
                    return (
                        allowed ===
                        (status === STATUS.ACTIVE &&
                            declared(role, action, resource, assigned, repoId))
                    );
                },
            ),
            RUNS,
        );
    });

    it('the repository scope is null only for an org-wide grant, and otherwise lists exactly the repositories that pass', async () => {
        await fc.assert(
            fc.asyncProperty(
                roleArb,
                actionArb,
                resourceArb,
                assignedArb,
                async (role, action, resource, assigned) => {
                    const user = userOf(role);
                    const service = new AuthorizationService(
                        factoryFor(assigned),
                    );
                    const scope = await service.getRepositoryScope({
                        user,
                        action,
                        resource,
                    });
                    const orgWide = declared(role, action, resource, assigned);
                    if (scope === null) return orgWide;
                    if (orgWide) return false;
                    return ['r1', 'r2', 'r3', 'r4', 'global'].every(
                        (id) =>
                            scope.includes(id) ===
                            declared(role, action, resource, assigned, id),
                    );
                },
            ),
            RUNS,
        );
    });

    it('the authorization service lists no repository for an inactive member', async () => {
        await fc.assert(
            fc.asyncProperty(
                roleArb,
                actionArb,
                resourceArb,
                assignedArb,
                fc.constantFrom(...statuses.filter((s) => s !== STATUS.ACTIVE)),
                async (role, action, resource, assigned, status) => {
                    const user = userOf(role, ORG, status);
                    const service = new AuthorizationService(
                        factoryFor(assigned),
                    );
                    const scope = await service.getRepositoryScope({
                        user,
                        action,
                        resource,
                    });
                    const filtered = await service.filterRepositories(
                        { user, action, resource },
                        [{ id: 'r1' }, { id: 'r2' }],
                    );
                    return scope?.length === 0 && filtered.length === 0;
                },
            ),
            RUNS,
        );
    });

    it('a repository handler refuses a request that names an unassigned repository next to an assigned one', async () => {
        await fc.assert(
            fc.asyncProperty(
                fc.constantFrom('query', 'body', 'params'),
                async (where) => {
                    const user = userOf(Role.REPO_ADMIN);
                    const ability = await factoryFor(['r1']).createForUser(
                        user,
                    );
                    const passed = await checkRepoPermissions({
                        action: Action.Update,
                        resource: ResourceType.KodyRules,
                        repo: { key: { [where]: 'repositoryId' } },
                    })(
                        ability,
                        requestFor(user, {
                            [where]: { repositoryId: ['r1', 'r2'] },
                        }),
                    );
                    return passed === false;
                },
            ),
            RUNS,
        );
    });
});
