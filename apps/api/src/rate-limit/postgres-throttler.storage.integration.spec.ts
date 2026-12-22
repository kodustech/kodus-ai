/**
 * INTEGRATION TEST — the auth rate limit's counting SQL on a real Postgres.
 *
 * Two storage instances stand for two API replicas. Time is moved on the
 * database clock (UPDATE ... now() - 1s), never slept.
 */
require('dotenv').config();

import { randomUUID } from 'crypto';
import { DataSource } from 'typeorm';

import { CreateAuthRateLimitHits2026122200000100 } from '@libs/core/infrastructure/database/typeorm/migrations/2026122200000100-CreateAuthRateLimitHits';

import { PostgresThrottlerStorage } from './postgres-throttler.storage';

const skipIntegration = process.env.SKIP_INTEGRATION === 'true';

const MINUTE = 60_000;

(skipIntegration ? describe.skip : describe)(
    'PostgresThrottlerStorage (Postgres)',
    () => {
        let ds: DataSource;
        const prefix = `test:${randomUUID()}:`;
        const key = (name: string) => `${prefix}${name}`;
        const replica = () => new PostgresThrottlerStorage(ds);

        beforeAll(async () => {
            ds = new DataSource({
                type: 'postgres',
                host: process.env.TEST_PG_HOST ?? 'localhost',
                port: parseInt(
                    process.env.TEST_PG_PORT ??
                        process.env.API_PG_DB_PORT ??
                        '5432',
                    10,
                ),
                username:
                    process.env.TEST_PG_USER ??
                    process.env.API_PG_DB_USERNAME ??
                    'kodusdev',
                password:
                    process.env.TEST_PG_PASSWORD ??
                    process.env.API_PG_DB_PASSWORD ??
                    'kodusdev',
                database:
                    process.env.TEST_PG_DB ??
                    process.env.API_PG_DB_DATABASE ??
                    'kodus_db',
                entities: [],
                extra: { max: 10 },
            });
            await ds.initialize();
            const runner = ds.createQueryRunner();
            await new CreateAuthRateLimitHits2026122200000100().up(runner);
            await runner.release();
        }, 30_000);

        afterAll(async () => {
            await ds.query(
                `DELETE FROM "auth_rate_limit_hits" WHERE "key" LIKE $1`,
                [`${prefix}%`],
            );
            await ds.destroy();
        });

        it('counts up to the limit, then blocks for the block duration', async () => {
            const storage = replica();
            for (let hit = 1; hit <= 3; hit++) {
                const record = await storage.increment(
                    key('limit'),
                    MINUTE,
                    3,
                    2 * MINUTE,
                    'default',
                );
                expect(record).toMatchObject({
                    totalHits: hit,
                    isBlocked: false,
                    timeToBlockExpire: 0,
                });
                expect(record.timeToExpire).toBeGreaterThan(55);
                expect(record.timeToExpire).toBeLessThanOrEqual(60);
            }

            const blocked = await storage.increment(
                key('limit'),
                MINUTE,
                3,
                2 * MINUTE,
                'default',
            );
            expect(blocked).toMatchObject({ totalHits: 4, isBlocked: true });
            expect(blocked.timeToBlockExpire).toBeGreaterThan(115);
            expect(blocked.timeToBlockExpire).toBeLessThanOrEqual(120);

            // A blocked client's hits stop counting.
            const again = await replica().increment(
                key('limit'),
                MINUTE,
                3,
                2 * MINUTE,
                'default',
            );
            expect(again).toMatchObject({ totalHits: 4, isBlocked: true });
        });

        it('replicas share one count', async () => {
            const a = replica();
            const b = replica();
            const hit = (storage: PostgresThrottlerStorage) =>
                storage.increment(key('shared'), MINUTE, 3, MINUTE, 'default');

            expect((await hit(a)).totalHits).toBe(1);
            expect((await hit(b)).totalHits).toBe(2);
            expect((await hit(a)).totalHits).toBe(3);
            expect((await hit(b)).isBlocked).toBe(true);
        });

        it('concurrent hits never let more than the limit through', async () => {
            const records = await Promise.all(
                Array.from({ length: 25 }, () =>
                    replica().increment(
                        key('race'),
                        MINUTE,
                        10,
                        MINUTE,
                        'default',
                    ),
                ),
            );
            expect(records.filter((r) => !r.isBlocked)).toHaveLength(10);
        });

        it('a new window starts at 1 once the last one and its block end', async () => {
            const hit = () =>
                replica().increment(
                    key('window'),
                    MINUTE,
                    1,
                    MINUTE,
                    'default',
                );
            await hit();
            expect((await hit()).isBlocked).toBe(true);

            await ds.query(
                `UPDATE "auth_rate_limit_hits"
                 SET "expires_at" = now() - interval '1 second',
                     "blocked_until" = now() - interval '1 second'
                 WHERE "key" = $1`,
                [key('window')],
            );

            expect(await hit()).toMatchObject({
                totalHits: 1,
                isBlocked: false,
            });
        });

        it('a block that outlasts its window still holds', async () => {
            const hit = () =>
                replica().increment(
                    key('long-block'),
                    MINUTE,
                    1,
                    10 * MINUTE,
                    'default',
                );
            await hit();
            await hit();
            await ds.query(
                `UPDATE "auth_rate_limit_hits"
                 SET "expires_at" = now() - interval '1 second'
                 WHERE "key" = $1`,
                [key('long-block')],
            );

            expect((await hit()).isBlocked).toBe(true);
        });

        it('deletes finished windows', async () => {
            await ds.query(
                `INSERT INTO "auth_rate_limit_hits" ("key", "hits", "expires_at")
                 VALUES ($1, 1, now() - interval '1 second')`,
                [key('finished')],
            );

            // A fresh process sweeps on its first count.
            await replica().increment(
                key('trigger'),
                MINUTE,
                5,
                MINUTE,
                'default',
            );

            const deadline = Date.now() + 5_000;
            let rows: unknown[] = [{}];
            while (rows.length && Date.now() < deadline) {
                rows = await ds.query(
                    `SELECT 1 FROM "auth_rate_limit_hits" WHERE "key" = $1`,
                    [key('finished')],
                );
            }
            expect(rows).toHaveLength(0);
        });
    },
);
