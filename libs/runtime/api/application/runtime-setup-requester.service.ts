import { ENVIRONMENT_CONFIGURATION_STORE, bakeBindings, type EnvironmentConfigurationStore } from '../domain/environment-configuration';
import type { BakeBindings } from '@libs/runtime/contracts/environment-bindings';
import { traceparentFor } from '@libs/runtime/telemetry/runtime-telemetry';
import { HttpException, Inject, Injectable, Optional } from '@nestjs/common';

import { createLogger } from '@libs/core/log/logger';

import {
    IOutboxMessageRepository,
    OUTBOX_MESSAGE_REPOSITORY_TOKEN,
} from '@libs/core/workflow/domain/contracts/outbox-message.repository.contract';
import type { IUser } from '@libs/identity/domain/user/interfaces/user.interface';

import { describeMachineSize, machineSizeOf, MACHINE_SIZES } from '@libs/runtime/contracts/machine-size';
import { sizeServed } from '../domain/machine-size-plan';
import { RuntimeMachineCapacity } from './runtime-machine-capacity.service';

import { parseRecipe } from '@libs/runtime/protocol/recipe';
import { resolveRecipeResources } from '@libs/runtime/run/recipe-resources';
import { setupBudgetLimits } from '../domain/budget';
import { effectivePoolSize } from '../domain/pool';
import { RuntimePoolController } from './pool-controller.service';
import {
    RUNTIME_RECIPE_MAX_BYTES,
    RUNTIME_RECIPE_PATH,
    RUNTIME_RECIPE_PATHS,
    RuntimeCommandName,
    runtimeCommandOutboxMessage,
    type RuntimeEnvironmentSetupRequested,
    type SetupRequestBlockerKind,
} from '@libs/runtime/contracts/runtime-commands';
import {
    RUNTIME_API_CONFIG,
    RUNTIME_CLOCK,
    RUNTIME_GIT_PORT,
    RUNTIME_ORG_REPOSITORIES,
    type RuntimeOrgRepositories,
    RUNTIME_PRODUCT_ENVIRONMENT_STORE,
    RUNTIME_REPO_TOKEN_ISSUER,
    type Clock,
    type RuntimeApiConfig,
    type ProductEnvironment,
    type ProductEnvironmentStore,
    type RuntimeGitPort,
    type RuntimeRepoTokenIssuer,
} from '../domain/ports';
import { RUN_TOKEN_DEFAULT_TTL_SECONDS, signSetupToken } from '../domain/run-token';
import { RepositoryFullNameSchema } from '@libs/runtime/contracts/workspace';
import { RuntimeEnvironmentMembers } from './environment-members.service';
import { readBuildInputsDigest } from './build-inputs.reader';
import { readComposeServices } from './compose-services.reader';
import { readGitRecipe, resolveGitSource, RecipeSourceError } from './git-recipe';
import { inferRecipeAtCommit } from './recipe-inference.reader';
import { sealForRuntime } from './secret-sealer';

type Resolved = Pick<RuntimeEnvironmentSetupRequested,
    | 'ref' | 'repoToken' | 'llmToken' | 'recipe' | 'blocker' | 'repositoryFullName'
    | 'machineSize' | 'workspace' | 'buildInputsDigest' | 'services'
>;

const blocked = (kind: SetupRequestBlockerKind, message: string, extra: Resolved = {}): Resolved => ({
    ...extra,
    blocker: { kind, message: message.slice(0, 500) },
});

/**
 * Which recipe file broke which rule. The parser's reason is the repository's
 * own file read back, never a secret (a value that looks like one is named,
 * not quoted). A refused shared recipe is often Runo's developer-VM recipe:
 * the Runtime-only file is read first, so it is the way out.
 */
const invalidRecipeMessage = (path: string, error: string): string => {
    const reason = error.replace(/^recipe:\s*/, '');
    const runtimeOnly = RUNTIME_RECIPE_PATHS[0];
    return path === runtimeOnly
        ? `${path} is invalid: ${reason}.`
        : `${path} is invalid: ${reason}. Correct it, or put a recipe for Kody Runtime in ${runtimeOnly}, which the Runtime reads first.`;
};

/** Product-authored message of an HttpException; anything else stays generic (it may carry request details). */
const safeMessage = (e: unknown, fallback: string) => (e instanceof HttpException ? e.message : fallback);

/**
 * Builds `runtime.environment.setup_requested` the way "Run again" builds a
 * Run: the product reads the default-branch head and the recipe at that
 * commit from the Git API (ADR-057), mints the one-repo download token
 * (ADR-002) and writes the outbox row. What it cannot resolve travels as a
 * typed blocker the worker records; the worker never picks a commit itself.
 */
@Injectable()
export class RuntimeSetupRequester {
    private readonly logger = createLogger(RuntimeSetupRequester.name);

    constructor(
        @Inject(RUNTIME_PRODUCT_ENVIRONMENT_STORE)
        private readonly environments: ProductEnvironmentStore,
        @Inject(RUNTIME_GIT_PORT)
        private readonly git: RuntimeGitPort,
        @Inject(RUNTIME_REPO_TOKEN_ISSUER)
        private readonly repoTokens: RuntimeRepoTokenIssuer,
        @Inject(OUTBOX_MESSAGE_REPOSITORY_TOKEN)
        private readonly outbox: Pick<IOutboxMessageRepository, 'create'>,
        @Inject(RUNTIME_CLOCK)
        private readonly now: Clock,
        @Inject(RUNTIME_API_CONFIG)
        private readonly config: RuntimeApiConfig,
        @Optional()
        private readonly pool?: RuntimePoolController,
        // Required by Nest; a requester made without it (the older tests) sets up the primary alone.
        @Inject(RuntimeEnvironmentMembers)
        private readonly members?: RuntimeEnvironmentMembers,
        @Inject(ENVIRONMENT_CONFIGURATION_STORE) private readonly configuration?: EnvironmentConfigurationStore,
        @Inject(RUNTIME_ORG_REPOSITORIES) private readonly repositories?: RuntimeOrgRepositories,
        // What the org's hosts grant one machine, and the size of an environment with none chosen; without it (the
        // older tests) an unset size asks none and only the plan bounds a chosen one.
        @Optional() private readonly capacity?: RuntimeMachineCapacity,
    ) {}

    /**
     * `opts.key`: the command key chosen by whoever asks (the fleet, for an environment template build); the tokens
     * are sealed to it. `opts.boundKey`: `template:<org>/<env>`, the setup then runs only on that template's host.
     */
    async request(env: ProductEnvironment, user: Partial<IUser>, opts: { key?: string; boundKey?: string } = {}): Promise<ProductEnvironment> {
        const at = this.now();
        const bindings = await this.configuration?.list(env);
        const configuration = bindings?.setupRevision ? bakeBindings(bindings.variables, bindings.setupRevision) : undefined;
        const message = await this.command(env, user, opts, at, configuration);
        await this.outbox.create(message);
        const requestedAt = at.toISOString();
        // A template build is not the environment's own setup: its product state stays as it is.
        if (opts.boundKey) return env;
        await this.environments.markSetupRequested(env.organizationId, env.environmentId, at);
        return { ...env, state: 'setup_requested', setupRequestedAt: requestedAt, updatedAt: requestedAt };
    }

    async command(env: ProductEnvironment, user: Partial<IUser>, opts: { key?: string; boundKey?: string }, at: Date, configuration?: BakeBindings) {
        const requestedAt = at.toISOString();
        const key = opts.key ?? `${env.environmentId}:${requestedAt}`;
        const resolved = await this.resolve(env, key);
        return runtimeCommandOutboxMessage(
                RuntimeCommandName.EnvironmentSetupRequested,
                {
                    environmentId: env.environmentId,
                    organizationId: env.organizationId,
                    teamId: env.teamId,
                    repositoryId: env.repositoryId,
                    repositoryName: env.repositoryName,
                    requestedBy: { userId: user.uuid!, ...(user.email ? { email: user.email } : {}) },
                    requestedAt,
                    key,
                    ...(opts.boundKey ? { boundKey: opts.boundKey } : {}),
                    // The setup's trace, named by its key (the product exports no live span to continue).
                    traceparent: traceparentFor(key),
                    ...resolved,
                    ...(configuration ? { configuration } : {}),
                    // The org admin's diagnostic hold (§11 runbook); the hub and the cell keep it to setup, never a PR.
                    ...(env.diagnosticHold ? { diagnosticHold: true } : {}),
                    // The warm pool the cell keeps once the bake is accepted: what the pool policy wants now
                    // (the size, the schedule, a pull request's warm-up, the budget), under the plan's ceiling.
                    poolSize: this.pool ? this.pool.status(env).size : effectivePoolSize(this.config.pool, env.poolSize),
                },
                key,
            );
    }

    /** `sealFor`: the setup's idempotency key, which the download token is sealed to. */
    async resolve(env: ProductEnvironment, sealFor: string): Promise<Resolved> {
        const orgTeam = { organizationId: env.organizationId, teamId: env.teamId };
        const repo = { repositoryId: env.repositoryId, repositoryName: env.repositoryName };
        const base: Resolved = env.repositoryName.includes('/') ? { repositoryFullName: env.repositoryName } : {};

        let head;
        try {
            head = await this.git.getDefaultBranchHead({ ...orgTeam, ...repo });
        } catch (e) {
            this.warnGitFailure('default branch head', env, e);
            return blocked('git_unavailable', 'The Git API did not answer the default branch head; ask for the setup again.', base);
        }
        if (head.status === 'unsupported_platform') {
            return blocked(
                'unsupported_platform',
                `Environment setup reads the default branch from ${head.platform ?? 'the Git platform'}, whose integration cannot read it.`,
                base,
            );
        }
        if (head.status === 'not_found') {
            return blocked('no_ref', 'The repository has no default branch head to build (empty repository or no access).', base);
        }
        const ref = { sha: head.sha, branch: head.branch };

        // The setup still boots the primary's code. A separate configuration ref supplies only validated files.
        let configMember: { repositoryId: string; sha: string; branch: string } | undefined;
        let recipe: NonNullable<Resolved['recipe']> = { path: RUNTIME_RECIPE_PATH, sha: head.sha, content: null };
        if (env.submittedRecipe) {
            let content = env.submittedRecipe.content;
            let files = env.submittedRecipe.files;
            let configurationSha: string | undefined;
            const source = env.submittedRecipe.gitSource;
            if (source) {
                if (!this.config.revisionCommands) {
                    return blocked('recipe_unreadable', 'Git configuration requires an upgraded Runtime worker.', { ...base, ref });
                }
                try {
                    if (!this.repositories) throw new RecipeSourceError('Git configuration is unavailable.');
                    const current = await resolveGitSource(env, source, this.repositories);
                    const changed = source.integrationId !== undefined
                        ? current.integrationId !== source.integrationId
                        : current.repositoryName !== source.repositoryName;
                    if (changed) throw new RecipeSourceError('The configuration repository changed. Select it again.');
                    const snapshot = await readGitRecipe(this.git, env, current, ref);
                    configurationSha = snapshot.sha;
                    content = snapshot.content;
                    files = snapshot.files ?? files;
                    if (!source.branch) configMember = { repositoryId: source.repositoryId, branch: snapshot.branch, sha: snapshot.sha };
                } catch (error) {
                    this.warnGitFailure('configuration repository', env, error);
                    return blocked('recipe_unreadable', error instanceof RecipeSourceError ? error.message : 'The configuration repository is unavailable.', { ...base, ref });
                }
            } else if (env.submittedRecipe.followDefaultBranch === true) {
                let text;
                try {
                    text = await this.git.readFileAtCommit({ ...orgTeam, ...repo, path: RUNTIME_RECIPE_PATH, sha: head.sha, maxBytes: RUNTIME_RECIPE_MAX_BYTES });
                } catch (error) {
                    this.warnGitFailure('default branch recipe', env, error);
                    return blocked('git_unavailable', `Could not read ${RUNTIME_RECIPE_PATH} at the default branch commit. Check access and file size, then retry.`, { ...base, ref });
                }
                if (text === null || text === 'unsupported_platform') {
                    return blocked('recipe_unreadable', `Restore ${RUNTIME_RECIPE_PATH} on the default branch or disable default branch tracking.`, { ...base, ref });
                }
                if (!text.trim() || Buffer.byteLength(text) > RUNTIME_RECIPE_MAX_BYTES) {
                    return blocked('recipe_invalid', `${RUNTIME_RECIPE_PATH} must contain YAML and fit within ${RUNTIME_RECIPE_MAX_BYTES} bytes.`, { ...base, ref });
                }
                content = text;
            }
            recipe = {
                path: RUNTIME_RECIPE_PATH,
                sha: head.sha,
                content,
                origin: 'submitted',
                ...(configurationSha ? { configurationSha } : {}),
                ...(files?.length ? { files } : {}),
            };
        } else {
            // No recipe saved in Kodus yet: infer deterministically or let the Runtime worker AI-author one.
            const inferred = await inferRecipeAtCommit(this.git, { ...orgTeam, ...repo, sha: head.sha });
            if (inferred?.status === 'inferred') recipe = { path: RUNTIME_RECIPE_PATH, sha: head.sha, content: inferred.content, origin: 'inferred' };
            else if (inferred) recipe = { ...recipe, inference: { reason: inferred.reason, message: inferred.message.slice(0, 500) } };
            else this.warnGitFailure('recipe inference', env, undefined);
        }

        // Resolve from this trusted base recipe before outbox/admission and before issuing a token.
        const parsed =
            recipe.content === null ? undefined : parseRecipe(recipe.content);
        if (parsed && parsed.ok === false)
            return blocked('recipe_invalid', env.submittedRecipe?.gitSource
                ? `Correct ${env.submittedRecipe.gitSource.path} in the configuration repository: ${parsed.error}`
                : env.submittedRecipe?.followDefaultBranch
                ? `Correct ${recipe.path} on the default branch: ${parsed.error}`
                : invalidRecipeMessage(recipe.path, parsed.error), { ...base, ref, recipe });
        const capacity = this.capacity ? await this.capacity.of(env.organizationId) : undefined;
        const resources = resolveRecipeResources({
            ...(parsed?.ok && parsed.recipe.size
                ? { recipe: parsed.recipe.size }
                : {}),
            ...(env.machineSize
                ? { admin: machineSizeOf(env.machineSize) }
                : {}),
            // None chosen and none in the recipe: the default preset (S), never the cell's smaller default.
            ...(capacity?.defaultPreset ? { fallback: machineSizeOf(capacity.defaultPreset) } : {}),
            ceiling: MACHINE_SIZES[this.config.machineSize.maxPreset],
        });
        if (resources.ok === false)
            return blocked('resources', resources.message, {
                ...base,
                ref,
                recipe,
            });
        // The size is a VM shape: one no pool of the installation serves would wait for a machine nothing makes. Blocked here.
        if (resources.size && !sizeServed(resources.size, capacity?.served))
            return blocked('resources', `The machine size ${describeMachineSize(resources.size)} is not available on this installation: no machine of that size is offered. Choose another machine size; no machine was started.`, { ...base, ref, recipe });
        const sized = resources.size ? { machineSize: resources.size } : {};

        // The token last: it lives 1 h and starts counting now. It travels sealed to this setup.
        let repoToken: string;
        try {
            // With the submodules the recipe lists, at this commit (submodule-tokens.ts): a path the App cannot reach blocks here.
            // This default-branch head is the commit being set up, so it is the setup commit their repositories come from.
            // No recipe text here (the cell reads the committed one): the issuer reads it at the commit.
            repoToken = await this.repoTokens.issue({ ...orgTeam, ...repo, checkout: { commits: [head.sha], setup: { sha: head.sha }, ...(parsed?.ok ? { submodules: parsed.recipe.submodules ?? [] } : {}) } });
        } catch (e) {
            return blocked('token_unavailable', safeMessage(e, 'The repository download token could not be issued.'), { ...base, ref, recipe });
        }
        if (!this.config.secretSealKey) {
            return blocked('token_unavailable', 'API_RUNTIME_SECRET_SEAL_KEY is not configured; the download token is not handed over plain.', { ...base, ref, recipe });
        }
        const sealedRepoToken = sealForRuntime(this.config, repoToken, sealFor);
        const workspace = await this.workspaceOf(env, { sha: head.sha, branch: head.branch, sealedRepoToken }, sealFor, configMember);
        if ('blocker' in workspace) return { ...base, ref, recipe, blocker: workspace.blocker };
        // Only a setup of one repository: a multi-repository bake keys on every repository's commit (setupRefsDigest).
        const buildInputsDigest = workspace.entries ? undefined : await readBuildInputsDigest(this.git, { ...orgTeam, ...repo, sha: head.sha }, recipe.content);
        // Same bound: one repository, whose compose files the recipe names. Never blocks a setup.
        const services = workspace.entries ? undefined : await readComposeServices(this.git, { ...orgTeam, ...repo, sha: head.sha }, recipe.content, (error) =>
                  this.logger.warn({ message: 'runtime.setup.compose_services_unread', context: RuntimeSetupRequester.name, metadata: { organizationId: orgTeam.organizationId, repositoryId: repo.repositoryId, errorName: error instanceof Error ? error.name : typeof error } }),
              );
        return {
            ...base,
            ref,
            recipe,
            ...sized,
            ...(buildInputsDigest ? { buildInputsDigest } : {}),
            ...(services ? { services } : {}),
            repoToken: sealedRepoToken,
            ...this.llmTokenFor(env, sealFor),
            // Only an environment of several repositories carries it: a single-repository setup stays as it was.
            ...(workspace.entries ? { workspace: workspace.entries } : {}),
        };
    }

    /**
     * Every repository of a multi-repository environment at its default-branch
     * head (the primary at the setup's ref, with its token), each with a
     * download token for that repository only, sealed for this setup. Nothing
     * for an environment of one repository.
     */
    private async workspaceOf(
        env: ProductEnvironment,
        primary: { sha: string; branch: string; sealedRepoToken: string },
        sealFor: string,
        configMember?: { repositoryId: string; sha: string; branch: string },
    ): Promise<{ entries?: NonNullable<Resolved['workspace']> } | { blocker: NonNullable<Resolved['blocker']> }> {
        const members = this.members ? await this.members.list(env) : [];
        if (members.length <= 1) return {};
        const orgTeam = { organizationId: env.organizationId, teamId: env.teamId };
        const stop = (kind: SetupRequestBlockerKind, message: string) => ({ blocker: { kind, message: message.slice(0, 500) } });
        const entries: NonNullable<Resolved['workspace']> = [];
        for (const m of members) {
            if (!RepositoryFullNameSchema.safeParse(m.fullName).success) {
                return stop('no_ref', `Kodus does not know the full name (owner/name) of ${m.repositoryName}; add it to the environment again.`);
            }
            const common = { repositoryId: m.repositoryId, fullName: m.fullName, alias: m.alias, role: m.role };
            if (m.role === 'primary') {
                entries.push({ ...common, ...primary });
                continue;
            }
            const repo = { ...orgTeam, repositoryId: m.repositoryId, repositoryName: m.repositoryName };
            let head: Awaited<ReturnType<RuntimeGitPort['getDefaultBranchHead']>>;
            try {
                head = configMember?.repositoryId === m.repositoryId
                    ? { status: 'ok', branch: configMember.branch, sha: configMember.sha }
                    : await this.git.getDefaultBranchHead(repo);
            } catch (e) {
                this.warnGitFailure(`default branch head of member ${m.alias}`, env, e);
                return stop('git_unavailable', `The Git API did not answer the default branch head of ${m.fullName}; ask for the setup again.`);
            }
            if (head.status === 'unsupported_platform') {
                return stop('unsupported_platform', `Environment setup reads the default branch of ${m.fullName} from ${head.platform ?? 'the Git platform'}, whose integration cannot read it.`);
            }
            if (head.status === 'not_found') return stop('no_ref', `${m.fullName} has no default branch head to build (empty repository or no access).`);
            let token: string;
            try {
                token = await this.repoTokens.issue(repo);
            } catch (e) {
                return stop('token_unavailable', safeMessage(e, `The download token of ${m.fullName} could not be issued.`));
            }
            entries.push({ ...common, sha: head.sha, branch: head.branch, sealedRepoToken: sealForRuntime(this.config, token, sealFor) });
        }
        return { entries };
    }

    /**
     * The setup token Kody's learn loop calls the LLM gateway with (ADR-057),
     * budgeted like a Run: its ceiling is the per-Run limit. Without the run
     * token secret the loop is off and the deterministic cards stay.
     */
    private llmTokenFor(env: ProductEnvironment, setupKey: string): Pick<Resolved, 'llmToken'> {
        if (!this.config.runTokenSecret) return {};
        const token = signSetupToken(
            {
                setupKey,
                environmentId: env.environmentId,
                organizationId: env.organizationId,
                teamId: env.teamId,
                repositoryId: env.repositoryId,
                ...(this.config.llmBudget?.perRun ? { maxTokens: setupBudgetLimits(this.config.llmBudget).perRun } : {}),
                exp: Math.floor(this.now().getTime() / 1000) + RUN_TOKEN_DEFAULT_TTL_SECONDS,
            },
            this.config.runTokenSecret,
        );
        return { llmToken: sealForRuntime(this.config, token, setupKey) };
    }

    /** Logs a Git API failure by its kind only: the platform's message can carry request details. */
    private warnGitFailure(what: string, env: ProductEnvironment, e: unknown) {
        this.logger.warn({
            message: `Runtime environment setup: the Git API failed on the ${what}`,
            context: RuntimeSetupRequester.name,
            metadata: {
                environmentId: env.environmentId,
                repositoryId: env.repositoryId,
                errorName: e instanceof Error ? e.name : typeof e,
                status: (e as { status?: unknown })?.status,
            },
        });
    }
}
