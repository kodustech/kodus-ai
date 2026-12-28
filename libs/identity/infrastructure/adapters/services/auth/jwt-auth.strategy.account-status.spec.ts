import { ForbiddenException, UnauthorizedException } from '@nestjs/common';

import { STATUS } from '@libs/core/infrastructure/config/types/database/status.type';

import { accountAccessFor } from './account-status-access';
import { JwtStrategy } from './jwt-auth.strategy';

/**
 * The API serves ACTIVE accounts. One that joined an organization by email
 * domain and has not confirmed it yet, or one an admin switched off, is
 * refused.
 */
describe('JwtStrategy keeps accounts that are not ACTIVE out of the API', () => {
    const buildStrategy = (status: STATUS) => {
        const user = {
            uuid: 'user-1',
            email: 'someone@customer.example',
            role: 'contributor',
            status,
            password: 'hash',
            organization: { uuid: 'org-customer' },
        };
        const authService = {
            validateUser: jest.fn().mockResolvedValue({ ...user }),
        };
        const configService = {
            get: jest.fn().mockReturnValue({ secret: 'test-secret' }),
        };
        const strategy = new JwtStrategy(
            configService as any,
            authService as any,
        );
        const payload = {
            email: user.email,
            organizationId: user.organization.uuid,
            role: user.role,
            status,
            iat: Math.floor(Date.now() / 1000),
        };
        return { strategy, payload };
    };

    it('refuses a domain-joined account that has not confirmed its email (PENDING_EMAIL) on organization routes', async () => {
        const { strategy, payload } = buildStrategy(STATUS.PENDING_EMAIL);

        await expect(
            strategy.validate({ path: '/team-members' }, payload),
        ).rejects.toBeInstanceOf(ForbiddenException);
        await expect(
            strategy.validate({ path: '/organization/domain' }, payload),
        ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('refuses PENDING and AWAITING_APPROVAL accounts the same way', async () => {
        for (const status of [STATUS.PENDING, STATUS.AWAITING_APPROVAL]) {
            const { strategy, payload } = buildStrategy(status);
            await expect(
                strategy.validate({ path: '/user/info' }, payload),
            ).rejects.toBeInstanceOf(ForbiddenException);
        }
    });

    it('refuses an account an admin switched off (INACTIVE) even with a freshly minted token', async () => {
        const { strategy, payload } = buildStrategy(STATUS.INACTIVE);

        await expect(
            strategy.validate({ path: '/user/info' }, payload),
        ).rejects.toBeInstanceOf(UnauthorizedException);
    });

    it('lets an account that is not ACTIVE yet sign out', async () => {
        const { strategy, payload } = buildStrategy(STATUS.PENDING_EMAIL);

        await expect(
            strategy.validate({ path: '/auth/logout' }, payload),
        ).resolves.toMatchObject({ uuid: 'user-1' });
    });

    it('lets an ACTIVE account through without its password hash', async () => {
        const { strategy, payload } = buildStrategy(STATUS.ACTIVE);

        const user = await strategy.validate(
            { path: '/team-members' },
            payload,
        );

        expect(user).toMatchObject({ uuid: 'user-1' });
        expect(user).not.toHaveProperty('password');
    });
});

describe('accountAccessFor', () => {
    it.each([
        [STATUS.ACTIVE, '/anything', 'allowed'],
        [STATUS.PENDING_EMAIL, '/auth/logout', 'allowed'],
        [STATUS.PENDING_EMAIL, '/api/auth/logout', 'allowed'],
        [STATUS.PENDING_EMAIL, '/auth/logout/', 'allowed'],
        [STATUS.PENDING_EMAIL, '/team', 'not_active_yet'],
        [STATUS.PENDING, '/team', 'not_active_yet'],
        [STATUS.AWAITING_APPROVAL, '/team', 'not_active_yet'],
        [STATUS.INACTIVE, '/team', 'disabled'],
        [STATUS.REMOVED, '/team', 'disabled'],
        [undefined, '/team', 'disabled'],
        ['something-new', '/team', 'disabled'],
    ])('%s on %s is %s', (status, path, expected) => {
        expect(accountAccessFor(status as string, path)).toBe(expected);
    });

    it('does not let a look-alike route through', () => {
        expect(
            accountAccessFor(STATUS.PENDING_EMAIL, '/auth/logout-all-orgs'),
        ).toBe('not_active_yet');
    });
});
