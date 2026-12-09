import { STATUS } from '@libs/core/infrastructure/config/types/database/status.type';
import { IUser } from '@libs/identity/domain/user/interfaces/user.interface';

/** The claims of an access token issued by `AuthService.createToken`. */
export interface AccessTokenClaims {
    sub?: string;
    email?: string;
    role?: string;
    status?: string;
    organizationId?: string;
}

export type SessionUserRejection =
    'NOT_FOUND' | 'SUBJECT_MISMATCH' | 'ROLE_CHANGED' | 'INACTIVE';

/** What each rejection tells the caller; a reused email reads as "not found". */
export const SESSION_REJECTION_MESSAGES: Record<SessionUserRejection, string> =
    {
        NOT_FOUND: 'User not found',
        SUBJECT_MISMATCH: 'User not found',
        ROLE_CHANGED: 'User role has changed',
        INACTIVE: 'User account is inactive or removed',
    };

export type SessionUserCheck<U extends Partial<IUser>> =
    | { ok: true; user: U; organizationId: string | undefined }
    | { ok: false; reason: SessionUserRejection };

/**
 * Decides whether a verified access token still belongs to the user found by
 * its email. Every place that verifies an access token itself and looks the
 * user up by email goes through here.
 *
 * The id must match: an email freed by a deleted account can be signed up
 * again, and the new account must not accept the old account's tokens. The
 * organization comes from the database, never from the token.
 */
export function verifySessionUser<U extends Partial<IUser>>(
    claims: AccessTokenClaims,
    user: U | null | undefined,
): SessionUserCheck<U> {
    if (!user) {
        return { ok: false, reason: 'NOT_FOUND' };
    }
    if (!claims.sub || claims.sub !== user.uuid) {
        return { ok: false, reason: 'SUBJECT_MISMATCH' };
    }
    if (user.role !== claims.role) {
        return { ok: false, reason: 'ROLE_CHANGED' };
    }
    if (user.status !== claims.status || user.status === STATUS.REMOVED) {
        return { ok: false, reason: 'INACTIVE' };
    }
    return { ok: true, user, organizationId: user.organization?.uuid };
}
