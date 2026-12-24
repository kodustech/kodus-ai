export enum AuthProvider {
    CREDENTIALS = 'credentials',
    /** Not a way to sign in. Kept because the `auth` table's enum column has the value. */
    GOOGLE = 'google',
    GITHUB = 'github',
    GITLAB = 'gitlab',
    SSO = 'sso',
}

/** The OAuth providers an account can sign in with. */
export const OAUTH_SIGN_IN_PROVIDERS = [
    AuthProvider.GITHUB,
    AuthProvider.GITLAB,
] as const;
