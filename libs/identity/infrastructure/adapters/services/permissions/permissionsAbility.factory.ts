import { AbilityBuilder, createMongoAbility, Subject } from '@casl/ability';
import {
    IPermissionsService,
    PERMISSIONS_SERVICE_TOKEN,
} from '@libs/identity/domain/permissions/contracts/permissions.service.contract';
import {
    Action,
    ResourceType,
    Role,
} from '@libs/identity/domain/permissions/enums/permissions.enum';
import {
    CONNECTION_SCOPED_READS,
    ROLE_POLICIES,
} from '@libs/identity/domain/permissions/policies/role-policies';
import { AppAbility } from '@libs/identity/domain/permissions/types/permissions.types';
import { IUser } from '@libs/identity/domain/user/interfaces/user.interface';
import { Inject, Injectable } from '@nestjs/common';

import {
    ConnectionAccessService,
    ConnectionReadScope,
} from './connection-access.service';

@Injectable()
export class PermissionsAbilityFactory {
    constructor(
        @Inject(PERMISSIONS_SERVICE_TOKEN)
        private readonly permissionsService: IPermissionsService,
        // Always injected by Nest. Only the RBAC manifest builds abilities
        // without a database, constructing this by hand without it: reads
        // then stay as the role defines them.
        private readonly connectionAccessService?: ConnectionAccessService,
    ) {}

    /** Whether the user reads only some Git connections of the organization. */
    async isConnectionRestricted(user: IUser): Promise<boolean> {
        if (user?.role === Role.OWNER || !this.connectionAccessService) {
            return false;
        }
        const scope = await this.connectionAccessService.readScopeFor(user);
        return scope.kind === 'connections';
    }

    async createForUser(
        user: IUser,
        repositoryIds?: string[],
    ): Promise<AppAbility> {
        const { can, cannot, build } = new AbilityBuilder(createMongoAbility);

        const userRole = user.role;
        const userOrganizationId = user.organization?.uuid;

        if (!userRole || !userOrganizationId) {
            cannot(Action.Manage, ResourceType.All);

            return build() as AppAbility;
        }

        let assignedRepoUuids: string[] = [];
        if (repositoryIds) {
            assignedRepoUuids = repositoryIds;
        } else {
            const permissionsEntity = await this.permissionsService.findOne({
                user: { uuid: user.uuid },
            });
            assignedRepoUuids =
                permissionsEntity?.permissions?.assignedRepositoryIds || [];
        }

        const connectionScope: ConnectionReadScope =
            userRole === Role.OWNER || !this.connectionAccessService
                ? { kind: 'all' }
                : await this.connectionAccessService.readScopeFor(user);

        if (connectionScope.kind === 'connections') {
            const reachable = new Set(connectionScope.repositoryIds);
            assignedRepoUuids = assignedRepoUuids.filter((id) =>
                reachable.has(String(id)),
            );
        }

        const canInOrg = <S extends Subject, C>(
            action: Action,
            subject: S,
            conditions?: C,
        ) => {
            const finalConditions = {
                ...conditions,
                organizationId: userOrganizationId,
            };
            can(action, subject, finalConditions);
        };

        const canInRepo = <S extends Subject, C>(
            action: Action,
            subject: S,
            conditions?: C,
            global?: boolean,
        ) => {
            const repos = [...assignedRepoUuids];
            if (global) repos.push('global');

            const finalConditions = {
                ...conditions,
                organizationId: userOrganizationId,
                repoId: {
                    $in: repos,
                },
            };

            // CASL types the conditions of a string subject against no model
            // (`MongoQuery<never>`), so a field operator like `$in` does not
            // type-check; at check time they match the resource's own fields.
            can(action, subject, finalConditions as Parameters<typeof can>[2]);
        };

        // Roles and their grants are defined declaratively in ROLE_POLICIES
        // (framework-free, shared with the frontend) so there is a single
        // source of truth. Here we just translate each rule into a CASL grant.
        // Own keys only: a role string such as "constructor" is not a role.
        const policy = Object.hasOwn(ROLE_POLICIES, userRole)
            ? ROLE_POLICIES[userRole]
            : undefined;

        if (!policy) {
            cannot(Action.Manage, ResourceType.All);
        } else {
            for (const rule of policy) {
                if (rule.scope === 'repo') {
                    canInRepo(rule.action, rule.resource, {}, rule.global);
                } else if (
                    connectionScope.kind === 'connections' &&
                    rule.action === Action.Read &&
                    CONNECTION_SCOPED_READS.has(rule.resource)
                ) {
                    // Read only what the granted connections list, plus the
                    // workspace defaults.
                    can(rule.action, rule.resource, {
                        organizationId: userOrganizationId,
                        repoId: {
                            $in: [...connectionScope.repositoryIds, 'global'],
                        },
                    });
                } else {
                    canInOrg(rule.action, rule.resource);
                }
            }
        }

        return build() as AppAbility;
    }
}
