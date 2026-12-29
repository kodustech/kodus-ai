import type { SessionFailureCode } from '../login-session';
export type BindingScope = 'app' | 'e2e' | 'both';
export type AuthMethod = 'email_password' | 'header_token' | 'login_command';
export interface VariableFields {
    name: string;
    kind: 'plain' | 'secret';
    scope: BindingScope;
    plainValue: string | null;
}
export interface AccountFields {
    role: string;
    method: AuthMethod;
    loginUrl: string | null;
    email: string | null;
    header: string | null;
    scheme: string | null;
    service: string | null;
    variableId: string | null;
    emailEnv: string | null;
    passwordEnv: string | null;
    tokenEnv: string | null;
    loginCommand: string | null;
}
/** An email_password account's learned login (docs/runtime/environment-login.md): the web renders exactly this. */
export interface AccountLoginState {
    /** 'unavailable': the state could not be read, which says nothing about whether the sign-in was learned. */
    state: 'learned' | 'not_learned' | 'failed' | 'unavailable';
    at?: string;
    code?: SessionFailureCode;
    step?: number;
}
export interface BindingMetadata {
    id: string;
    version: number;
    updatedAt: string;
    updatedBy: string;
}
export interface EnvironmentConfiguration {
    variables: Array<VariableFields & BindingMetadata>;
    accounts: Array<AccountView>;
    shared: Array<{ name: string; hosts: string[] }>;
    inheritedVariables: VariableFields[];
    inheritedRoles: Record<string, { service: string; header: string; scheme?: string; env: string }>;
    recipeSource: string;
    canManageCredentials: boolean;
    setupStatus?: { requested: string; active?: string; failed: boolean };
}
export type AccountView = AccountFields & BindingMetadata & { login?: AccountLoginState };
