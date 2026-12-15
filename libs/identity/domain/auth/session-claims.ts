import { statusCanSignIn } from '@libs/identity/domain/user/user-status-access';
import {
    passwordStamp,
    sameStamp,
} from '@libs/identity/infrastructure/adapters/services/auth/email-link-token';

/** How long a session issued before it carried a password stamp still works. */
export const UNSTAMPED_SESSION_MAX_AGE_SECONDS = 24 * 60 * 60;

/** The claims of an access token issued by `AuthService.createToken`. */
export type AccessTokenClaims = {
    sub?: string;
    email?: string;
    role?: string;
    status?: string;
    organizationId?: string;
    pwd?: string;
    iat?: number;
};

type SessionUser = {
    uuid?: string;
    role?: string;
    status?: string;
    password?: string;
};

/**
 * Whether a session token still describes the account: the same account id,
 * role and status, an account that may sign in, and the same password. The
 * id matters because an email freed by a deleted account can be signed up
 * again, and the new account must not accept the old one's sessions. A token
 * issued before sessions carried the password stamp has none; it works only
 * for a day after it was issued, then the web renews it with a stamped one.
 */
export function sessionMatchesUser(
    payload: AccessTokenClaims | undefined,
    user: SessionUser | undefined,
    secret: string,
    nowSeconds: number = Math.floor(Date.now() / 1000),
): boolean {
    if (!payload || !user) {
        return false;
    }
    if (!payload.sub || payload.sub !== user.uuid) {
        return false;
    }
    if (user.role !== payload.role || user.status !== payload.status) {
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
