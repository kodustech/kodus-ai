import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * A test account's email sits in the vault under a random id kept on the account row (docs/runtime/environment-login.md),
 * so a retry after a failed change never meets an entry already written. Null on every row that exists: saved before the
 * email moved to the vault, the account is saved again to get one.
 */
export class AddRuntimeLoginEmailRef2026122000000000 implements MigrationInterface {
    name = 'AddRuntimeLoginEmailRef2026122000000000';

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`ALTER TABLE "runtime_environment_auth_accounts" ADD COLUMN IF NOT EXISTS "email_secret_ref" uuid`);
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`ALTER TABLE "runtime_environment_auth_accounts" DROP COLUMN IF EXISTS "email_secret_ref"`);
    }
}
