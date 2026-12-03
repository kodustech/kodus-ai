import { STATUS } from '@libs/core/infrastructure/config/types/database/status.type';
import { Role } from '@libs/identity/domain/permissions/enums/permissions.enum';

import { organizationDeletionGate } from './organization-deletion-gate';

describe('organizationDeletionGate', () => {
    const active = STATUS.ACTIVE;

    it('lets an active owner delete', () => {
        expect(
            organizationDeletionGate({
                requester: { role: Role.OWNER, status: active },
                activeUsers: 5,
                activeOwners: 2,
            }),
        ).toEqual({ allowed: true });
    });

    it('lets the only active user delete, whatever their role', () => {
        expect(
            organizationDeletionGate({
                requester: { role: Role.CONTRIBUTOR, status: active },
                activeUsers: 1,
                activeOwners: 0,
            }),
        ).toEqual({ allowed: true });
    });

    it('refuses a non-owner while an active owner exists', () => {
        expect(
            organizationDeletionGate({
                requester: { role: Role.REPO_ADMIN, status: active },
                activeUsers: 3,
                activeOwners: 1,
            }),
        ).toEqual({ allowed: false, reason: 'NOT_OWNER' });
    });

    it('sends a workspace with members but no active owner to support', () => {
        expect(
            organizationDeletionGate({
                requester: { role: Role.CONTRIBUTOR, status: active },
                activeUsers: 2,
                activeOwners: 0,
            }),
        ).toEqual({ allowed: false, reason: 'NO_ACTIVE_OWNER' });
    });

    it('refuses a requester who is not active', () => {
        expect(
            organizationDeletionGate({
                requester: { role: Role.OWNER, status: STATUS.INACTIVE },
                activeUsers: 1,
                activeOwners: 0,
            }),
        ).toEqual({ allowed: false, reason: 'NOT_OWNER' });
    });
});
