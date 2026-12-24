import { config } from './fixtures';
import { ExecutionContext, ForbiddenException } from '@nestjs/common';

import { STATUS } from '@libs/core/infrastructure/config/types/database/status.type';
import { RUNTIME_RECIPE_MAX_BYTES } from '@libs/runtime/contracts/runtime-commands';
import { CreateRuntimeEnvironmentUseCase } from '../application/use-cases/create-environment.use-case';
import { UpdateEnvironmentRecipeUseCase } from '../application/use-cases/update-environment-recipe.use-case';
import { RuntimeCliOrJwtGuard } from '../infrastructure/runtime-cli-auth.guard';
import { RUNTIME_PRINCIPAL } from '../infrastructure/runtime-reader.guard';

const ORG = '11111111-1111-4111-8111-111111111111';
const TEAM = '22222222-2222-4222-8222-222222222222';
const ENV_ID = '33333333-3333-4333-8333-333333333333';
const KEY_ID = '44444444-4444-4444-8444-444444444444';

describe('UpdateEnvironmentRecipeUseCase + RuntimeCliOrJwtGuard regressions', () => {
    const saved = [{ path: '.kodus/compose.yml', content: 'services: {}\n' }, { path: '.kodus/Dockerfile', content: 'FROM node:24\n' }];
    const replacement = [{ path: '.kodus/local.yml', content: 'services: {}\n' }];
    it.each([
        { change: 'preserves', files: undefined, expected: saved },
        { change: 'replaces', files: replacement, expected: replacement },
        { change: 'clears', files: [], expected: undefined },
    ])('$change the saved build files when editing a recipe', async ({ files, expected }) => {
        const setSubmittedRecipe = jest.fn();
        const request = jest.fn();
        const useCase = new UpdateEnvironmentRecipeUseCase(
            {
                get: async () => ({ environmentId: ENV_ID, organizationId: ORG, repositoryId: 'repo-1', submittedRecipe: { content: 'version: 1\n', files: saved } }),
                setSubmittedRecipe,
            } as any,
            { ensure: async () => undefined } as any,
            { request } as any,
        );
        const content = 'version: 1\n# changed\n';
        const result = await useCase.execute({ user: { uuid: KEY_ID, organization: { uuid: ORG } } as any, environmentId: ENV_ID, content, files });
        const stored = setSubmittedRecipe.mock.calls[0][2];
        expect(stored.files).toEqual(expected);
        expect(stored.content).toBe(content);
        expect(result.recipe.files).toEqual(expected);
        expect(request.mock.calls[0][0].submittedRecipe).toEqual(stored);
    });

    it('requires an explicit source choice to replace a tracked recipe and permits rollback', async () => {
        const record = { environmentId: ENV_ID, organizationId: ORG, repositoryId: 'repo-1', submittedRecipe: { files: saved } };
        const setSubmittedRecipe = jest.fn((_o, _id, value) => { record.submittedRecipe = value; });
        const useCase = new UpdateEnvironmentRecipeUseCase(
            { get: async () => record, setSubmittedRecipe } as any,
            { ensure: async () => undefined } as any,
            { request: jest.fn() } as any,
        );
        const input = { user: { uuid: KEY_ID, organization: { uuid: ORG } } as any, environmentId: ENV_ID, content: 'version: 1\n', rebuild: false };
        await useCase.execute({ ...input, followDefaultBranch: true });
        expect(record.submittedRecipe).toMatchObject({ files: saved, followDefaultBranch: true });
        await expect(useCase.execute(input)).rejects.toThrow(/default branch/);
        expect(setSubmittedRecipe).toHaveBeenCalledTimes(1);
        await useCase.execute({ ...input, followDefaultBranch: false });
        expect(record.submittedRecipe).not.toHaveProperty('followDefaultBranch');
        expect(record.submittedRecipe.files).toEqual(saved);
    });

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

    it('refuses a recipe over the size limit before storing it', async () => {
        const setSubmittedRecipe = jest.fn(async () => undefined);
        const useCase = new UpdateEnvironmentRecipeUseCase(
            { get: async () => ({ environmentId: ENV_ID, organizationId: ORG, repositoryId: 'repo-1', repositoryName: 'acme/app' }), setSubmittedRecipe } as any,
            { ensure: async () => undefined } as any,
            { request: jest.fn() } as any,
            undefined,
            { machineSize: { maxPreset: 'xlarge' } },
        );
        const content = `version: 1\n# ${'x'.repeat(RUNTIME_RECIPE_MAX_BYTES)}\n`;
        await expect(useCase.execute({ user: { uuid: KEY_ID, organization: { uuid: ORG } } as any, environmentId: ENV_ID, content, rebuild: false })).rejects.toThrow(
            `Recipe exceeds the ${RUNTIME_RECIPE_MAX_BYTES} byte limit.`,
        );
        expect(setSubmittedRecipe).not.toHaveBeenCalled();
    });

    it('refuses a new environment whose recipe is over the size limit', async () => {
        const create = jest.fn();
        const request = jest.fn();
        const useCase = new CreateRuntimeEnvironmentUseCase(
            { create } as any,
            { list: async () => ({ teamId: TEAM, repositories: [{ repositoryId: 'repo-1', repositoryName: 'acme/app' }] }) } as any,
            { ensure: async () => undefined } as any,
            { request } as any,
        );
        const content = `version: 1\n# ${'x'.repeat(RUNTIME_RECIPE_MAX_BYTES)}\n`;
        await expect(useCase.execute({ user: { uuid: KEY_ID, organization: { uuid: ORG } } as any, repositories: [{ repositoryId: 'repo-1' }], recipe: { content } } as any)).rejects.toThrow(
            `Recipe exceeds the ${RUNTIME_RECIPE_MAX_BYTES} byte limit.`,
        );
        expect(create).not.toHaveBeenCalled();
        expect(request).not.toHaveBeenCalled();
    });

    const guardFor = (config: Record<string, unknown>) =>
        new RuntimeCliOrJwtGuard({
            validateKey: async () => ({ keyId: KEY_ID, organization: { uuid: ORG }, team: { uuid: TEAM }, config }),
        } as any);
    const ctxFor = (req: any) => ({ switchToHttp: () => ({ getRequest: () => req }) }) as unknown as ExecutionContext;

    it('a team key without capabilities is refused and never becomes an org member', async () => {
        for (const config of [{}, { capabilities: [] as string[], repositoryIds: ['repo-1'] }]) {
            const req: any = { method: 'GET', headers: { 'x-team-key': 'kodus_test_key' } };
            await expect(guardFor(config).canActivate(ctxFor(req))).rejects.toBeInstanceOf(ForbiddenException);
            expect(req.user).toBeUndefined();
            expect(req[RUNTIME_PRINCIPAL]).toBeUndefined();
        }
    });

    it('a team key with env:fix cannot change environment settings or read environments as a synthesized owner', async () => {
        for (const method of ['GET', 'PATCH', 'PUT', 'POST']) {
            const req: any = { method, headers: { authorization: 'Bearer kodus_test_key' } };
            await expect(
                guardFor({ capabilities: ['runs:read', 'env:exec', 'env:fix'], repositoryIds: ['repo-1'] }).canActivate(ctxFor(req)),
            ).rejects.toBeInstanceOf(ForbiddenException);
            expect(req.user).toBeUndefined();
            expect(req[RUNTIME_PRINCIPAL]).toBeUndefined();
        }
        // The session's own principal is untouched: the dashboard user stays a user.
        const jwtReq: any = { method: 'PATCH', headers: {}, user: { uuid: KEY_ID, status: STATUS.ACTIVE, organization: { uuid: ORG } } };
        await expect(guardFor({}).canActivate(ctxFor(jwtReq))).resolves.toBe(true);
        expect(jwtReq[RUNTIME_PRINCIPAL]).toEqual({ kind: 'user', user: jwtReq.user });
    });
});

describe('environment configuration source', () => {
    const gitSource = { repositoryId: 'infra', path: 'env/shop.yaml', branch: 'stable', buildFiles: ['.kodus/compose.yml'] };
    const input = { user: { uuid: KEY_ID, organization: { uuid: ORG } } as any, environmentId: ENV_ID, gitSource };
    const sha = 'c'.repeat(40);
    function setup(revisionCommands = true) {
        const env = { environmentId: ENV_ID, organizationId: ORG, teamId: TEAM, repositoryId: 'shop', repositoryName: 'acme/shop' };
        const setSubmittedRecipe = jest.fn();
        const request = jest.fn();
        const ensure = jest.fn();
        const git = {
            getDefaultBranchHead: jest.fn().mockResolvedValue({ status: 'ok', sha, branch: 'stable' }),
            readFileAtCommit: jest.fn(async ({ path }: { path: string }) => path === gitSource.path ? 'version: 1' : 'services: {}'),
        };
        const list = jest.fn().mockResolvedValue({ teamId: TEAM, repositories: [{ integrationId: 'connection', repositoryId: 'infra', repositoryName: 'acme/infra' }] });
        const useCase = new UpdateEnvironmentRecipeUseCase({ get: async () => env, setSubmittedRecipe } as any, { ensure } as any, { request } as any, undefined, config({ revisionCommands }), git as any, { list });
        return { useCase, request, ensure, git, setSubmittedRecipe, list };
    }
    it('validates and pins all files before saving, without adding the source to the workspace', async () => {
        const w = setup();
        const check = await w.useCase.execute({ ...input, validateOnly: true });
        expect(check.setupRequested).toBe(false);
        expect(w.setSubmittedRecipe).not.toHaveBeenCalled();
        expect(w.request).not.toHaveBeenCalled();
        expect(w.ensure.mock.calls[0][0].repoIds).toEqual(['shop', 'infra']);
        const repo = { organizationId: ORG, teamId: TEAM, integrationId: 'connection', repositoryId: 'infra', repositoryName: 'acme/infra' };
        expect(w.git.getDefaultBranchHead.mock.calls).toEqual([[{ ...repo, branch: 'stable' }]]);
        expect(w.git.readFileAtCommit.mock.calls).toEqual([
            [{ ...repo, path: gitSource.path, sha, maxBytes: RUNTIME_RECIPE_MAX_BYTES }],
            [{ ...repo, path: '.kodus/compose.yml', sha, maxBytes: 16384 }],
        ]);
        await w.useCase.execute(input);
        expect(w.setSubmittedRecipe.mock.calls[0][2]).toEqual({
            content: 'version: 1', gitSource: { ...gitSource, integrationId: 'connection', repositoryName: 'acme/infra' },
            files: [{ path: '.kodus/compose.yml', content: 'services: {}' }], keyId: 'user:' + KEY_ID, submittedAt: expect.any(String),
        });
        expect(w.request.mock.calls[0][0].repositoryId).toBe('shop');
    });

    it('refuses Git saves before writing settings during a worker rollout', async () => {
        const w = setup(false);
        await expect(w.useCase.execute(input)).rejects.toThrow(/^Git configuration requires an upgraded Runtime worker\.$/);
        expect(w.setSubmittedRecipe).not.toHaveBeenCalled();
        expect(w.request).not.toHaveBeenCalled();
    });

    it.each([{ path: '../other.yml' }, { branch: 'refs/pull/4/head' }, { buildFiles: ['../Dockerfile'] }, { repositoryId: 'not-connected' }])('refuses unsafe or disconnected sources before reading Git (%j)', async patch => {
        const w = setup();
        await expect(w.useCase.execute({ ...input, gitSource: { ...gitSource, ...patch } })).rejects.toThrow();
        expect(w.git.getDefaultBranchHead).not.toHaveBeenCalled();
        expect(w.setSubmittedRecipe).not.toHaveBeenCalled();
    });

    it('does not replace Cloud settings when a tracked file or the requested branch cannot be read', async () => {
        const w = setup();
        w.git.readFileAtCommit.mockResolvedValueOnce('version: 1').mockResolvedValueOnce('');
        await expect(w.useCase.execute(input)).rejects.toThrow(/compose.yml/);
        w.git.getDefaultBranchHead.mockResolvedValueOnce({ status: 'ok', sha, branch: 'main' });
        await expect(w.useCase.execute(input)).rejects.toThrow(/branch/);
        w.git.readFileAtCommit.mockResolvedValueOnce('version: 123');
        await expect(w.useCase.execute(input)).rejects.toThrow(/Invalid recipe/);
        expect(w.setSubmittedRecipe).not.toHaveBeenCalled();
        expect(w.request).not.toHaveBeenCalled();
    });
});
