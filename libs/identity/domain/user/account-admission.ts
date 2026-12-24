type Env = Record<string, string | undefined>;

/** Error keys the web reads to explain why an account was not created. */
export const ACCOUNT_ADMISSION_ERROR = {
    INVITE_ONLY: 'SIGNUP_INVITE_ONLY',
} as const;

/**
 * `API_SIGNUP_INVITE_ONLY=true`: once the instance has its first account,
 * nobody gets in without an invitation or the organization's SSO. Open
 * sign-up (email and password, or an OAuth provider) is refused, and so is
 * joining an organization by email domain.
 */
export function isInviteOnlyInstance(env: Env = process.env): boolean {
    return (env.API_SIGNUP_INVITE_ONLY ?? '').trim().toLowerCase() === 'true';
}
