import type { OutboxMessage } from '@libs/core/workflow/domain/interfaces/outbox-message.interface';
import { type BakeBindings, MAX_ENVIRONMENT_ACCOUNTS } from '@libs/runtime/contracts/environment-bindings';
import type {
    AccountFields,
    BindingMetadata,
    VariableFields,
} from '@libs/runtime/contracts/views/environment-configuration';
import { isControlEnv, recipeEnvironmentError, ROLE_NAME_PATTERN } from '@libs/runtime/protocol/recipe';
import { sha256, uuidV5From } from '@libs/runtime/contracts/derive-id';
import { InvalidRuntimeSecretError, normalizeSecretName } from './secrets';

export type BindingCollection = 'variables' | 'accounts';
export type CredentialPointer = { secretRef: string | null; secretVersion: number | null };
export type VariableRecord = VariableFields & BindingMetadata & CredentialPointer;
/** `emailSecretRef`: the vault entry that holds an email_password account's email, a random id per write (null: an account saved before the email moved to the vault). */
export type AccountRecord = AccountFields & BindingMetadata & CredentialPointer & { emailSecretRef?: string | null };
export interface EnvironmentBindings {
    setupRevision?: string;
    previousSuiteOverrides?: Record<string, string | null>;
    variables: VariableRecord[];
    accounts: AccountRecord[];
}
export interface BindingOwner {
    organizationId: string;
    environmentId: string;
}
export interface ConfigurationTransaction {
    bindings: EnvironmentBindings;
    sharedNames: string[];
    save(collection: BindingCollection, row: VariableRecord | AccountRecord): Promise<void>;
    remove(collection: BindingCollection, id: string): Promise<void>;
    queueSetup(
        message: OutboxMessage,
        at: Date,
        revision: string,
        previousSuiteOverrides: Record<string, string | null>,
    ): Promise<void>;
    audit(id: string, version: number, action: string, actor: string): Promise<void>;
}
export const ENVIRONMENT_CONFIGURATION_STORE = Symbol.for('RuntimeApi.EnvironmentConfiguration');
export interface EnvironmentConfigurationStore {
    list(owner: BindingOwner, serving?: { revision?: string }): Promise<EnvironmentBindings>;
    change<T>(owner: BindingOwner, fn: (tx: ConfigurationTransaction) => Promise<T>): Promise<T>;
}
export class MissingConfigurationEnvironment extends Error {}
export class ConfigurationConflict extends Error {}
/**
 * Where an email_password account saved BEFORE `emailSecretRef` existed would keep its email: an entry named by the
 * account and its version that was never written, so the cell answers credential_unavailable and the screen asks to save
 * the account again. A new write names its entry with a random id kept in `emailSecretRef` (a deterministic name could
 * collide with the entry of a change that rolled back, or of a concurrent change).
 */
export const loginEmailCredential = (organizationId: string, environmentId: string, accountId: string, accountVersion: number) => ({
    secretRef: uuidV5From(sha256(`login-email:${organizationId}:${environmentId}:${accountId}:${accountVersion}`)),
    secretVersion: 1,
});
/** The vault entry of an account's email: the stored random one, or the legacy name that holds nothing. */
export const emailCredentialOf = (organizationId: string, environmentId: string, account: { id: string; version: number; emailSecretRef?: string | null }) =>
    account.emailSecretRef
        ? { secretRef: account.emailSecretRef, secretVersion: 1 }
        : loginEmailCredential(organizationId, environmentId, account.id, account.version);
export const invalid = (message: string): never => {
    throw new InvalidRuntimeSecretError(message);
};

function bindingName(raw: unknown) {
    const name = normalizeSecretName(raw);
    if (isControlEnv(name)) return invalid('Reserved machine variable');
    return name;
}

export function variableFields(body: Record<string, unknown>): VariableFields {
    const { kind, scope } = body;
    if (kind !== 'plain' && kind !== 'secret') return invalid('Choose plain or secret');
    if (scope !== 'app' && scope !== 'e2e' && scope !== 'both') return invalid('Choose a variable scope');
    if (
        kind === 'plain' &&
        (typeof body.plainValue !== 'string' ||
            Buffer.byteLength(body.plainValue) > 8192 ||
            body.plainValue.includes('\0'))
    )
        return invalid('Invalid plain value');
    if (kind === 'secret' && body.plainValue != null) return invalid('Secret values must use the write-only field');
    const name = bindingName(body.name);
    if (kind === 'plain') {
        const error = recipeEnvironmentError({ [name]: body.plainValue as string }, 'variable');
        if (error) return invalid(error);
    }
    return { name, kind, scope, plainValue: kind === 'plain' ? (body.plainValue as string) : null };
}

export function accountFields(body: Record<string, unknown>): AccountFields {
    const { role, method } = body;
    if (typeof role !== 'string' || !ROLE_NAME_PATTERN.test(role) || role in Object.prototype || role === 'prototype')
        return invalid('Invalid role name');
    if (method !== 'email_password' && method !== 'header_token' && method !== 'login_command')
        return invalid('Unknown auth method');
    const optional = (key: string, pattern: RegExp): string | null => {
        const value = body[key];
        if (value == null || value === '') return null;
        if (typeof value !== 'string' || value.length > 2048 || !pattern.test(value)) return invalid('Invalid ' + key);
        return value;
    };
    const alias = (key: string) => (body[key] ? bindingName(body[key]) : null);
    const account: AccountFields = {
        role,
        method,
        loginUrl: null,
        email: null,
        header: null,
        scheme: null,
        service: null,
        variableId: null,
        emailEnv: null,
        passwordEnv: null,
        tokenEnv: null,
        loginCommand: null,
    };
    // Nothing runs a login command any more: the learned login replaced it. Existing rows are still read and deleted.
    if (method === 'login_command') return invalid('Use Email & Password: Kody learns how to sign in');
    account.variableId = optional('variableId', /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i);
    if (method === 'email_password') {
        account.loginUrl = optional('loginUrl', /^\/(?!\/)[^\\\s\x00-\x1f]*$/);
        account.email = optional('email', /^[^\s@]+@[^\s@]+$/);
        if (!account.email || !account.loginUrl) return invalid('Email and app-relative login URL are required');
        account.emailEnv = alias('emailEnv');
        account.passwordEnv = alias('passwordEnv');
    } else {
        account.header = optional('header', /^[A-Za-z0-9-]{1,64}$/);
        if (
            account.header &&
            /^(host|connection|content-length|transfer-encoding|upgrade|proxy-authorization|proxy-connection|te|trailer)$/i.test(
                account.header,
            )
        )
            return invalid('Choose an authentication header');
        account.scheme = optional('scheme', /^[A-Za-z]{1,16}$/);
        account.service = optional('service', /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}$/);
        account.tokenEnv = alias('tokenEnv');
        if (!account.header || !account.service) return invalid('Header and target service are required');
    }
    return account;
}

export function validateDestinations(bindings: EnvironmentBindings, sharedNames: readonly string[]) {
    const names = new Set(sharedNames);
    function reserve(name: string | null) {
        if (name === null) return;
        if (names.has(name)) throw new ConfigurationConflict('Variable name or mapping already in use');
        names.add(name);
    }
    if (bindings.variables.length > 64 || bindings.accounts.length > MAX_ENVIRONMENT_ACCOUNTS)
        return invalid(`An environment supports up to 64 variables and ${MAX_ENVIRONMENT_ACCOUNTS} accounts`);
    for (const row of bindings.variables) reserve(row.name);
    const roles = new Set<string>();
    for (const row of bindings.accounts) {
        if (roles.has(row.role)) throw new ConfigurationConflict('Role already in use');
        roles.add(row.role);
        reserve(row.emailEnv);
        reserve(row.passwordEnv);
        reserve(row.tokenEnv);
        if (row.variableId && !bindings.variables.some((v) => v.id === row.variableId && v.kind === 'secret')) {
            throw new ConfigurationConflict('Account requires an existing environment secret');
        }
    }
}

export function bakeBindings(variables: VariableRecord[], revision: string): BakeBindings {
    const app: Record<string, string> = {},
        both: Record<string, string> = {};
    for (const row of variables) {
        if (row.kind !== 'plain' || row.plainValue === null || row.scope === 'e2e') continue;
        app[row.name] = row.plainValue;
        if (row.scope === 'both') both[row.name] = row.plainValue;
    }
    return { app, both, revision };
}

/** For scope transitions, keep the live suite override paired with the app revision that was serving before setup. */
export function previousSuiteOverrides(before: VariableRecord[], after: VariableRecord[]) {
    const overrides: Record<string, string | null> = {};
    const changed = new Set([...before, ...after].filter((v) => v.kind === 'plain').map((v) => v.name));
    for (const name of changed) {
        const old = before.find((v) => v.name === name);
        const next = after.find((v) => v.name === name);
        if (old?.scope !== next?.scope && (old?.scope === 'e2e' || next?.scope === 'e2e')) {
            overrides[name] = old?.scope === 'e2e' ? old.plainValue : null;
        }
    }
    return overrides;
}
