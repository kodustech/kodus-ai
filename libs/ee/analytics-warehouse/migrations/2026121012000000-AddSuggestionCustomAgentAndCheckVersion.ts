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
 * Nullable columns only: the lock this takes is brief. The index and the
 * custom-agent backfill run in the next migration, outside a transaction.
 * The version needs no backfill: version 2 records only exist from this
 * release on, and ingestion writes them.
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
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`
            ALTER TABLE "analytics"."suggestions_mv"
                DROP COLUMN IF EXISTS "customAgentId",
                DROP COLUMN IF EXISTS "customAgentName",
                DROP COLUMN IF EXISTS "suggestionImplementationCheckVersion"
        `);
    }
}
