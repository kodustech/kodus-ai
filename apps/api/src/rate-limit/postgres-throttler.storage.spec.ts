import type { DataSource } from 'typeorm';

import { PostgresThrottlerStorage } from './postgres-throttler.storage';

const isIncrement = (sql: string) => sql.includes('INSERT INTO');

function storageWith(answer: (sql: string) => Promise<unknown>) {
    const query = jest.fn(answer);
    const storage = new PostgresThrottlerStorage({
        query,
    } as unknown as DataSource);
    const increments = () =>
        query.mock.calls.filter(([sql]) => isIncrement(sql)).length;
    return { storage, increments };
}

describe('PostgresThrottlerStorage', () => {
    afterEach(() => jest.useRealTimers());

    it('maps the counted row', async () => {
        const { storage } = storageWith(async (sql) =>
            isIncrement(sql)
                ? [
                      {
                          hits: 3,
                          secondsToExpire: 42,
                          isBlocked: false,
                          secondsToUnblock: 0,
                      },
                  ]
                : [],
        );

        await expect(
            storage.increment('k', 60_000, 5, 60_000, 'default'),
        ).resolves.toEqual({
            totalHits: 3,
            timeToExpire: 42,
            isBlocked: false,
            timeToBlockExpire: 0,
        });
    });

    it('answers a key it saw blocked from memory until the block ends', async () => {
        jest.useFakeTimers({ now: new Date('2026-12-22T10:00:00Z') });
        const { storage, increments } = storageWith(async (sql) =>
            isIncrement(sql)
                ? [
                      {
                          hits: 6,
                          secondsToExpire: 30,
                          isBlocked: true,
                          secondsToUnblock: 30,
                      },
                  ]
                : [],
        );

        await storage.increment('k', 60_000, 5, 60_000, 'default');
        expect(increments()).toBe(1);

        jest.setSystemTime(new Date('2026-12-22T10:00:20Z'));
        await expect(
            storage.increment('k', 60_000, 5, 60_000, 'default'),
        ).resolves.toEqual({
            totalHits: 6,
            timeToExpire: 10,
            isBlocked: true,
            timeToBlockExpire: 10,
        });
        expect(increments()).toBe(1);

        // Another key is still counted in the database.
        await storage.increment('other', 60_000, 5, 60_000, 'default');
        expect(increments()).toBe(2);

        // Once the block ends the database decides again.
        jest.setSystemTime(new Date('2026-12-22T10:00:31Z'));
        await storage.increment('k', 60_000, 5, 60_000, 'default');
        expect(increments()).toBe(3);
    });

    it('lets the request through when the database fails', async () => {
        const { storage } = storageWith(async () => {
            throw new Error('connection refused');
        });

        await expect(
            storage.increment('k', 60_000, 5, 60_000, 'default'),
        ).resolves.toEqual({
            totalHits: 0,
            timeToExpire: 60,
            isBlocked: false,
            timeToBlockExpire: 0,
        });
    });
});
