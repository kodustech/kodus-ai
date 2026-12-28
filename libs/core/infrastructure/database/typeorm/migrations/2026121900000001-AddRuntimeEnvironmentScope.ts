import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Several environments of one repository (docs/runtime/monorepo-speed-and-targeting.md section 2): each environment's
 * scope says which PRs need it, and a Run's target says which environment's comment and check it publishes under.
 * Both null on every row that exists: an environment for every PR, publishing where it always did.
 */
export class AddRuntimeEnvironmentScope2026121900000001 implements MigrationInterface {
    name = 'AddRuntimeEnvironmentScope2026121900000001';

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`ALTER TABLE "runtime_environments" ADD COLUMN IF NOT EXISTS "scope" jsonb`);
        await queryRunner.query(`ALTER TABLE "runtime_run_targets" ADD COLUMN IF NOT EXISTS "publish_environment" jsonb`);
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`ALTER TABLE "runtime_run_targets" DROP COLUMN IF EXISTS "publish_environment"`);
        await queryRunner.query(`ALTER TABLE "runtime_environments" DROP COLUMN IF EXISTS "scope"`);
    }
}
