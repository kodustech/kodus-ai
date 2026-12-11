import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * The index the per-agent Cockpit queries read, and the custom agent of the
 * suggestions already in the table (#2964), without blocking the table: the
 * index is built concurrently, which cannot run inside a transaction, and
 * the backfill takes row locks on the few rows that carry a custom agent.
 */
export class IndexAndBackfillSuggestionCustomAgent2026121012100000 implements MigrationInterface {
    name = 'IndexAndBackfillSuggestionCustomAgent2026121012100000';

    transaction = false as const;

    public async up(queryRunner: QueryRunner): Promise<void> {
        // A concurrent build on a large table can outlast a statement timeout,
        // and a build killed midway leaves an INVALID index that `IF NOT
        // EXISTS` then skips forever: no timeout here, and an invalid one is
        // dropped first so the build below runs again.
        await queryRunner.query(`SET statement_timeout = 0`);
        await queryRunner.query(`SET lock_timeout = '30s'`);
        // The runner is shared with the migrations after this one.
        try {
            const invalid = (await queryRunner.query(
                `SELECT 1
                   FROM pg_class c
                   JOIN pg_index i ON i.indexrelid = c.oid
                  WHERE c.relname = 'idx_sugg_mv_org_custom_agent'
                    AND NOT i.indisvalid`,
            )) as unknown[];
            if (invalid.length) {
                await queryRunner.query(
                    `DROP INDEX CONCURRENTLY IF EXISTS "analytics"."idx_sugg_mv_org_custom_agent"`,
                );
            }
            await queryRunner.query(`
                CREATE INDEX CONCURRENTLY IF NOT EXISTS "idx_sugg_mv_org_custom_agent"
                    ON "analytics"."suggestions_mv" ("organizationId", "customAgentId")
            `);
            await queryRunner.query(`
                UPDATE "analytics"."suggestions_mv"
                   SET "customAgentId" = "raw"->'customAgent'->>'id',
                       "customAgentName" = "raw"->'customAgent'->>'name'
                 WHERE "customAgentId" IS NULL
                   AND jsonb_typeof("raw"->'customAgent') = 'object'
                   AND "raw"->'customAgent'->>'id' IS NOT NULL
            `);
        } finally {
            await queryRunner.query(`RESET statement_timeout`);
            await queryRunner.query(`RESET lock_timeout`);
        }
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`
            DROP INDEX CONCURRENTLY IF EXISTS "analytics"."idx_sugg_mv_org_custom_agent"
        `);
    }
}
