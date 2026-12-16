import type { MigrationInterface, QueryRunner } from 'typeorm';

export class AddRuntimeSuiteCiPolicy2026121500000001 implements MigrationInterface {
    name = 'AddRuntimeSuiteCiPolicy2026121500000001';

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`ALTER TABLE "runtime_environments" ADD COLUMN IF NOT EXISTS "suite_ci_policy" jsonb`);
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`ALTER TABLE "runtime_environments" DROP COLUMN IF EXISTS "suite_ci_policy"`);
    }
}
