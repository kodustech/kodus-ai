import { BadRequestException, ConflictException, Inject, Injectable, NotFoundException, Optional } from '@nestjs/common';

import { Action, ResourceType } from '@libs/identity/domain/permissions/enums/permissions.enum';
import type { IUser } from '@libs/identity/domain/user/interfaces/user.interface';
import { AuthorizationService } from '@libs/identity/infrastructure/adapters/services/permissions/authorization.service';
import { AuthoredFilesSchema, type AuthoredFile } from '@libs/runtime/contracts/authored-files';
import { MACHINE_SIZES, machineSizeOf } from '@libs/runtime/contracts/machine-size';
import { resolveRecipeResources } from '@libs/runtime/run/recipe-resources';
import { RUNTIME_RECIPE_MAX_BYTES } from '@libs/runtime/contracts/runtime-commands';
import { parseRecipe, RECIPE_PATH } from '@libs/runtime/protocol/recipe';

import {
    RUNTIME_API_CONFIG,
    RUNTIME_GIT_PORT,
    RUNTIME_ORG_REPOSITORIES,
    type RuntimeGitPort,
    type RuntimeOrgRepositories,
    type GitRecipeSource,
    RUNTIME_PRODUCT_ENVIRONMENT_STORE,
    type ProductEnvironmentStore,
    type RuntimeApiConfig,
    type SubmittedRecipe,
} from '../../domain/ports';
import { parseGitSource, readGitRecipe, resolveGitSource, RecipeSourceError, type GitSourceInput } from '../git-recipe';
import { environmentRepositoryIds, RuntimeEnvironmentMembers } from '../environment-members.service';
import type { RuntimeAuthorization } from '../run-access.service';
import { RuntimeSetupRequester } from '../runtime-setup-requester.service';
import { orgOf, validId } from './environment-view';

export interface UpdateEnvironmentRecipeInput {
    user: Partial<IUser>;
    environmentId: string;
    content?: string;
    gitSource?: GitSourceInput;
    validateOnly?: boolean;
    files?: AuthoredFile[];
    followDefaultBranch?: boolean;
    rebuild?: boolean;
}

export interface UpdateEnvironmentRecipeResult {
    environmentId: string;
    recipe: {
        gitSource?: GitRecipeSource;
        content: string;
        files?: AuthoredFile[];
        followDefaultBranch?: boolean;
        updatedAt: string;
    };
    setupRequested: boolean;
}

/**
 * Cloud and Git use the same schema and resource checks. Validation stops
 * before persistence. Saving requests a setup unless `rebuild: false`.
 */
@Injectable()
export class UpdateEnvironmentRecipeUseCase {
    constructor(
        @Inject(RUNTIME_PRODUCT_ENVIRONMENT_STORE)
        private readonly environments: ProductEnvironmentStore,
        @Inject(AuthorizationService)
        private readonly authorization: RuntimeAuthorization,
        private readonly setups: RuntimeSetupRequester,
        @Optional()
        @Inject(RuntimeEnvironmentMembers)
        private readonly members?: RuntimeEnvironmentMembers,
        @Optional()
        @Inject(RUNTIME_API_CONFIG)
        private readonly config?: Pick<RuntimeApiConfig, 'machineSize' | 'revisionCommands'>,
        @Inject(RUNTIME_GIT_PORT) private readonly git?: RuntimeGitPort,
        @Inject(RUNTIME_ORG_REPOSITORIES) private readonly repositories?: RuntimeOrgRepositories,
    ) {}

    async execute(input: UpdateEnvironmentRecipeInput): Promise<UpdateEnvironmentRecipeResult> {
        const organizationId = orgOf(input.user);
        const env = validId(input.environmentId) ? await this.environments.get(organizationId, input.environmentId) : null;
        if (!env || env.organizationId !== organizationId) throw new NotFoundException('Environment not found');

        const ids = await environmentRepositoryIds(this.members, env);
        const tracked = env.submittedRecipe?.gitSource;
        let requested: GitSourceInput | undefined;
        if (input.gitSource !== undefined && !this.config?.revisionCommands) {
            throw new BadRequestException('Git configuration requires an upgraded Runtime worker.');
        }
        if (input.gitSource !== undefined) {
            try {
                requested = parseGitSource(input.gitSource);
            } catch (error) {
                throw new BadRequestException(error instanceof RecipeSourceError ? error.message : 'Invalid Git configuration.');
            }
        }
        const changingSource = !!requested || !!tracked || !!env.submittedRecipe?.followDefaultBranch || input.followDefaultBranch === true;
        await this.authorization.ensure({
            user: input.user,
            action: changingSource ? Action.Manage : Action.Update,
            resource: ResourceType.RuntimeEnvironment,
            repoIds: [...new Set([...ids, ...(requested ? [requested.repositoryId] : [])])],
        });

        if (input.gitSource && (input.followDefaultBranch !== undefined || input.content !== undefined || input.files !== undefined)) {
            throw new BadRequestException('Choose a single recipe source.');
        }
        if (tracked && !input.gitSource && input.followDefaultBranch !== false) {
            throw new ConflictException('This environment follows Git. Switch to Cloud explicitly to edit the YAML.');
        }
        if (!input.gitSource && env.submittedRecipe?.followDefaultBranch && typeof input.followDefaultBranch !== 'boolean') {
            throw new ConflictException('This environment follows the default branch. Edit .kodus/workspace.yaml there or explicitly set followDefaultBranch to false.');
        }
        let content = input.content;
        let gitSource: GitRecipeSource | undefined;
        let buildFiles = input.files ?? env.submittedRecipe?.files;
        if (requested) {
            if (!this.git || !this.repositories) throw new BadRequestException('Git configuration is unavailable.');
            try {
                gitSource = await resolveGitSource(env, requested, this.repositories);
                const snapshot = await readGitRecipe(this.git, env, gitSource);
                content = snapshot.content;
                buildFiles = snapshot.files ?? buildFiles;
            } catch (error) {
                throw new BadRequestException(error instanceof RecipeSourceError ? error.message : 'Cannot read the Git configuration. Check repository access.');
            }
        }
        if (typeof content !== 'string' || !content.trim()) {
            throw new BadRequestException('Recipe content is required.');
        }
        if (Buffer.byteLength(content, 'utf8') > RUNTIME_RECIPE_MAX_BYTES) {
            throw new BadRequestException(`Recipe exceeds the ${RUNTIME_RECIPE_MAX_BYTES} byte limit.`);
        }

        const parsed = parseRecipe(content);
        if (parsed.ok === false) {
            throw new BadRequestException(`Invalid recipe (${gitSource?.path ?? RECIPE_PATH}): ${parsed.error}`);
        }

        if (this.config?.machineSize) {
            const resources = resolveRecipeResources({
                ...(parsed.recipe.size ? { recipe: parsed.recipe.size } : {}),
                ...(env.machineSize ? { admin: machineSizeOf(env.machineSize) } : {}),
                ceiling: MACHINE_SIZES[this.config.machineSize.maxPreset],
            });
            if (resources.ok === false) {
                throw new BadRequestException(resources.message);
            }
        }

        let files: AuthoredFile[] | undefined;
        // The YAML editor sends only content. An explicit empty array removes the saved bundle.
        if (buildFiles?.length) {
            const checked = AuthoredFilesSchema.safeParse(buildFiles);
            if (!checked.success) throw new BadRequestException(checked.error.issues[0]?.message ?? 'Invalid .kodus/ files');
            files = checked.data;
        }

        const now = new Date().toISOString();
        const actor = input.user.uuid ? `user:${input.user.uuid}` : 'user:unknown';
        const submittedRecipe: SubmittedRecipe = {
            content,
            ...(gitSource ? { gitSource } : {}),
            ...(input.followDefaultBranch === true ? { followDefaultBranch: true } : {}),
            ...(files?.length ? { files } : {}),
            keyId: actor,
            submittedAt: now,
        };

        if (!input.validateOnly) await this.environments.setSubmittedRecipe(organizationId, env.environmentId, submittedRecipe);

        const rebuild = !input.validateOnly && input.rebuild !== false;
        if (rebuild) {
            await this.setups.request({ ...env, submittedRecipe }, input.user);
        }

        return {
            environmentId: env.environmentId,
            recipe: {
                content: submittedRecipe.content,
                ...(gitSource ? { gitSource } : {}),
                ...(submittedRecipe.followDefaultBranch ? { followDefaultBranch: true } : {}),
                ...(submittedRecipe.files?.length ? { files: submittedRecipe.files } : {}),
                updatedAt: now,
            },
            setupRequested: rebuild,
        };
    }
}
