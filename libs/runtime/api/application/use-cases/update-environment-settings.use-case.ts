import { validSuitePolicy, validSuiteCiEvents, type SuiteCiEvent, type SuiteCiPolicy } from '@libs/runtime/contracts/suite-ci-events';
import { BadRequestException, ForbiddenException, Inject, Injectable, NotFoundException, Optional } from '@nestjs/common';

import { createLogger } from '@libs/core/log/logger';
import { Action, ResourceType } from '@libs/identity/domain/permissions/enums/permissions.enum';
import type { IUser } from '@libs/identity/domain/user/interfaces/user.interface';
import { AuthorizationService } from '@libs/identity/infrastructure/adapters/services/permissions/authorization.service';
import { isForkPullRequestPolicy } from '@libs/runtime/contracts/enums';
import { isMachineSizePreset, type MachineSizePreset } from '@libs/runtime/contracts/machine-size';
import { PREVIEW_SECRETS } from '@libs/runtime/contracts/preview';

import { MachineSizeAbovePlanError, MachineSizeUnavailableError, parseMachineSizeSetting } from '../../domain/machine-size-plan';
import { RuntimeMachineCapacity } from '../runtime-machine-capacity.service';
import { RequestEnvironmentSetupUseCase } from './request-environment-setup.use-case';
import { InvalidPoolPolicyError, InvalidPoolSizeError, parsePoolPolicy, parsePoolSetting, type PoolPolicy } from '../../domain/pool';
import {
    RUNTIME_API_CONFIG,
    RUNTIME_PRODUCT_ENVIRONMENT_STORE,
    RUNTIME_ORG_REPOSITORIES,
    type RuntimeOrgRepositories,
    type ProductEnvironment,
    type ProductEnvironmentSettings,
    type ProductEnvironmentStore,
    type RuntimeApiConfig,
} from '../../domain/ports';
import { environmentRepositoryIds, RuntimeEnvironmentMembers, supportsGitHubCi } from '../environment-members.service';
import type { RuntimeAuthorization } from '../run-access.service';
import { RuntimePoolController } from '../pool-controller.service';
import { RuntimeSuiteSelection } from '../suite-selection.service';
import { orgOf, validId } from './environment-view';
import { ensureEnvironmentNameFree } from '../environment-names';
import { InvalidEnvironmentScopeError, parseEnvironmentScope, type EnvironmentScope } from '../../domain/environment-scope';

/**
 * PATCH /runtime/environments/:id/settings — the org admin's settings of one
 * environment: the diagnostic hold (only ever a failed setup of
 * the default branch, never a PR), the machine size (a preset, or null for
 * the cell's default; a new size on an environment set up before starts a
 * setup on it, see moveToSize), what a PR from a
 * fork does (skip, require_approval or run) and the warm pool size
 * (a whole number up to the plan's ceiling, or null for the plan's default).
 * A pool change goes to the Runtime through the outbox: the worker asks the
 * environment's cell.
 *
 * The e2e suite (docs/runtime/e2e-suites.md section 13): `suiteCi` (run on the events
 * selected by suiteCiEvents; null follows the deployment's default) is this
 * environment's own setting. `suiteSelection` (run only the specs the change
 * reaches) is the Runtime's state, so it goes through the outbox and is never a
 * product column. The suite's gate and shard ceiling are the recipe's
 * (`suite.gate`, `suite.shards`): read-only in Settings, edited in the file.
 */
const SETTINGS_KEYS: readonly string[] = ['name', 'diagnosticHold', 'machineSize', 'forkPullRequests', 'poolSize', 'poolPolicy', 'previewSecrets', 'suiteCi', 'suiteCiEvents', 'suiteCiPolicy', 'suiteSelection', 'scope'];

@Injectable()
export class UpdateEnvironmentSettingsUseCase {
    constructor(
        @Inject(RUNTIME_PRODUCT_ENVIRONMENT_STORE)
        private readonly environments: ProductEnvironmentStore,
        @Inject(AuthorizationService)
        private readonly authorization: RuntimeAuthorization & Partial<Pick<AuthorizationService, 'check'>>,
        @Inject(RUNTIME_API_CONFIG)
        private readonly config: Pick<RuntimeApiConfig, 'pool' | 'machineSize' | 'revisionCommands'>,
        private readonly pool: RuntimePoolController,
        // Required by Nest; made without it (the older tests), only the environment's own repository is checked.
        @Inject(RuntimeEnvironmentMembers)
        private readonly members?: RuntimeEnvironmentMembers,
        // Without it (the older tests) the selection switch is refused.
        @Optional() @Inject(RuntimeSuiteSelection)
        private readonly suiteSelection?: RuntimeSuiteSelection,
        @Inject(RUNTIME_ORG_REPOSITORIES) private readonly repositories?: RuntimeOrgRepositories,
        // The VM shapes the installation serves the org; without it (the older tests) only the plan bounds the size.
        @Optional() private readonly capacity?: RuntimeMachineCapacity,
        // The setup route's request: a new size moves the environment with a setup on it. Without it (the older tests) the
        // size applies from the next setup, as before.
        @Optional() @Inject(RequestEnvironmentSetupUseCase) private readonly setups?: Pick<RequestEnvironmentSetupUseCase, 'startFor' | 'everSetUp'>,
    ) {}

    private readonly logger = createLogger(UpdateEnvironmentSettingsUseCase.name);

    async execute(input: { user: Partial<IUser>; environmentId: string; body: unknown }): Promise<UpdatedEnvironment> {
        const organizationId = orgOf(input.user);
        const env = validId(input.environmentId) ? await this.environments.get(organizationId, input.environmentId) : null;
        if (!env || env.organizationId !== organizationId) throw new NotFoundException('Environment not found');
        const raw = input.body as Record<string, unknown> | null;
        // A field set to undefined was not sent (a validated DTO carries every declared field).
        const body = (raw && typeof raw === 'object' ? Object.fromEntries(Object.entries(raw).filter(([, v]) => v !== undefined)) : null) as {
            name?: unknown;
            diagnosticHold?: unknown;
            machineSize?: unknown;
            forkPullRequests?: unknown;
            poolSize?: unknown;
            poolPolicy?: unknown;
            previewSecrets?: unknown;
            suiteCi?: unknown;
            suiteCiEvents?: unknown;
            suiteCiPolicy?: unknown;
            suiteSelection?: unknown;
            scope?: unknown;
        } | null;
        const keys = body ? Object.keys(body) : [];
        if (
            !keys.length ||
            keys.some((k) => !SETTINGS_KEYS.includes(k)) ||
            ('name' in body! && (typeof body!.name !== 'string' || !body!.name.trim() || body!.name.trim().length > 128)) ||
            ('diagnosticHold' in body! && typeof body!.diagnosticHold !== 'boolean') ||
            ('machineSize' in body! && body!.machineSize !== null && !isMachineSizePreset(body!.machineSize)) ||
            ('forkPullRequests' in body! && !isForkPullRequestPolicy(body!.forkPullRequests)) ||
            ('previewSecrets' in body! && !(PREVIEW_SECRETS as readonly unknown[]).includes(body!.previewSecrets)) ||
            ('suiteCiPolicy' in body! && body!.suiteCiPolicy !== null && !validSuitePolicy(body!.suiteCiPolicy)) ||
            ('suiteCiEvents' in body! && body!.suiteCiEvents !== null && !validSuiteCiEvents(body!.suiteCiEvents)) ||
            ('suiteCi' in body! && body!.suiteCi !== null && typeof body!.suiteCi !== 'boolean') ||
            ('suiteSelection' in body! && typeof body!.suiteSelection !== 'boolean')
        ) {
            throw new BadRequestException(
                "Body must be { diagnosticHold?: boolean, machineSize?: 'small' | 'medium' | 'large' | null, forkPullRequests?: 'skip' | 'require_approval' | 'run', poolSize?: number | null, poolPolicy?: object | null, previewSecrets?: 'none' | 'run', suiteCi?: boolean | null, suiteCiPolicy?: { merge?: boolean, paths?: string[] or workflow?: string } | null, suiteCiEvents?: nonempty unique SuiteCiEvent[] | null, suiteSelection?: boolean, scope?: { paths, ignore?, diffMentions? } | null }",
            );
        }
        let scope: EnvironmentScope | null | undefined;
        if ('scope' in body!) {
            try {
                scope = parseEnvironmentScope(body!.scope);
            } catch (e) {
                if (e instanceof InvalidEnvironmentScopeError) throw new BadRequestException(e.message);
                throw e;
            }
        }
        let poolPolicy: PoolPolicy | null | undefined;
        if ('poolPolicy' in body!) {
            try {
                poolPolicy = parsePoolPolicy(body!.poolPolicy);
            } catch (e) {
                if (e instanceof InvalidPoolPolicyError) throw new BadRequestException(e.message);
                throw e;
            }
        }
        let machineSize: MachineSizePreset | null | undefined;
        if ('machineSize' in body!) {
            try {
                const asked = (body!.machineSize ?? null) as MachineSizePreset | null;
                // Read only for a size: clearing the choice is never refused for the installation.
                const served = asked !== null && this.capacity ? (await this.capacity.of(organizationId)).served : null;
                machineSize = parseMachineSizeSetting(this.config.machineSize, asked, served);
            } catch (e) {
                // A 400 like the pool's ceiling: the web shows the API's sentence (a 403 it replaces with its own).
                if (e instanceof MachineSizeAbovePlanError || e instanceof MachineSizeUnavailableError) throw new BadRequestException(e.message);
                throw e;
            }
        }
        let poolSize: number | null | undefined;
        if ('poolSize' in body!) {
            try {
                poolSize = parsePoolSetting(this.config.pool, body!.poolSize);
            } catch (e) {
                if (e instanceof InvalidPoolSizeError) throw new BadRequestException(e.message);
                throw e;
            }
        }
        await this.authorization.ensure({ user: input.user, action: Action.Manage, resource: ResourceType.RuntimeEnvironment, repoIds: await environmentRepositoryIds(this.members, env) });
        const needsGitHub = (body!.suiteCiPolicy as SuiteCiPolicy | null | undefined)?.merge ||
            (body!.suiteCiEvents as SuiteCiEvent[] | null | undefined)?.includes('approved');
        if (needsGitHub && (!this.repositories || !(await supportsGitHubCi(env, this.repositories)))) {
            throw new BadRequestException('Approval events and merge commits require a GitHub repository.');
        }
        // The org's secrets in previews: an owner's call (Manage on RuntimePreview), never a repo admin's (decision 4).
        if ('previewSecrets' in body! && !(await this.authorization.check?.({ user: input.user, action: Action.Manage, resource: ResourceType.RuntimePreview }))) {
            throw new ForbiddenException("Only an owner can let this environment's previews use the organization's secrets.");
        }
        if ((body!.suiteCiPolicy as SuiteCiPolicy | null | undefined)?.merge && !this.config.revisionCommands) {
            throw new BadRequestException('Merge checkout requires an upgraded Runtime worker.');
        }
        // A new name may not take a sibling's: environments of one repository are told apart by name (environment-names.ts).
        if (typeof body!.name === 'string') await ensureEnvironmentNameFree(this.environments, env, body!.name.trim());
        const settings: ProductEnvironmentSettings = {
            ...(typeof body!.name === 'string' ? { name: body!.name.trim() } : {}),
            ...(scope !== undefined ? { scope } : {}),
            ...(typeof body!.diagnosticHold === 'boolean' ? { diagnosticHold: body!.diagnosticHold } : {}),
            ...(machineSize !== undefined ? { machineSize } : {}),
            ...(isForkPullRequestPolicy(body!.forkPullRequests) ? { forkPullRequests: body!.forkPullRequests } : {}),
            ...(poolSize !== undefined ? { poolSize } : {}),
            ...(poolPolicy !== undefined ? { poolPolicy } : {}),
            ...(body!.previewSecrets === 'none' || body!.previewSecrets === 'run' ? { previewSecrets: body!.previewSecrets } : {}),
            ...('suiteCiPolicy' in body! ? { suiteCiPolicy: body!.suiteCiPolicy as SuiteCiPolicy | null } : {}),
            ...('suiteCiEvents' in body! ? { suiteCiEvents: body!.suiteCiEvents as SuiteCiEvent[] | null } : {}),
            ...('suiteCi' in body! ? { suiteCi: body!.suiteCi as boolean | null } : {}),
        };
        if (typeof body!.suiteSelection === 'boolean' && !this.suiteSelection) throw new BadRequestException('Spec selection cannot be changed here');
        // Read before the save: a store may hand back the row it writes to.
        const sizeBefore = env.machineSize ?? null;
        await this.environments.updateSettings(organizationId, env.environmentId, settings);
        if (typeof body!.suiteSelection === 'boolean') {
            // The Runtime's state: asked through the outbox, never written from here.
            await this.suiteSelection!.set({ user: input.user, organizationId, environmentId: env.environmentId, selection: body!.suiteSelection ? 'on' : 'off' });
        }
        let out: UpdatedEnvironment = { ...env, ...settings };
        if (machineSize !== undefined && machineSize !== sizeBefore) out = await this.moveToSize(out, input.user);
        if (poolSize !== undefined || poolPolicy !== undefined) {
            // The size the policy wants now goes to the cell; the scheduler keeps it there.
            const requestedBy = { userId: input.user.uuid!, ...(input.user.email ? { email: input.user.email } : {}) };
            const decision = await this.pool.apply(out, { force: true, requestedBy });
            out.poolAppliedSize = decision.size;
        }
        return out;
    }

    /**
     * A new machine size, one action: an environment that was set up before gets a setup on the new size now, the same
     * request the setup action makes (its Runs keep the last setup's size until that one is active). One already on its way
     * (`isSetupInFlight`) is not doubled: the answer says so, and the environment moves when a setup runs after it. Never set
     * up: its first setup takes the size. A request that throws leaves the size saved and says the setup did not start.
     */
    private async moveToSize(env: UpdatedEnvironment, user: Partial<IUser>): Promise<UpdatedEnvironment> {
        if (!this.setups) return env;
        if (!(await this.setups.everSetUp(env))) return { ...env, machineSizeSetup: 'next_setup' };
        try {
            const { environment, inFlight } = await this.setups.startFor(env, user);
            return { ...environment, machineSizeSetup: inFlight ? 'in_flight' : 'started' };
        } catch (e) {
            this.logger.warn({
                message: 'The setup on the new machine size could not be requested; the size is saved',
                context: UpdateEnvironmentSettingsUseCase.name,
                error: e instanceof Error ? e : undefined,
                metadata: { organizationId: env.organizationId, environmentId: env.environmentId },
            });
            return { ...env, machineSizeSetup: 'not_started' };
        }
    }
}

/** What saving a new machine size did about the setup (absent: the size did not change). */
export type MachineSizeSetup = 'started' | 'in_flight' | 'next_setup' | 'not_started';

/** The environment as saved, and what a new machine size did about its setup. */
export type UpdatedEnvironment = ProductEnvironment & { machineSizeSetup?: MachineSizeSetup };
