import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Request counts for the rate limit on the public auth endpoints, shared by
 * every API replica (apps/api/src/rate-limit). One row per route and client
 * for the current window; the key is a hash, so no address is stored.
 * UNLOGGED: counts that live for minutes are not worth WAL, and losing them
 * in a crash only restarts every window.
 */
export class CreateAuthRateLimitHits2026122200000100 implements MigrationInterface {
    name = 'CreateAuthRateLimitHits2026122200000100';

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`
            CREATE UNLOGGED TABLE IF NOT EXISTS "auth_rate_limit_hits" (
                "key" text PRIMARY KEY,
                "hits" integer NOT NULL,
                "expires_at" timestamptz NOT NULL,
                "blocked_until" timestamptz
            )
        `);
        await queryRunner.query(
            `CREATE INDEX IF NOT EXISTS "IDX_auth_rate_limit_hits_expires_at" ON "auth_rate_limit_hits" ("expires_at")`,
        );
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`DROP TABLE IF EXISTS "auth_rate_limit_hits"`);
    }
}
