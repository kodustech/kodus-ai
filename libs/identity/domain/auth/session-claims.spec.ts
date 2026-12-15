import { STATUS } from '@libs/core/infrastructure/config/types/database/status.type';
import { passwordStamp } from '@libs/identity/infrastructure/adapters/services/auth/email-link-token';

import {
    sessionMatchesUser,
    UNSTAMPED_SESSION_MAX_AGE_SECONDS,
} from './session-claims';

describe('sessionMatchesUser', () => {
    const secret = 'session-secret';
    const now = 1_800_000_000;
    const user = {
        uuid: 'user-1',
        role: 'owner',
        status: STATUS.ACTIVE,
        password: 'hash-1',
    };
    const payload = {
        sub: 'user-1',
        role: 'owner',
        status: STATUS.ACTIVE,
        pwd: passwordStamp(secret, 'hash-1'),
        iat: now - 60,
    };
    const matches = (p: object | undefined, u: object | undefined) =>
        sessionMatchesUser(p as any, u as any, secret, now);

    it('accepts a session that still describes the account', () => {
        expect(matches(payload, user)).toBe(true);
    });

    it('refuses a stamp computed with another secret', () => {
        expect(
            matches(
                { ...payload, pwd: passwordStamp('other', 'hash-1') },
                user,
            ),
        ).toBe(false);
    });

    it('accepts a session without a password stamp issued within the last day', () => {
        const { pwd: _pwd, ...older } = payload;

        expect(
            matches(
                { ...older, iat: now - UNSTAMPED_SESSION_MAX_AGE_SECONDS },
                user,
            ),
        ).toBe(true);
    });

    it.each([
        [
            'issued more than a day ago',
            now - UNSTAMPED_SESSION_MAX_AGE_SECONDS - 1,
        ],
        ['with no issue time', undefined],
    ])('refuses a session without a password stamp %s', (_label, iat) => {
        const { pwd: _pwd, ...older } = payload;

        expect(matches({ ...older, iat }, user)).toBe(false);
    });

    it.each([
        ['the password changed', { ...user, password: 'hash-2' }],
        ['the role changed', { ...user, role: 'contributor' }],
        ['the status changed', { ...user, status: STATUS.PENDING }],
    ])('refuses the session when %s', (_label, current) => {
        expect(matches(payload, current)).toBe(false);
    });

    it.each([STATUS.INACTIVE, STATUS.REMOVED])(
        'refuses a %s account',
        (status) => {
            expect(matches({ ...payload, status }, { ...user, status })).toBe(
                false,
            );
        },
    );

    it('refuses when there is no account', () => {
        expect(matches(payload, undefined)).toBe(false);
    });

    it('refuses the session of another account with the same email (deleted, then signed up again)', () => {
        expect(matches(payload, { ...user, uuid: 'user-2' })).toBe(false);
    });

    it('refuses a token without a subject', () => {
        const { sub: _sub, ...withoutSubject } = payload;

        expect(matches(withoutSubject, user)).toBe(false);
    });
});
