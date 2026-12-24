import { UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';

import { AuthProvider } from '@libs/core/domain/enums';
import { STATUS } from '@libs/core/infrastructure/config/types/database/status.type';

import { AuthService } from './auth.service';

jest.mock('@libs/core/log/logger', () => ({
    createLogger: () => ({
        log: jest.fn(),
        debug: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
    }),
}));

type Row = {
    uuid: string;
    refreshToken: string;
    used: boolean;
    rotatedAt: Date | null;
    authDetails: unknown;
    authProvider: AuthProvider;
};

/**
 * A store that keeps what the repository's statements keep (their text is
 * asserted in auth.repository.spec.ts): an exchange turns an unused row once
 * and stamps it, an ended session is only marked, and ending every session
 * clears the stamps.
 */
const makeStore = () => {
    const rows: Row[] = [];
    const revokeAllForUser = jest.fn(async () => {
        for (const row of rows) {
            row.used = true;
            row.rotatedAt = null;
        }
    });
    return {
        rows,
        revokeAllForUser,
        saveRefreshToken: jest.fn(async (row: Row) => {
            rows.push({ ...row, rotatedAt: null });
        }),
        findRefreshToken: jest.fn(async ({ refreshToken }: Partial<Row>) => {
            const row = rows.find((r) => r.refreshToken === refreshToken);
            return row ? { ...row } : undefined;
        }),
        spendRefreshToken: jest.fn(async (uuid: string) => {
            const row = rows.find((r) => r.uuid === uuid && !r.used);
            if (!row) return false;
            row.used = true;
            row.rotatedAt = new Date();
            return true;
        }),
        endRefreshToken: jest.fn(async (uuid: string) => {
            const row = rows.find((r) => r.uuid === uuid && !r.used);
            if (row) row.used = true;
        }),
    };
};

describe('AuthService, a refresh token presented more than once', () => {
    const START = new Date('2026-12-15T10:00:00.000Z').getTime();
    const user = {
        uuid: 'user-1',
        email: 'dev@acme.dev',
        role: 'owner',
        status: STATUS.ACTIVE,
        password: 'stored-hash',
        organization: { uuid: 'org-1' },
    };

    const make = () => {
        const store = makeStore();
        const service = new AuthService(
            {
                get: () => ({
                    secret: 'secret',
                    refreshSecret: 'refresh-secret',
                    expiresIn: '15m',
                    refreshExpiresIn: '7d',
                }),
            } as any,
            new JwtService(),
            store as any,
            {
                getLoginData: async () => user,
                findOne: async () => user,
            } as any,
            { findOne: async () => null } as any,
        );
        const signIn = async (provider = AuthProvider.CREDENTIALS) =>
            (await service.login(user as any, provider)).refreshToken as string;
        return { service, store, signIn };
    };

    const later = (ms: number) => jest.setSystemTime(Date.now() + ms);
    const live = (store: ReturnType<typeof makeStore>) =>
        store.rows.filter((row) => !row.used).length;

    beforeEach(() => {
        jest.useFakeTimers({ now: START, doNotFake: ['nextTick'] });
    });

    afterEach(() => {
        jest.useRealTimers();
    });

    it("renews the same browser's twin request, refuses the token a little later, and ends no session", async () => {
        const { service, store, signIn } = make();
        const first = await signIn();

        later(10 * 60_000);
        const renewed = await service.refreshToken(first);
        later(1_000);

        const twin = await service.refreshToken(first);
        expect(twin.refreshToken).toEqual(expect.any(String));
        expect(twin.refreshToken).not.toBe(renewed.refreshToken);

        later(29_000);
        await expect(service.refreshToken(first)).rejects.toThrow(
            UnauthorizedException,
        );
        expect(store.revokeAllForUser).not.toHaveBeenCalled();

        for (const successor of [renewed.refreshToken, twin.refreshToken]) {
            await expect(service.refreshToken(successor)).resolves.toEqual(
                expect.objectContaining({ refreshToken: expect.any(String) }),
            );
        }
    });

    it('renews every request a browser sends together with one expired session, and turns the token once', async () => {
        const { service, store, signIn } = make();
        const first = await signIn();
        later(10 * 60_000);

        const results = await Promise.allSettled([
            service.refreshToken(first),
            service.refreshToken(first),
            service.refreshToken(first),
        ]);

        expect(results.map((r) => r.status)).toEqual([
            'fulfilled',
            'fulfilled',
            'fulfilled',
        ]);
        expect(store.rows.filter((row) => row.rotatedAt)).toHaveLength(1);
        expect(live(store)).toBe(3);
        expect(store.revokeAllForUser).not.toHaveBeenCalled();
    });

    it('refuses a renewal that loses its turn to a sign-out', async () => {
        const { service, store, signIn } = make();
        const first = await signIn();
        later(10 * 60_000);

        // The sign-out ends the session between the read and the exchange.
        store.spendRefreshToken.mockImplementationOnce(async (uuid: string) => {
            await store.endRefreshToken(uuid);
            return false;
        });

        await expect(service.refreshToken(first)).rejects.toThrow(
            UnauthorizedException,
        );
        expect(live(store)).toBe(0);
        expect(store.revokeAllForUser).not.toHaveBeenCalled();
    });

    it('refuses a twin request once every session of the account was ended', async () => {
        const { service, store, signIn } = make();
        const first = await signIn();
        later(10 * 60_000);
        await service.refreshToken(first);

        await service.revokeSessions(user.uuid);
        later(1_000);

        await expect(service.refreshToken(first)).rejects.toThrow(
            UnauthorizedException,
        );
        expect(live(store)).toBe(0);
    });

    it('refuses an exchanged token that comes back minutes later, and keeps every session', async () => {
        const { service, store, signIn } = make();
        const other = await signIn();
        const first = await signIn();
        later(10 * 60_000);
        const renewed = await service.refreshToken(first);

        later(5 * 60_000);
        await expect(service.refreshToken(first)).rejects.toThrow(
            UnauthorizedException,
        );
        expect(store.revokeAllForUser).not.toHaveBeenCalled();

        for (const token of [renewed.refreshToken, other]) {
            await expect(service.refreshToken(token)).resolves.toEqual(
                expect.objectContaining({ refreshToken: expect.any(String) }),
            );
        }
    });

    it('only refuses a device that still holds a session ended with all the others, and keeps the sessions opened since', async () => {
        const { service, store, signIn } = make();
        const laptop = await signIn();
        const phone = await signIn();
        later(10 * 60_000);
        const phoneRenewed = await service.refreshToken(phone);

        // Password change: every session ends.
        await service.revokeSessions(user.uuid);
        expect(store.revokeAllForUser).toHaveBeenCalledTimes(1);
        const again = await signIn();

        later(30 * 60_000);
        for (const stale of [laptop, phone, phoneRenewed.refreshToken]) {
            await expect(service.refreshToken(stale)).rejects.toThrow(
                UnauthorizedException,
            );
        }

        expect(store.revokeAllForUser).toHaveBeenCalledTimes(1);
        await expect(service.refreshToken(again)).resolves.toEqual(
            expect.objectContaining({ refreshToken: expect.any(String) }),
        );
    });

    it('only refuses a token that was signed out, and keeps the other sessions', async () => {
        const { service, store, signIn } = make();
        const laptop = await signIn();
        const phone = await signIn();

        await service.logout(laptop);
        later(30 * 60_000);

        await expect(service.refreshToken(laptop)).rejects.toThrow(
            UnauthorizedException,
        );
        expect(store.revokeAllForUser).not.toHaveBeenCalled();
        await expect(service.refreshToken(phone)).resolves.toEqual(
            expect.objectContaining({ refreshToken: expect.any(String) }),
        );
    });

    describe('what a sign-out answers and a session row keeps', () => {
        it('answers that it is done, never the stored row', async () => {
            const { service, signIn } = make();
            const token = await signIn(AuthProvider.GITHUB);

            await expect(service.logout(token)).resolves.toEqual({
                success: true,
            });
            // Again, on a session that is already over, and on one never stored.
            await expect(service.logout(token)).resolves.toEqual({
                success: true,
            });
            await expect(service.logout('not-a-session')).resolves.toEqual({
                success: true,
            });
        });

        it.each([
            AuthProvider.CREDENTIALS,
            AuthProvider.GITHUB,
            AuthProvider.SSO,
        ])(
            'stores no second copy of a token for a %s session, at sign-in or at renewal',
            async (provider) => {
                const { service, store, signIn } = make();
                const token = await signIn(provider);
                later(10 * 60_000);
                await service.refreshToken(token);

                expect(store.rows).toHaveLength(2);
                expect(store.rows.map((row) => row.authDetails)).toEqual([
                    null,
                    null,
                ]);
                expect(store.rows.map((row) => row.authProvider)).toEqual([
                    provider,
                    provider,
                ]);
            },
        );
    });
});
