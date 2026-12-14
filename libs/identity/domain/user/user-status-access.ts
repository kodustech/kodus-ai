import { STATUS } from '@libs/core/infrastructure/config/types/database/status.type';

/**
 * Whether an account in this status may hold a session (sign in, refresh,
 * log out). Deactivated and removed accounts may not.
 */
export function statusCanSignIn(status?: string): boolean {
    return status !== STATUS.INACTIVE && status !== STATUS.REMOVED;
}

/**
 * Whether an account in this status may use the authenticated routes: only
 * active accounts do.
 */
export function statusCanUseApp(status?: string): boolean {
    return status === STATUS.ACTIVE;
}

/**
 * Users an invitation reuses instead of registering the address again. The
 * other-organization check and the invitation's own lookup both use this,
 * so an address is never skipped by one and missed by the other.
 */
export const INVITE_REUSABLE_USER_STATUSES: readonly STATUS[] = [
    STATUS.ACTIVE,
    STATUS.PENDING,
];

/**
 * Teams whose members an invitation reuses whatever the user's own status
 * (pending_email, inactive): the member lookup goes by team, not by user.
 */
export const INVITE_REUSABLE_TEAM_STATUSES: readonly STATUS[] = [
    STATUS.ACTIVE,
    STATUS.PENDING,
];
