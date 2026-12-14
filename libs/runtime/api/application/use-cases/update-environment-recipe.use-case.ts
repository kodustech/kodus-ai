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
    RUNTIME_PRODUCT_ENVIRONMENT_STORE,
    type ProductEnvironmentStore,
    type RuntimeApiConfig,
    type SubmittedRecipe,
} from '../../domain/ports';
import { environmentRepositoryIds, RuntimeEnvironmentMembers } from '../environment-members.service';
import type { RuntimeAuthorization } from '../run-access.service';
import { RuntimeSetupRequester } from '../runtime-setup-requester.service';
import { orgOf, validId } from './environment-view';

export interface UpdateEnvironmentRecipeInput {
    user: Partial<IUser>;
    environmentId: string;
    content: string;
    files?: AuthoredFile[];
    followDefaultBranch?: boolean;
    rebuild?: boolean;
}

export interface UpdateEnvironmentRecipeResult {
    environmentId: string;
    recipe: {
        content: string;
        files?: AuthoredFile[];
        followDefaultBranch?: boolean;
        updatedAt: string;
    };
    setupRequested: boolean;
}

/**
 * PUT /runtime/environments/:id/recipe — saves the environment's recipe directly
 * in Kodus DB (validated against the canonical recipe schema) and triggers a
 * setup rebuild unless `rebuild: false`.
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
        private readonly config?: Pick<RuntimeApiConfig, 'machineSize'>,
    ) {}

    async execute(input: UpdateEnvironmentRecipeInput): Promise<UpdateEnvironmentRecipeResult> {
        const organizationId = orgOf(input.user);
        const env = validId(input.environmentId) ? await this.environments.get(organizationId, input.environmentId) : null;
        if (!env || env.organizationId !== organizationId) throw new NotFoundException('Environment not found');

        await this.authorization.ensure({
            user: input.user,
            action: Action.Update,
            resource: ResourceType.RuntimeEnvironment,
            repoIds: await environmentRepositoryIds(this.members, env),
        });

        if (env.submittedRecipe?.followDefaultBranch && typeof input.followDefaultBranch !== 'boolean') {
            throw new ConflictException('This environment follows the default branch. Edit .kodus/workspace.yaml there or explicitly set followDefaultBranch to false.');
        }
        if (typeof input.content !== 'string' || !input.content.trim()) {
            throw new BadRequestException('Recipe content is required.');
        }
        if (Buffer.byteLength(input.content, 'utf8') > RUNTIME_RECIPE_MAX_BYTES) {
            throw new BadRequestException(`Recipe exceeds the ${RUNTIME_RECIPE_MAX_BYTES} byte limit.`);
        }

        const parsed = parseRecipe(input.content);
        if (parsed.ok === false) {
            throw new BadRequestException(`Invalid recipe (${RECIPE_PATH}): ${parsed.error}`);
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
        const buildFiles = input.files ?? env.submittedRecipe?.files;
        if (buildFiles?.length) {
            const checked = AuthoredFilesSchema.safeParse(buildFiles);
            if (!checked.success) throw new BadRequestException(checked.error.issues[0]?.message ?? 'Invalid .kodus/ files');
            files = checked.data;
        }

        const now = new Date().toISOString();
        const actor = input.user.uuid ? `user:${input.user.uuid}` : 'user:unknown';
        const submittedRecipe: SubmittedRecipe = {
            content: input.content,
            ...(input.followDefaultBranch === true ? { followDefaultBranch: true } : {}),
            ...(files?.length ? { files } : {}),
            keyId: actor,
            submittedAt: now,
        };

        await this.environments.setSubmittedRecipe(organizationId, env.environmentId, submittedRecipe);

        const rebuild = input.rebuild !== false;
        if (rebuild) {
            await this.setups.request({ ...env, submittedRecipe }, input.user);
        }

        return {
            environmentId: env.environmentId,
            recipe: {
                content: submittedRecipe.content,
                ...(submittedRecipe.followDefaultBranch ? { followDefaultBranch: true } : {}),
                ...(submittedRecipe.files?.length ? { files: submittedRecipe.files } : {}),
                updatedAt: now,
            },
            setupRequested: rebuild,
        };
    }
}
