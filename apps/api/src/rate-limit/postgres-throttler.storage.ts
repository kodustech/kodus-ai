import { Injectable } from '@nestjs/common';
import type { ThrottlerStorage } from '@nestjs/throttler';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';

import { createLogger } from '@libs/core/log/logger';

/**
 * One statement counts the hit and reads the result, so replicas racing on
 * the same key each see their own count. A key over its limit stays blocked
 * until `blocked_until` and its hits stop counting; once the window ends the
 * count starts again at 1. $2 is the window and $4 the block, in ms.
 */
const INCREMENT_SQL = `
INSERT INTO "auth_rate_limit_hits" AS r ("key", "hits", "expires_at", "blocked_until")
VALUES (
    $1,
    1,
    now() + $2::double precision * interval '1 millisecond',
    CASE WHEN 1 > $3::integer THEN now() + $4::double precision * interval '1 millisecond' END
)
ON CONFLICT ("key") DO UPDATE SET
    "hits" = CASE
        WHEN r."blocked_until" > now() THEN r."hits"
        WHEN r."expires_at" <= now() THEN 1
        ELSE r."hits" + 1
    END,
    "expires_at" = CASE
        WHEN r."blocked_until" > now() THEN r."expires_at"
        WHEN r."expires_at" <= now() THEN EXCLUDED."expires_at"
        ELSE r."expires_at"
    END,
    "blocked_until" = CASE
        WHEN r."blocked_until" > now() THEN r."blocked_until"
        WHEN (CASE WHEN r."expires_at" <= now() THEN 1 ELSE r."hits" + 1 END) > $3::integer
            THEN now() + $4::double precision * interval '1 millisecond'
    END
RETURNING
    "hits",
    GREATEST(0, CEIL(EXTRACT(EPOCH FROM ("expires_at" - now()))))::integer AS "secondsToExpire",
    COALESCE("blocked_until" > now(), false) AS "isBlocked",
    GREATEST(0, CEIL(EXTRACT(EPOCH FROM (COALESCE("blocked_until", now()) - now()))))::integer AS "secondsToUnblock"
`;

const SWEEP_SQL = `
DELETE FROM "auth_rate_limit_hits"
WHERE "expires_at" < now() AND ("blocked_until" IS NULL OR "blocked_until" < now())
`;

/** Each process deletes finished windows at most this often. */
const SWEEP_INTERVAL_MS = 60_000;
/** Blocked keys remembered in memory, past which the oldest are dropped. */
const MAX_LOCAL_BLOCKS = 10_000;

/** Not exported by @nestjs/throttler's entry point. */
type ThrottlerStorageRecord = Awaited<
    ReturnType<ThrottlerStorage['increment']>
>;

interface IncrementRow {
    hits: number;
    secondsToExpire: number;
    isBlocked: boolean;
    secondsToUnblock: number;
}

/**
 * Throttler storage in Postgres, so every API replica counts against the
 * same limit (the stack has no Redis). A key this process saw blocked is
 * answered from memory until its block ends, so a client hammering past its
 * limit costs no database write. If the database cannot be reached the
 * request is let through: the routes this guards cannot work without it.
 */
@Injectable()
export class PostgresThrottlerStorage implements ThrottlerStorage {
    private readonly logger = createLogger(PostgresThrottlerStorage.name);
    private readonly blockedUntil = new Map<string, number>();
    private nextSweepAt = 0;

    constructor(@InjectDataSource() private readonly dataSource: DataSource) {}

    async increment(
        key: string,
        ttl: number,
        limit: number,
        blockDuration: number,
        throttlerName: string,
    ): Promise<ThrottlerStorageRecord> {
        const now = Date.now();
        const localBlock = this.blockedUntil.get(key);
        if (localBlock !== undefined) {
            if (localBlock > now) {
                const seconds = Math.ceil((localBlock - now) / 1000);
                return {
                    totalHits: limit + 1,
                    timeToExpire: seconds,
                    isBlocked: true,
                    timeToBlockExpire: seconds,
                };
            }
            this.blockedUntil.delete(key);
        }

        this.sweep(now);

        let row: IncrementRow;
        try {
            [row] = await this.dataSource.query(INCREMENT_SQL, [
                key,
                ttl,
                limit,
                blockDuration,
            ]);
        } catch (error) {
            this.logger.warn({
                message:
                    'Auth rate limit could not count a request; letting it through',
                context: PostgresThrottlerStorage.name,
                metadata: { throttlerName },
                error: error instanceof Error ? error : undefined,
            });
            return {
                totalHits: 0,
                timeToExpire: Math.ceil(ttl / 1000),
                isBlocked: false,
                timeToBlockExpire: 0,
            };
        }

        if (row.isBlocked) {
            this.rememberBlock(key, now + row.secondsToUnblock * 1000);
        }
        return {
            totalHits: row.hits,
            timeToExpire: row.secondsToExpire,
            isBlocked: row.isBlocked,
            timeToBlockExpire: row.secondsToUnblock,
        };
    }

    private rememberBlock(key: string, until: number): void {
        if (this.blockedUntil.size >= MAX_LOCAL_BLOCKS) {
            // Map keeps insertion order: the first key is the oldest block.
            const oldest = this.blockedUntil.keys().next().value;
            if (oldest !== undefined) this.blockedUntil.delete(oldest);
        }
        this.blockedUntil.set(key, until);
    }

    /** Fire and forget: a late or failed sweep only leaves rows longer. */
    private sweep(now: number): void {
        if (now < this.nextSweepAt) return;
        this.nextSweepAt = now + SWEEP_INTERVAL_MS;
        this.dataSource.query(SWEEP_SQL).catch((error: unknown) => {
            this.logger.warn({
                message: 'Auth rate limit could not delete finished windows',
                context: PostgresThrottlerStorage.name,
                error: error instanceof Error ? error : undefined,
            });
        });
    }
}
