import { previousSuiteOverrides } from '../../domain/environment-configuration';
import { isDeepStrictEqual } from 'node:util';
import { RuntimeSetupRequester } from '../runtime-setup-requester.service';
import { Action, ResourceType } from '@libs/identity/domain/permissions/enums/permissions.enum';
import type { IUser } from '@libs/identity/domain/user/interfaces/user.interface';
import { AuthorizationService } from '@libs/identity/infrastructure/adapters/services/permissions/authorization.service';
import { environmentRepositoryIds, RuntimeEnvironmentMembers } from '../environment-members.service';
import type { RuntimeAuthorization } from '../run-access.service';
import { randomUUID } from 'crypto';
import { createLogger } from '@libs/core/log/logger';
import {
    BadRequestException,
    ConflictException,
    ForbiddenException,
    Inject,
    Injectable,
    NotFoundException,
    Optional,
    ServiceUnavailableException,
} from '@nestjs/common';
import type { SessionFailureCode } from '@libs/runtime/contracts/login-session';
import type { AccountLoginState, EnvironmentConfiguration, VariableFields } from '@libs/runtime/contracts/views/environment-configuration';
import { recipeOutsideRepository } from '@libs/runtime/contracts/runtime-commands';
import { parseRecipe } from '@libs/runtime/protocol/recipe';
import {
    accountFields,
    bakeBindings,
    ConfigurationConflict,
    ENVIRONMENT_CONFIGURATION_STORE,
    invalid,
    emailCredentialOf,
    MissingConfigurationEnvironment,
    validateDestinations,
    variableFields,
    type AccountRecord,
    type BindingCollection,
    type BindingOwner,
    type CredentialPointer,
    type EnvironmentConfigurationStore,
    type VariableRecord,
} from '../../domain/environment-configuration';
import { RUNTIME_LOGIN_SCRIPTS_READER, type LoginScriptsReader } from '../../domain/ports';
import {
    RUNTIME_ENVIRONMENT_SETUP_READER,
    RUNTIME_PRODUCT_ENVIRONMENT_STORE,
    type ProductEnvironmentStore,
    type RuntimeEnvironmentSetupReader,
} from '../../domain/ports';
import {
    InvalidRuntimeSecretError,
    RUNTIME_SECRET_STORE,
    RUNTIME_SECRET_VAULT,
    RuntimeSecretVaultUnavailableError,
    validateSecretValue,
    type RuntimeSecretStore,
    type RuntimeSecretVaultPort,
} from '../../domain/secrets';

type Caller = BindingOwner & { actor: string; credentials: boolean; user: Partial<IUser> };
type Mutation = 'create' | 'edit' | 'rotate' | 'delete';
function metadata<T extends CredentialPointer>({ secretRef: _ref, secretVersion: _version, ...fields }: T) {
    return fields;
}

@Injectable()
export class EnvironmentConfigurationUseCase {
    private readonly logger = createLogger(EnvironmentConfigurationUseCase.name);
    constructor(
        @Inject(AuthorizationService) private readonly authorization: RuntimeAuthorization,
        private readonly setupRequester: RuntimeSetupRequester,
        private readonly members: RuntimeEnvironmentMembers,
        @Inject(ENVIRONMENT_CONFIGURATION_STORE) private readonly store: EnvironmentConfigurationStore,
        @Inject(RUNTIME_PRODUCT_ENVIRONMENT_STORE) private readonly environments: ProductEnvironmentStore,
        @Inject(RUNTIME_ENVIRONMENT_SETUP_READER) private readonly setups: RuntimeEnvironmentSetupReader,
        @Inject(RUNTIME_SECRET_STORE) private readonly shared: RuntimeSecretStore,
        @Inject(RUNTIME_SECRET_VAULT) private readonly vault: RuntimeSecretVaultPort,
        @Optional() @Inject(RUNTIME_LOGIN_SCRIPTS_READER) private readonly logins?: LoginScriptsReader,
    ) {}
    /**
     * A rotated or deleted credential leaves OpenBao: a claim pinned to it reads nothing from then on. Best effort: the
     * change is committed, and the org's purge destroys whatever is left (purgeEnvironments).
     */
    private async retire(owner: BindingOwner, credential: { ref: string; version: number }) {
        try {
            await this.vault.deleteEnvironment?.(owner.organizationId, owner.environmentId, credential.ref, credential.version);
        } catch {
            this.logger.warn({
                message: 'Runtime environment credential not destroyed',
                context: EnvironmentConfigurationUseCase.name,
                metadata: { organizationId: owner.organizationId, environmentId: owner.environmentId, ref: credential.ref, version: credential.version },
            });
        }
    }

    private async authorize(caller: Caller, action: Action) {
        const env = await this.environments.get(caller.organizationId, caller.environmentId);
        if (!env) throw new NotFoundException('Environment not found');
        await this.authorization.ensure({
            user: caller.user,
            action,
            resource: ResourceType.RuntimeEnvironment,
            repoIds: await environmentRepositoryIds(this.members, env),
        });
        return env;
    }
    async view(caller: Caller): Promise<EnvironmentConfiguration> {
        const { organizationId, environmentId } = caller;
        const environment = await this.authorize(caller, Action.Read);
        const [bindings, setup, shared, loginStates] = await Promise.all([
            this.store.list(caller),
            this.setups.get(organizationId, environmentId),
            caller.credentials ? this.shared.list(organizationId) : [],
            // A read the product cannot make shows 'unavailable' (not 'not learned', which is a read answer), never an error on the configuration screen.
            this.logins?.states(organizationId, environmentId).catch((error: unknown) => {
                this.logger.warn({
                    message: 'Runtime login states not read',
                    context: EnvironmentConfigurationUseCase.name,
                    error: error instanceof Error ? error : undefined,
                    metadata: { organizationId, environmentId },
                });
                return undefined;
            }) ?? Promise.resolve(undefined),
        ]);
        const recipe = setup?.recipe?.content ? setup.recipe : (setup?.serving?.recipe ?? setup?.recipe);
        const parsed = parseRecipe(
            recipe?.baseContent ?? recipe?.content ?? environment.submittedRecipe?.content ?? '',
        );
        const inheritedVariables: VariableFields[] = [];
        if (parsed.ok) {
            for (const [scope, vars] of [
                ['app', parsed.recipe.env],
                ['e2e', parsed.recipe.suite?.env],
            ] as const) {
                for (const [name, plainValue] of Object.entries(vars ?? {}))
                    inheritedVariables.push({ name, plainValue, kind: 'plain', scope });
            }
        }
        return {
            variables: bindings.variables.map(metadata),
            accounts: bindings.accounts.map((a) => {
                if (a.method !== 'email_password') return metadata(a);
                if (!loginStates) return { ...metadata(a), login: { state: 'unavailable' } satisfies AccountLoginState };
                // A state recorded before the account's last save (an edit, or a deleted account recreated under the same role) says
                // nothing about the account as it is now: the next Run that uses the role tells. A time that cannot be read says
                // neither: the state is unknown, not "not learned".
                const recorded = loginStates[a.role];
                const checked = recorded ? Date.parse(recorded.checkedAt) : NaN;
                const saved = a.updatedAt ? Date.parse(a.updatedAt) : undefined;
                if (recorded && (!Number.isFinite(checked) || (saved !== undefined && !Number.isFinite(saved))))
                    return { ...metadata(a), login: { state: 'unavailable' } satisfies AccountLoginState };
                const s = recorded && (saved === undefined || saved <= checked) ? recorded : undefined;
                const login: AccountLoginState = s
                    ? { state: s.state, ...(s.at ? { at: s.at } : {}), ...(s.code ? { code: s.code as SessionFailureCode } : {}), ...(s.step !== undefined ? { step: s.step } : {}) }
                    : { state: 'not_learned' };
                return { ...metadata(a), login };
            }),
            shared: shared.map(({ name, hosts }) => ({ name, hosts })),
            inheritedVariables,
            inheritedRoles: parsed.ok ? (parsed.recipe.roles ?? {}) : {},
            recipeSource:
                recipe && !recipeOutsideRepository(recipe.origin)
                    ? (recipe.path ?? '.kodus/workspace.yaml')
                    : 'Saved recipe',
            canManageCredentials: caller.credentials,
            ...(bindings.setupRevision
                ? {
                      setupStatus: {
                          requested: bindings.setupRevision,
                          active:
                              setup?.state === 'active'
                                  ? setup.configurationRevision
                                  : setup?.serving?.configurationRevision,
                          failed: setup?.state === 'blocked' && setup.configurationRevision === bindings.setupRevision,
                      },
                  }
                : {}),
        };
    }
    async change(
        caller: Caller,
        collection: BindingCollection,
        action: Mutation,
        id: string | undefined,
        body: Record<string, unknown>,
    ) {
        if (!body || typeof body !== 'object' || Array.isArray(body))
            throw new BadRequestException('A binding is required');
        const env = await this.authorize(caller, Action.Update);
        // The credential this change supersedes or removes: destroyed once the change is committed (never before, so a
        // change that rolls back still points at a credential that exists).
        const retired: { ref: string; version: number }[] = [];
        // What this change wrote in the vault: removed again when the change fails, so no entry outlives a rollback.
        const written: { ref: string; version: number }[] = [];
        const emailOf = (account: { id: string; version: number; emailSecretRef?: string | null }) => {
            const entry = emailCredentialOf(caller.organizationId, caller.environmentId, account);
            return { ref: entry.secretRef, version: entry.secretVersion };
        };
        try {
            const result = await this.store.change(caller, async (tx) => {
                const current = id ? tx.bindings[collection].find((row) => row.id === id) : undefined;
                if (action !== 'create' && !current) throw new NotFoundException('Binding not found');
                if (
                    (collection === 'accounts' ||
                        body.kind === 'secret' ||
                        (current && 'kind' in current && current.kind === 'secret')) &&
                    !caller.credentials
                )
                    throw new ForbiddenException('Credential management requires an organization owner');
                if (current && current.version !== body.version)
                    throw new ConfigurationConflict('This binding changed. Reload before saving.');
                const nextVersion = (current?.version ?? 0) + 1;
                const bindingId = current?.id ?? randomUUID();
                const before = bakeBindings(tx.bindings.variables, '');
                let variables = tx.bindings.variables;
                if (action === 'delete') {
                    if (collection === 'variables') variables = variables.filter((v) => v.id !== id);
                    if (collection === 'variables' && tx.bindings.accounts.some((a) => a.variableId === id))
                        throw new ConfigurationConflict('An account still uses this secret');
                    await tx.remove(collection, bindingId);
                    if (current?.secretRef && current.secretVersion) retired.push({ ref: current.secretRef, version: current.secretVersion });
                    if (collection === 'accounts' && current && 'method' in current && current.method === 'email_password')
                        retired.push(emailOf(current));
                } else {
                    const input = action === 'rotate' ? { ...current } : { ...current, ...body };
                    const fields = collection === 'variables' ? variableFields(input) : accountFields(input);
                    if (
                        current &&
                        (('kind' in current && 'kind' in fields && fields.kind !== current.kind) ||
                            ('method' in current && 'method' in fields && fields.method !== current.method))
                    )
                        return invalid('Create a new binding to change its kind or method');
                    const owns =
                        'kind' in fields
                            ? fields.kind === 'secret'
                            : fields.method !== 'login_command' && !fields.variableId;
                    const write = owns && (action === 'rotate' || !current?.secretRef);
                    if (!write && (action === 'rotate' || body.value !== undefined))
                        return invalid('Rotate the credential at its source');
                    const value = write ? validateSecretValue(body.value) : undefined;
                    const row = {
                        ...fields,
                        id: bindingId,
                        version: nextVersion,
                        updatedBy: caller.actor,
                        updatedAt: new Date().toISOString(),
                        secretRef: write ? randomUUID() : owns ? (current?.secretRef ?? null) : null,
                        secretVersion: write
                            ? (current?.secretVersion ?? 0) + 1
                            : owns
                              ? (current?.secretVersion ?? null)
                              : null,
                    };
                    // The email's vault entry: kept when the email did not change (a Run pinned to it still reads it), else a random
                    // entry per write, so a retry after a failed change, or a concurrent change, never meets a name already taken. An
                    // account saved before the column existed has no entry and gets one.
                    const emailOwner =
                        collection === 'accounts' && 'method' in fields && fields.method === 'email_password' && fields.email ? fields.email : undefined;
                    const keptEmailRef =
                        emailOwner && current && 'method' in current && current.method === 'email_password' && current.email === emailOwner
                            ? (current.emailSecretRef ?? undefined)
                            : undefined;
                    const emailSecretRef = keptEmailRef ?? (emailOwner ? randomUUID() : null);
                    if (collection === 'accounts') (row as AccountRecord).emailSecretRef = emailSecretRef;
                    const bindings = { ...tx.bindings };
                    if (collection === 'variables')
                        bindings.variables = [...bindings.variables.filter((r) => r.id !== id), row as VariableRecord];
                    else bindings.accounts = [...bindings.accounts.filter((r) => r.id !== id), row as AccountRecord];
                    validateDestinations(bindings, tx.sharedNames);
                    variables = bindings.variables;
                    await tx.save(collection, row);
                    if (emailOwner && !keptEmailRef) {
                        // The email sits in the vault beside the password: the cell reads it there, so it never travels in a Run.
                        if (!this.vault.writeEnvironment) throw new RuntimeSecretVaultUnavailableError();
                        const entry = { secretRef: emailSecretRef!, secretVersion: 1 };
                        await this.vault.writeEnvironment(caller.organizationId, caller.environmentId, entry.secretRef, entry.secretVersion, emailOwner);
                        written.push({ ref: entry.secretRef, version: entry.secretVersion });
                        if (current && 'method' in current && current.method === 'email_password') retired.push(emailOf(current));
                    }
                    if (write) {
                        if (!value || value.length < 8 || value.includes('\t'))
                            return invalid('Use at least eight printable characters for test credentials');
                        if (!this.vault.writeEnvironment) throw new RuntimeSecretVaultUnavailableError();
                        await this.vault.writeEnvironment(
                            caller.organizationId,
                            caller.environmentId,
                            row.secretRef!,
                            row.secretVersion!,
                            value!,
                        );
                        written.push({ ref: row.secretRef!, version: row.secretVersion! });
                        if (current?.secretRef && current.secretVersion) retired.push({ ref: current.secretRef, version: current.secretVersion });
                    }
                }
                const after = bakeBindings(variables, '');
                if (!isDeepStrictEqual(before, after)) {
                    const at = new Date();
                    const revision = randomUUID();
                    const command = await this.setupRequester.command(env, caller.user, { key: revision }, at, {
                        ...after,
                        revision,
                    });
                    await tx.queueSetup(
                        command,
                        at,
                        revision,
                        previousSuiteOverrides(tx.bindings.variables, variables),
                    );
                }
                await tx.audit(bindingId, nextVersion, action, caller.actor);
                return { id: bindingId, version: nextVersion };
            });
            for (const credential of retired) await this.retire(caller, credential);
            return result;
        } catch (e) {
            // The change did not commit: what it wrote in the vault points at nothing.
            for (const credential of written) await this.retire(caller, credential);
            if (e instanceof InvalidRuntimeSecretError) throw new BadRequestException(e.message);
            if (e instanceof ConfigurationConflict) throw new ConflictException(e.message);
            if (e instanceof MissingConfigurationEnvironment) throw new NotFoundException('Environment not found');
            if (e instanceof RuntimeSecretVaultUnavailableError)
                throw new ServiceUnavailableException('Credential store unavailable');
            throw e;
        }
    }
}
