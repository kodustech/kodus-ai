import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Splits the Cockpit implementation rate by where a suggestion came from and
 * by which implementation check measured it (#2964):
 *
 *  - `customAgentId` / `customAgentName` — the custom agent that made the
 *    finding (#2172); null for the main review.
 *  - `suggestionImplementationCheckVersion` — `IMPLEMENTATION_CHECK_VERSION`
 *    of the check that last wrote the status; null when the record carries
 *    none (written by version 1, or never checked).
 *
 * Backfilled from the `raw` JSONB already in the table.
 */
export class AddSuggestionCustomAgentAndCheckVersion2026121012000000 implements MigrationInterface {
    name = 'AddSuggestionCustomAgentAndCheckVersion2026121012000000';

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`
            ALTER TABLE "analytics"."suggestions_mv"
                ADD COLUMN IF NOT EXISTS "customAgentId" text,
                ADD COLUMN IF NOT EXISTS "customAgentName" text,
                ADD COLUMN IF NOT EXISTS "suggestionImplementationCheckVersion" integer
        `);
        await queryRunner.query(`
            CREATE INDEX IF NOT EXISTS "idx_sugg_mv_org_custom_agent"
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
        await queryRunner.query(`
            UPDATE "analytics"."suggestions_mv"
               SET "suggestionImplementationCheckVersion" =
                       ("raw"->'implementationCheck'->>'version')::numeric::integer
             WHERE "suggestionImplementationCheckVersion" IS NULL
               AND jsonb_typeof("raw"->'implementationCheck'->'version') = 'number'
        `);
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`
            DROP INDEX IF EXISTS "analytics"."idx_sugg_mv_org_custom_agent"
        `);
        await queryRunner.query(`
            ALTER TABLE "analytics"."suggestions_mv"
                DROP COLUMN IF EXISTS "customAgentId",
                DROP COLUMN IF EXISTS "customAgentName",
                DROP COLUMN IF EXISTS "suggestionImplementationCheckVersion"
        `);
    }
}
