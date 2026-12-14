import { statusCanSignIn } from '@libs/identity/domain/user/user-status-access';
import {
    passwordStamp,
    sameStamp,
} from '@libs/identity/infrastructure/adapters/services/auth/email-link-token';

/** How long a session issued before it carried a password stamp still works. */
export const UNSTAMPED_SESSION_MAX_AGE_SECONDS = 24 * 60 * 60;

type SessionPayload = {
    role?: string;
    status?: string;
    pwd?: string;
    iat?: number;
};

type SessionUser = {
    role?: string;
    status?: string;
    password?: string;
};

/**
 * Whether a session token still describes the account: same role and
 * status, an account that may sign in, and the same password. A token issued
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
