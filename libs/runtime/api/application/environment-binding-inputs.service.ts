import { Inject, Injectable } from '@nestjs/common';
import type { ConfiguredLogins, ConfiguredRoles, SuiteBindings } from '@libs/runtime/contracts/environment-bindings';
import {
    ENVIRONMENT_CONFIGURATION_STORE,
    emailCredentialOf,
    type AccountRecord,
    type BindingOwner,
    type CredentialPointer,
    type EnvironmentConfigurationStore,
} from '../domain/environment-configuration';
import { RUNTIME_API_CONFIG, type RuntimeApiConfig } from '../domain/ports';
import { LOGIN_ROLE_PATTERN } from '@libs/runtime/contracts/login-session';
import { sealForRuntime } from './secret-sealer';

@Injectable()
export class EnvironmentBindingInputs {
    constructor(
        @Inject(ENVIRONMENT_CONFIGURATION_STORE) private readonly store: EnvironmentConfigurationStore,
        @Inject(RUNTIME_API_CONFIG) private readonly config: RuntimeApiConfig,
    ) {}
    async pin(owner: BindingOwner, runId: string, trusted: boolean, servingRevision?: string) {
        const { variables, accounts, previousSuiteOverrides } = await this.store.list(owner, {
            revision: servingRevision,
        });
        const plain: Record<string, string> = {};
        const credentials: Record<string, string> = {};
        const roles: ConfiguredRoles = {};
        const logins: ConfiguredLogins = {};
        const app: Record<string, string> = {};
        const seal = (
            row: CredentialPointer | undefined,
            consumer: string,
            destination: string,
            target: { header?: string; scheme?: string; service?: string } = {},
        ) => {
            if (!row?.secretRef || !row.secretVersion) throw new Error('Missing credential binding for ' + destination);
            return sealForRuntime(
                this.config,
                JSON.stringify({
                    organizationId: owner.organizationId,
                    environmentId: owner.environmentId,
                    consumer,
                    destination,
                    ...target,
                    ref: row.secretRef,
                    version: row.secretVersion,
                }),
                runId,
            );
        };
        const variableById = new Map(variables.map((v) => [v.id, v]));
        const source = (account: AccountRecord) =>
            account.variableId ? variableById.get(account.variableId) : account;
        for (const row of variables) {
            if (row.kind === 'plain') {
                // Both is baked with the app. The suite reads it from the serving recipe.
                if (row.scope === 'e2e' && row.plainValue !== null) plain[row.name] = row.plainValue;
            } else if (trusted) {
                if (row.scope !== 'app') credentials[row.name] = seal(row, 'suite', row.name);
                if (row.scope !== 'e2e') app[row.name] = seal(row, 'app', row.name);
            }
        }
        for (const [name, value] of Object.entries(previousSuiteOverrides ?? {})) {
            if (value === null) delete plain[name];
            else plain[name] = value;
        }
        if (trusted)
            for (const row of accounts) {
                if (row.emailEnv && row.email) plain[row.emailEnv] = row.email;
                const alias = row.passwordEnv ?? row.tokenEnv;
                if (alias) credentials[alias] = seal(source(row), 'suite', alias);
                // Learned login: the cell signs in with it; the worker and the model only see the role. The email is read by the cell from the vault, beside the password.
                if (row.method === 'email_password' && row.email && LOGIN_ROLE_PATTERN.test(row.role)) {
                    const pointer = source(row);
                    if (pointer?.secretRef && pointer.secretVersion)
                        logins[row.role] = {
                            reference: seal(pointer, 'login', row.role),
                            emailReference: seal(emailCredentialOf(owner.organizationId, owner.environmentId, row), 'login', row.role + '.email'),
                            ...(row.loginUrl ? { loginPath: row.loginUrl } : {}),
                        };
                }
                if (row.method === 'header_token' && row.header && row.service) {
                    roles[row.role] = {
                        header: row.header,
                        service: row.service,
                        ...(row.scheme ? { scheme: row.scheme } : {}),
                        reference: seal(source(row), 'probe', row.role, {
                            header: row.header,
                            service: row.service,
                            scheme: row.scheme ?? undefined,
                        }),
                    };
                }
            }
        const suite: SuiteBindings | undefined =
            Object.keys(plain).length || Object.keys(credentials).length || Object.keys(app).length
                ? { plain, credentials, ...(Object.keys(app).length ? { app } : {}) }
                : undefined;
        return {
            suite,
            roles: Object.keys(roles).length ? roles : undefined,
            logins: Object.keys(logins).length ? logins : undefined,
            app: Object.keys(app).length ? app : undefined,
        };
    }
}
