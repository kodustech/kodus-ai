import { ForbiddenException } from '@nestjs/common';

/**
 * API_SIGNUP_INVITE_ONLY=true: nobody creates an account on their own, by
 * the sign-up form or by a first sign-in with GitHub, GitLab or Google.
 * Accounts come from invitations and from the organization's SSO. The first
 * account of an empty install is still allowed, so the admin can sign up.
 */
export function isSignupInviteOnly(
    env: Record<string, string | undefined> = process.env,
): boolean {
    return (
        String(env.API_SIGNUP_INVITE_ONLY ?? '')
            .trim()
            .toLowerCase() === 'true'
    );
}

export const SIGNUP_INVITE_ONLY_ERROR_KEY = 'SIGNUP_INVITE_ONLY';

export class SignupInviteOnlyException extends ForbiddenException {
    constructor() {
        super({
            message:
                'Sign-up on this server is by invitation only. Ask an organization admin to invite you.',
            error_key: SIGNUP_INVITE_ONLY_ERROR_KEY,
        });
    }
}
