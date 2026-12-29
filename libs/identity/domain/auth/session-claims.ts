import { statusCanSignIn } from '@libs/identity/domain/user/user-status-access';
import {
    passwordStamp,
    sameStamp,
} from '@libs/identity/infrastructure/adapters/services/auth/email-link-token';

/** How long a session issued before it carried a password stamp still works. */
export const UNSTAMPED_SESSION_MAX_AGE_SECONDS = 24 * 60 * 60;

/** What a refresh token says it is. A session token carries no such claim. */
export const REFRESH_TOKEN_USE = 'refresh';

type SessionPayload = {
    use?: string;
    jti?: string;
    organizationId?: string;
    role?: string;
    status?: string;
    pwd?: string;
    iat?: number;
};

type SessionUser = {
    organization?: { uuid?: string } | null;
    organizationId?: string;
    role?: string;
    status?: string;
    password?: string;
};

/**
 * Whether a session token still describes the account: same organization,
 * role and status, an account that may sign in, and the same password. Code
 * that verifies a token by hand reads the organization from it, so a token
 * from before the account moved to another workspace must not pass. A token issued
 * before sessions carried the password stamp has none; it works only for a
 * day after it was issued, then the web renews it with a stamped one.
 */
export function sessionMatchesUser(
    payload: SessionPayload | undefined,
    user: SessionUser | undefined,
    secret: string,
    nowSeconds: number = Math.floor(Date.now() / 1000),
): boolean {
    if (!payload || !user) {
        return false;
    }
    // A refresh token carries the same claims plus its own id. It renews a
    // session and is never one, whichever secret it was signed with.
    if (payload.use === REFRESH_TOKEN_USE || payload.jti !== undefined) {
        return false;
    }
    if (user.role !== payload.role || user.status !== payload.status) {
        return false;
    }
    const userOrganizationId =
        user.organization?.uuid ?? user.organizationId ?? undefined;
    if (payload.organizationId !== userOrganizationId) {
        return false;
    }
    if (!statusCanSignIn(user.status)) {
        return false;
    }
    if (payload.pwd === undefined) {
        return (
            typeof payload.iat === 'number' &&
            nowSeconds - payload.iat <= UNSTAMPED_SESSION_MAX_AGE_SECONDS
        );
    }
    return sameStamp(payload.pwd, passwordStamp(secret, user.password));
}
