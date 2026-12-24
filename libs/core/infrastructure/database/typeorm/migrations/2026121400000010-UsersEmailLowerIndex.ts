import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * An expression index on LOWER(email). Sign-up, invitations and a sign-in
 * typed in another letter case look an account up by LOWER(email), which
 * IDX_users_email (the plain column) cannot serve, so each of them scanned
 * the whole table.
 *
 * CONCURRENTLY and idempotent, with the same self-heal for interrupted builds
 * as PullRequestListIndexes2026111100000000.
 */
export class UsersEmailLowerIndex2026121400000010 implements MigrationInterface {
    name = 'UsersEmailLowerIndex2026121400000010';

    // CREATE/DROP INDEX CONCURRENTLY cannot run inside a transaction.
    transaction = false;

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`SET statement_timeout = 0`);
        await queryRunner.query(`SET lock_timeout = '30s'`);

        await this.dropIfInvalid(queryRunner, 'IDX_users_email_lower');
        await queryRunner.query(`
            CREATE INDEX CONCURRENTLY IF NOT EXISTS "IDX_users_email_lower"
                ON "users" (LOWER("email"))
        `);
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`SET statement_timeout = 0`);
        await queryRunner.query(`SET lock_timeout = '30s'`);
        await queryRunner.query(
            `DROP INDEX CONCURRENTLY IF EXISTS "IDX_users_email_lower"`,
        );
    }

    /** Drops an index only if a killed CONCURRENTLY build left it invalid. */
    private async dropIfInvalid(
        queryRunner: QueryRunner,
        indexName: string,
    ): Promise<void> {
        const invalid = (await queryRunner.query(
            `SELECT 1
               FROM pg_class c
               JOIN pg_index i ON i.indexrelid = c.oid
              WHERE c.relname = $1
                AND NOT i.indisvalid`,
            [indexName],
        )) as unknown[];
        if (invalid.length) {
            await queryRunner.query(
                `DROP INDEX CONCURRENTLY IF EXISTS "${indexName}"`,
            );
        }
    }
}
