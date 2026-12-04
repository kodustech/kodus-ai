import { ExecutionContext } from '@nestjs/common';

import { STATUS } from '@libs/core/infrastructure/config/types/database/status.type';
import { Action, ResourceType } from '@libs/identity/domain/permissions/enums/permissions.enum';
import { checkPermissions } from '@libs/identity/infrastructure/adapters/services/permissions/policy.handlers';
import { UpdateEnvironmentRecipeUseCase } from '../application/use-cases/update-environment-recipe.use-case';
import { RuntimeCliOrJwtGuard } from '../infrastructure/runtime-cli-auth.guard';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ORG = '11111111-1111-4111-8111-111111111111';
const TEAM = '22222222-2222-4222-8222-222222222222';
const ENV_ID = '33333333-3333-4333-8333-333333333333';
const KEY_ID = '44444444-4444-4444-8444-444444444444';

describe('UpdateEnvironmentRecipeUseCase + RuntimeCliOrJwtGuard regressions', () => {
    it('updates a DB recipe when machineSize config ceiling is configured', async () => {
        const setSubmittedRecipe = jest.fn(async () => undefined);
        const requestSetup = jest.fn(async () => undefined);
        const useCase = new UpdateEnvironmentRecipeUseCase(
            {
                get: async () => ({
                    environmentId: ENV_ID,
                    organizationId: ORG,
                    repositoryId: 'repo-1',
                    repositoryName: 'acme/app',
                    machineSize: 'small',
                }),
                setSubmittedRecipe,
            } as any,
            { ensure: async () => undefined } as any,
            { request: requestSetup } as any,
            undefined,
            { machineSize: { maxPreset: 'xlarge' } },
        );

        const res = await useCase.execute({
            user: { uuid: KEY_ID, organization: { uuid: ORG } } as any,
            environmentId: ENV_ID,
            content: 'version: 1\n# qa-updated\n',
            rebuild: false,
        });

        expect(res.environmentId).toBe(ENV_ID);
        expect(res.recipe.content).toContain('# qa-updated');
        expect(res.setupRequested).toBe(false);
        expect(setSubmittedRecipe).toHaveBeenCalledTimes(1);
        expect(requestSetup).not.toHaveBeenCalled();
    });

    it('binds a valid Postgres UUID on request.user.uuid for team CLI keys', async () => {
        const guard = new RuntimeCliOrJwtGuard({
            validateKey: async () => ({
                keyId: KEY_ID,
                organization: { uuid: ORG },
                team: { uuid: TEAM },
                config: { capabilities: ['env:fix'] },
            }),
        } as any);

        const req: any = {
            method: 'GET',
            headers: { 'x-team-key': 'kodus_test_key' },
        };
        const ctx = {
            switchToHttp: () => ({ getRequest: () => req }),
        } as unknown as ExecutionContext;

        await expect(guard.canActivate(ctx)).resolves.toBe(true);
        expect(req.user.uuid).toBe(KEY_ID);
        expect(UUID_RE.test(req.user.uuid)).toBe(true);
        expect(req.user.status).toBe(STATUS.ACTIVE);

        const policy = checkPermissions({
            action: Action.Read,
            resource: ResourceType.RuntimeEnvironment,
        });
        expect(policy({ can: () => true } as any, req)).toBe(true);
    });
});
