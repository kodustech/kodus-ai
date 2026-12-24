import { subject as caslSubject } from '@casl/ability';
import { ForbiddenException, Injectable } from '@nestjs/common';
import { PermissionsAbilityFactory } from './permissionsAbility.factory';
import { extractReposFromAbility } from './policy.handlers';
import { IUser } from '@libs/identity/domain/user/interfaces/user.interface';
import {
    Action,
    ResourceType,
} from '@libs/identity/domain/permissions/enums/permissions.enum';
import { STATUS } from '@libs/core/infrastructure/config/types/database/status.type';
import { IAuthorizationService } from '@libs/identity/domain/permissions/contracts/authorization.service.contract';

type AccessRequest = {
    user: Partial<IUser>;
    action: Action;
    resource: ResourceType;
    status?: STATUS[];
};

@Injectable()
export class AuthorizationService implements IAuthorizationService {
    constructor(
        private readonly permissionsAbilityFactory: PermissionsAbilityFactory,
    ) {}

    // One ability per read. Never share permissions across users or requests.
    private async repositoryCheck({
        user,
        action,
        resource,
        status = [STATUS.ACTIVE],
    }: AccessRequest) {
        const organizationId = user?.organization?.uuid;
        if (!user?.uuid || !organizationId || !status.includes(user.status))
            return undefined;
        const ability = await this.permissionsAbilityFactory.createForUser(
            user as IUser,
        );
        return (repoId?: string) => {
            const subject = caslSubject(resource, {
                organizationId,
                ...(repoId ? { repoId } : {}),
            });
            return ability.can(action, subject as any);
        };
    }

    async check(
        params: AccessRequest & { repoIds?: string[] },
    ): Promise<boolean> {
        const allowed = await this.repositoryCheck(params);
        // No repository named, as an absent list or an empty one, asks for
        // the grant that is not tied to a repository. An empty list is what
        // a caller gets when the records it looked up carry no repository,
        // and that must not read as "nothing to check".
        const repoIds: Array<string | undefined> = params.repoIds?.length
            ? params.repoIds
            : [undefined];
        return allowed ? repoIds.every(allowed) : false;
    }

    async filterRepositories<T extends { id: string }>(
        params: AccessRequest,
        repositories: readonly T[],
    ): Promise<T[]> {
        if (!repositories.length) return [];
        const allowed = await this.repositoryCheck(params);
        return allowed ? repositories.filter((repo) => allowed(repo.id)) : [];
    }

    async ensure(params: {
        user: Partial<IUser>;
        action: Action;
        resource: ResourceType;
        repoIds?: string[];
        status?: STATUS[];
    }): Promise<void> {
        const { user, action, resource, repoIds, status } = params;

        const isAllowed = await this.check({
            user,
            action,
            resource,
            repoIds,
            status,
        });

        if (!isAllowed) {
            throw new ForbiddenException(
                `User does not have permission to ${action} on ${resource}${repoIds ? ` for repos: ${repoIds.join(', ')}` : ''}`,
            );
        }
    }

    async getRepositoryScope(params: {
        user: Partial<IUser>;
        action: Action;
        resource: ResourceType;
        status?: STATUS[];
    }): Promise<string[] | null> {
        const { user, action, resource, status = [STATUS.ACTIVE] } = params;

        if (!user || !user.organization?.uuid) {
            return [];
        }

        if (!status.includes(user.status)) {
            return [];
        }

        const ability = await this.permissionsAbilityFactory.createForUser(
            user as IUser,
        );

        const orgLevelSubject = caslSubject(resource, {
            organizationId: user.organization.uuid,
        });

        if (ability.can(action, orgLevelSubject as any)) {
            // User has org-wide access.
            return null;
        }

        // If the org-level check fails, the permission MUST be repo-scoped.
        return extractReposFromAbility(ability, action, resource);
    }
}
