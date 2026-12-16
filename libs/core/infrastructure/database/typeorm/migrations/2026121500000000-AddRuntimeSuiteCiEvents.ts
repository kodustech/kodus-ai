import type { MigrationInterface, QueryRunner } from 'typeorm';

export class AddRuntimeSuiteCiEvents2026121500000000 implements MigrationInterface {
    name = 'AddRuntimeSuiteCiEvents2026121500000000';

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`ALTER TABLE "runtime_environments" ADD COLUMN IF NOT EXISTS "suite_ci_events" jsonb`);
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`ALTER TABLE "runtime_environments" DROP COLUMN IF EXISTS "suite_ci_events"`);
    }
}
