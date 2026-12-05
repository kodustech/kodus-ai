import { STATUS } from '@libs/core/infrastructure/config/types/database/status.type';
import { Role } from '@libs/identity/domain/permissions/enums/permissions.enum';

import { verifySessionUser } from './session-user';

const claims = {
    sub: 'user-1',
    email: 'dev@example.com',
    role: Role.OWNER,
    status: STATUS.ACTIVE,
    organizationId: 'org-from-token',
};

const user = {
    uuid: 'user-1',
    email: 'dev@example.com',
    role: Role.OWNER,
    status: STATUS.ACTIVE,
    organization: { uuid: 'org-from-db' },
};

describe('verifySessionUser', () => {
    it('accepts the user the token was issued to, with the organization from the database', () => {
        expect(verifySessionUser(claims, user)).toEqual({
            ok: true,
            user,
            organizationId: 'org-from-db',
        });
    });

    it('rejects a missing user', () => {
        expect(verifySessionUser(claims, undefined)).toEqual({
            ok: false,
            reason: 'NOT_FOUND',
        });
    });

    it('rejects a user with the same email but another id (account deleted and signed up again)', () => {
        expect(verifySessionUser(claims, { ...user, uuid: 'user-2' })).toEqual({
            ok: false,
            reason: 'SUBJECT_MISMATCH',
        });
    });

    it('rejects a token without a subject', () => {
        const { sub: _sub, ...withoutSub } = claims;
        expect(verifySessionUser(withoutSub, user)).toEqual({
            ok: false,
            reason: 'SUBJECT_MISMATCH',
        });
    });

    it('rejects a changed role', () => {
        expect(
            verifySessionUser(claims, { ...user, role: Role.CONTRIBUTOR }),
        ).toEqual({ ok: false, reason: 'ROLE_CHANGED' });
    });

    it('rejects a changed status', () => {
        expect(
            verifySessionUser(claims, { ...user, status: STATUS.INACTIVE }),
        ).toEqual({ ok: false, reason: 'INACTIVE' });
    });

    it('rejects a removed user even when the token says removed', () => {
        expect(
            verifySessionUser(
                { ...claims, status: STATUS.REMOVED },
                { ...user, status: STATUS.REMOVED },
            ),
        ).toEqual({ ok: false, reason: 'INACTIVE' });
    });

    it('accepts a user with no organization, without inventing one from the token', () => {
        expect(
            verifySessionUser(claims, { ...user, organization: undefined }),
        ).toMatchObject({ ok: true, organizationId: undefined });
    });
});
