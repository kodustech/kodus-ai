import { STATUS } from '@libs/core/infrastructure/config/types/database/status.type';
import { Role } from '@libs/identity/domain/permissions/enums/permissions.enum';

export type OrganizationDeletionRefusal = 'NOT_OWNER' | 'NO_ACTIVE_OWNER';

export interface OrganizationDeletionGateInput {
    requester: { role: Role | string; status: STATUS | string };
    /** Active users of the organization, the requester included. */
    activeUsers: number;
    activeOwners: number;
}

export type OrganizationDeletionGateResult =
    { allowed: true } | { allowed: false; reason: OrganizationDeletionRefusal };

/**
 * Who may delete an organization: any active owner, or the organization's
 * only active user whatever their role. A workspace with active members but
 * no active owner cannot be deleted self-serve: support restores an owner
 * first (decided on #837).
 */
export function organizationDeletionGate({
    requester,
    activeUsers,
    activeOwners,
}: OrganizationDeletionGateInput): OrganizationDeletionGateResult {
    if (requester.status !== STATUS.ACTIVE) {
        return { allowed: false, reason: 'NOT_OWNER' };
    }
    if (requester.role === Role.OWNER || activeUsers === 1) {
        return { allowed: true };
    }
    if (activeOwners === 0) {
        return { allowed: false, reason: 'NO_ACTIVE_OWNER' };
    }
    return { allowed: false, reason: 'NOT_OWNER' };
}
