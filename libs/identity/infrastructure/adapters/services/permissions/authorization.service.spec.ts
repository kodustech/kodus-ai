import { STATUS } from '@libs/core/infrastructure/config/types/database/status.type';
import {
    Action,
    ResourceType,
    Role,
} from '@libs/identity/domain/permissions/enums/permissions.enum';
import type { IUser } from '@libs/identity/domain/user/interfaces/user.interface';
import { AuthorizationService } from './authorization.service';
import { PermissionsAbilityFactory } from './permissionsAbility.factory';

describe('AuthorizationService repository filtering', () => {
    const user = {
        uuid: 'user',
        organization: { uuid: 'org' },
        status: STATUS.ACTIVE,
        role: Role.REPO_ADMIN,
    } as unknown as IUser;
    const request = {
        user,
        resource: ResourceType.CodeReviewSettings,
        action: Action.Read,
    };
    const repositories = Array.from({ length: 5000 }, (_, i) => ({
        id: String(i),
        name: 'repo-' + i,
    }));
    const build = () => {
        const findOne = jest
            .fn()
            .mockResolvedValue({
                permissions: { assignedRepositoryIds: ['9', '10'] },
            });
        const readScopeFor = jest
            .fn()
            .mockResolvedValue({
                kind: 'connections',
                repositoryIds: ['9', '4999'],
            });
        const service = new AuthorizationService(
            new PermissionsAbilityFactory(
                { findOne } as any,
                { readScopeFor } as any,
            ),
        );
        return { service, findOne, readScopeFor };
    };
    it('reads permissions once for 5000 rows and rechecks on the next request', async () => {
        const { service, findOne, readScopeFor } = build();
        expect(await service.filterRepositories(request, repositories)).toEqual(
            [repositories[9], repositories[4999]],
        );
        expect(findOne).toHaveBeenCalledTimes(1);
        expect(readScopeFor).toHaveBeenCalledTimes(1);
        readScopeFor.mockResolvedValue({
            kind: 'connections',
            repositoryIds: ['2'],
        });
        expect(await service.filterRepositories(request, repositories)).toEqual(
            [repositories[2]],
        );
        expect(findOne).toHaveBeenCalledTimes(2);
    });
    it('applies the same assigned-repository and connection intersection as a single check', async () => {
        const { service } = build();
        const write = { ...request, action: Action.Update };
        expect(await service.filterRepositories(write, repositories)).toEqual([
            repositories[9],
        ]);
        expect(await service.check({ ...write, repoIds: ['9', '10'] })).toBe(
            false,
        );
        expect(await service.check({ ...write, repoIds: ['9'] })).toBe(true);
    });
    it('fails closed for missing or inactive users and skips empty lists', async () => {
        const { service, findOne } = build();
        for (const invalid of [
            {},
            { ...user, status: STATUS.REMOVED },
            { ...user, uuid: undefined },
        ]) {
            expect(
                await service.filterRepositories(
                    { ...request, user: invalid },
                    repositories,
                ),
            ).toEqual([]);
        }
        expect(await service.filterRepositories(request, [])).toEqual([]);
        expect(findOne).not.toHaveBeenCalled();
    });
});
