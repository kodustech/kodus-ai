import { STATUS } from '@libs/core/infrastructure/config/types/database/status.type';

/**
 * Which accounts the API serves, by status. Joining an organization by email
 * domain leaves the account PENDING_EMAIL until the link in the email is
 * opened; the web keeps those accounts on /confirm-email and the API answers
 * them the same way. Accounts an admin switched off (INACTIVE) or removed are
 * refused.
 */
export type AccountAccess = 'allowed' | 'not_active_yet' | 'disabled';

const NEEDS_EMAIL_CONFIRMATION = new Set<string>([
    STATUS.PENDING,
    STATUS.PENDING_EMAIL,
    STATUS.AWAITING_APPROVAL,
]);

const DISABLED = new Set<string>([STATUS.INACTIVE, STATUS.REMOVED]);

/**
 * Authenticated routes an account may still call before it is ACTIVE. The
 * confirmation screen itself only uses public routes (confirm-email,
 * resend-email, refresh); signing out is the one authenticated call it makes.
 */
const ALLOWED_BEFORE_ACTIVE = new Set<string>(['/auth/logout']);

export function accountAccessFor(
    status: string | undefined,
    path: string | undefined,
): AccountAccess {
    const normalized = String(status ?? '').toLowerCase();

    if (normalized === STATUS.ACTIVE) {
        return 'allowed';
    }

    // Some deployments mount the API under a prefix (/api/...), so match the
    // route by its tail.
    const route = String(path ?? '').replace(/\/+$/, '');
    if (
        [...ALLOWED_BEFORE_ACTIVE].some((r) => route === r || route.endsWith(r))
    ) {
        return 'allowed';
    }

    if (NEEDS_EMAIL_CONFIRMATION.has(normalized)) {
        return 'not_active_yet';
    }

    if (DISABLED.has(normalized)) {
        return 'disabled';
    }

    // Unknown or missing status: refuse rather than guess.
    return 'disabled';
}
