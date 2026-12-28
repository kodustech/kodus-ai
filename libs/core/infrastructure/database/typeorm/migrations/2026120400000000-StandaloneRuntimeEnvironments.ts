import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Kody Runtime: environments are first-class resources with their own name and
 * can share repositories (no 1:1 unique lock on (organization_id, repository_id)).
 * Recipes live in Kodus DB (`submitted_recipe`) rather than in Git repositories.
 */
export class StandaloneRuntimeEnvironments2026120400000000 implements MigrationInterface {
    name = 'StandaloneRuntimeEnvironments2026120400000000';

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`ALTER TABLE "runtime_environments" ADD COLUMN IF NOT EXISTS "name" varchar(128) NOT NULL DEFAULT ''`);
        await queryRunner.query(`
            UPDATE "runtime_environments"
            SET "name" = COALESCE(NULLIF(split_part("repository_name", '/', 2), ''), "repository_name")
            WHERE "name" = ''
        `);
        await queryRunner.query(`DROP INDEX IF EXISTS "UQ_runtime_environments_org_repo"`);
        await queryRunner.query(
            `CREATE INDEX IF NOT EXISTS "IDX_runtime_environments_org_repo" ON "runtime_environments" ("organization_id", "repository_id")`,
        );
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`DROP INDEX IF EXISTS "IDX_runtime_environments_org_repo"`);
        await queryRunner.query(
            `CREATE UNIQUE INDEX IF NOT EXISTS "UQ_runtime_environments_org_repo" ON "runtime_environments" ("organization_id", "repository_id")`,
        );
        await queryRunner.query(`ALTER TABLE "runtime_environments" DROP COLUMN IF EXISTS "name"`);
    }
}
