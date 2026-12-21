import { BadRequestException, ConflictException, Inject, Injectable, NotFoundException, Optional } from '@nestjs/common';

import { Action, ResourceType } from '@libs/identity/domain/permissions/enums/permissions.enum';
import type { IUser } from '@libs/identity/domain/user/interfaces/user.interface';
import { AuthorizationService } from '@libs/identity/infrastructure/adapters/services/permissions/authorization.service';
import { AuthoredFilesSchema, type AuthoredFile } from '@libs/runtime/contracts/authored-files';
import { MAX_WORKSPACE_REPOSITORIES, REPOSITORY_ALIAS_PATTERN } from '@libs/runtime/contracts/workspace';
import { RUNTIME_RECIPE_MAX_BYTES } from '@libs/runtime/contracts/runtime-commands';
import { parseRecipe, RECIPE_PATH } from '@libs/runtime/protocol/recipe';

import {
    EnvironmentRepositoryConflictError,
    RUNTIME_ENVIRONMENT_REPOSITORY_STORE,
    RUNTIME_ORG_REPOSITORIES,
    RUNTIME_PRODUCT_ENVIRONMENT_STORE,
    RUNTIME_SETTINGS_STORE,
    type EnvironmentRepositoryStore,
    type ProductEnvironment,
    type ProductEnvironmentStore,
    type RuntimeOrgRepositories,
    type RuntimeSettingsStore,
    type SubmittedRecipe,
} from '../../domain/ports';
import type { RuntimeAuthorization } from '../run-access.service';
import { defaultAliasOf, RuntimeEnvironmentMembers } from '../environment-members.service';
import { ensureEnvironment } from '../environment-provisioning';
import { ensureEnvironmentNameFree } from '../environment-names';
import { InvalidEnvironmentScopeError, parseEnvironmentScope, type EnvironmentScope } from '../../domain/environment-scope';
import { RuntimeSetupRequester } from '../runtime-setup-requester.service';
import { orgOf, validId } from './environment-view';

export interface CreateEnvironmentRepositoryInput {
    repositoryId: string;
    alias?: string;
    triggers?: boolean;
    pairBranches?: boolean;
}

export interface CreateEnvironmentInput {
    user: Partial<IUser>;
    name?: string;
    repositoryId?: unknown;
    repositories?: CreateEnvironmentRepositoryInput[];
    recipe?: { content: string; files?: AuthoredFile[] };
    /** Which PRs of its repository need this environment (environment-scope.ts); absent or null: every PR. */
    scope?: unknown;
}

/**
 * Creates a Runtime environment (standalone with name + one or more repositories +
 * optional recipe stored in Kodus DB) and asks the Runtime to set it up.
 *
 * Legacy calls passing only `{ repositoryId }` keep idempotent `ensureEnvironment`
 * semantics for existing callers (pilot onboarding, older tests).
 */
@Injectable()
export class CreateRuntimeEnvironmentUseCase {
    constructor(
        @Inject(RUNTIME_PRODUCT_ENVIRONMENT_STORE)
        private readonly environments: ProductEnvironmentStore,
        @Inject(RUNTIME_ORG_REPOSITORIES)
        private readonly repositories: RuntimeOrgRepositories,
        @Inject(AuthorizationService)
        private readonly authorization: RuntimeAuthorization,
        private readonly setups: RuntimeSetupRequester,
        // Required by Nest; a use case made without it (the older tests) writes no membership row.
        @Inject(RuntimeEnvironmentMembers)
        private readonly members?: RuntimeEnvironmentMembers,
        // Required by Nest; without it (the older tests) Set up leaves the repository's mode alone.
        @Inject(RUNTIME_SETTINGS_STORE)
        private readonly settings?: RuntimeSettingsStore,
        @Optional()
        @Inject(RUNTIME_ENVIRONMENT_REPOSITORY_STORE)
        private readonly repoStore?: EnvironmentRepositoryStore,
    ) {}

    async execute(input: CreateEnvironmentInput): Promise<ProductEnvironment> {
        const organizationId = orgOf(input.user);
        const { teamId, repositories: orgRepos } = await this.repositories.list(organizationId);
        if (!teamId) throw new NotFoundException('Repository not found');

        const isStandalone =
            input.name !== undefined ||
            (Array.isArray(input.repositories) && input.repositories.length > 0) ||
            input.recipe !== undefined ||
            (input.scope !== undefined && input.scope !== null);
        let scope: EnvironmentScope | null = null;
        try {
            scope = input.scope === undefined ? null : parseEnvironmentScope(input.scope);
        } catch (e) {
            if (e instanceof InvalidEnvironmentScopeError) throw new BadRequestException(e.message);
            throw e;
        }

        if (!isStandalone) {
            if (!validId(input.repositoryId)) throw new BadRequestException('repositoryId is required');
            const repo = orgRepos.find((r) => r.repositoryId === input.repositoryId);
            if (!repo) throw new NotFoundException('Repository not found');
            await this.authorization.ensure({
                user: input.user,
                action: Action.Update,
                resource: ResourceType.CodeReviewSettings,
                repoIds: [repo.repositoryId],
            });
            const { env, created } = await ensureEnvironment(
                { environments: this.environments, members: this.members, settings: this.settings },
                { organizationId, teamId, repositoryId: repo.repositoryId, repositoryName: repo.repositoryName },
            );
            if (!created) return env;
            return this.setups.request(env, input.user);
        }

        const requestedRepos: CreateEnvironmentRepositoryInput[] =
            Array.isArray(input.repositories) && input.repositories.length > 0
                ? input.repositories
                : validId(input.repositoryId)
                  ? [{ repositoryId: input.repositoryId }]
                  : [];

        if (requestedRepos.length === 0) {
            throw new BadRequestException('At least one repository is required.');
        }
        if (requestedRepos.length > MAX_WORKSPACE_REPOSITORIES) {
            throw new BadRequestException(`An environment holds at most ${MAX_WORKSPACE_REPOSITORIES} repositories.`);
        }

        const seenIds = new Set<string>();
        const resolvedRepos: Array<{
            repositoryId: string;
            repositoryName: string;
            alias: string;
            triggers: boolean;
            pairBranches: boolean;
        }> = [];
        const usedAliases = new Set<string>();

        for (const item of requestedRepos) {
            if (!validId(item.repositoryId)) throw new BadRequestException('Each repository must include a valid repositoryId.');
            if (seenIds.has(item.repositoryId)) throw new BadRequestException('Duplicate repositoryId in repositories list.');
            seenIds.add(item.repositoryId);
            const found = orgRepos.find((r) => r.repositoryId === item.repositoryId);
            if (!found) throw new NotFoundException(`Repository ${item.repositoryId} not found`);
            const alias = item.alias?.trim() ? item.alias.trim() : defaultAliasOf(found.repositoryName);
            if (!REPOSITORY_ALIAS_PATTERN.test(alias)) {
                throw new BadRequestException(`Invalid mount folder "${alias}": use lowercase letters, digits, dots, hyphens or underscores.`);
            }
            if (usedAliases.has(alias)) {
                throw new ConflictException(`Two repositories cannot share the same mount folder "${alias}".`);
            }
            usedAliases.add(alias);
            resolvedRepos.push({
                repositoryId: found.repositoryId,
                repositoryName: found.repositoryName,
                alias,
                triggers: item.triggers ?? true,
                pairBranches: item.pairBranches ?? false,
            });
        }

        const trimmedName = input.name?.trim();
        if (input.name !== undefined && (!trimmedName || trimmedName.length > 128)) {
            throw new BadRequestException('Environment name must be between 1 and 128 characters.');
        }

        await this.authorization.ensure({
            user: input.user,
            action: Action.Update,
            resource: ResourceType.CodeReviewSettings,
            repoIds: resolvedRepos.map((r) => r.repositoryId),
        });

        let submittedRecipe: SubmittedRecipe | undefined;
        if (input.recipe?.content !== undefined && input.recipe.content.trim() !== '') {
            if (Buffer.byteLength(input.recipe.content, 'utf8') > RUNTIME_RECIPE_MAX_BYTES) {
                throw new BadRequestException(`Recipe exceeds the ${RUNTIME_RECIPE_MAX_BYTES} byte limit.`);
            }
            const parsed = parseRecipe(input.recipe.content);
            if (parsed.ok === false) {
                throw new BadRequestException(`Invalid recipe (${RECIPE_PATH}): ${parsed.error}`);
            }
            let files: AuthoredFile[] | undefined;
            if (input.recipe.files?.length) {
                const checked = AuthoredFilesSchema.safeParse(input.recipe.files);
                if (!checked.success) throw new BadRequestException(checked.error.issues[0]?.message ?? 'Invalid .kodus/ files');
                files = checked.data;
            }
            submittedRecipe = {
                content: input.recipe.content,
                ...(files?.length ? { files } : {}),
                keyId: input.user.uuid ? `user:${input.user.uuid}` : 'user:create',
                submittedAt: new Date().toISOString(),
            };
        }

        const [primary, ...extras] = resolvedRepos;
        // Several environments of one repository are told apart by name: the new one may not take a sibling's.
        await ensureEnvironmentNameFree(this.environments, { organizationId, repositoryId: primary.repositoryId }, trimmedName || defaultAliasOf(primary.repositoryName));
        const env = await this.environments.create({
            organizationId,
            teamId,
            ...(trimmedName ? { name: trimmedName } : {}),
            repositoryId: primary.repositoryId,
            repositoryName: primary.repositoryName,
            ...(submittedRecipe ? { submittedRecipe } : {}),
            ...(scope ? { scope } : {}),
        });

        // The primary's row carries what was asked of it: a create with triggers false must never start Runs on its PRs.
        await this.members?.ensurePrimary(env, { triggers: primary.triggers, pairBranches: primary.pairBranches });
        if (this.repoStore && extras.length > 0) {
            for (const extra of extras) {
                try {
                    await this.repoStore.add({
                        environmentId: env.environmentId,
                        organizationId,
                        repositoryId: extra.repositoryId,
                        repositoryName: extra.repositoryName,
                        fullName: extra.repositoryName,
                        role: 'member',
                        alias: extra.alias,
                        triggers: extra.triggers,
                        pairBranches: extra.pairBranches,
                    });
                } catch (e) {
                    if (e instanceof EnvironmentRepositoryConflictError) {
                        throw new ConflictException(e.message);
                    }
                    throw e;
                }
            }
        }

        if (this.settings) {
            const existingSettings = await this.settings.listRepositories(organizationId);
            const configured = new Set(existingSettings.map((r) => r.repositoryId));
            for (const r of resolvedRepos) {
                if (!configured.has(r.repositoryId)) {
                    await this.settings.upsertRepository(organizationId, {
                        repositoryId: r.repositoryId,
                        pilot: true,
                        whoCanAsk: 'writers',
                        mode: 'on_request',
                    });
                }
            }
        }

        return this.setups.request(env, input.user);
    }
}
