import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * How the account proved its address (libs/identity/domain/user/email-proof.ts). Null on every row that exists: what
 * proved those is not known.
 */
export class AddUserEmailVerifiedBy2026122100000000 implements MigrationInterface {
    name = 'AddUserEmailVerifiedBy2026122100000000';

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(
            `ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "email_verified_by" character varying(16)`,
        );
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(
            `ALTER TABLE "users" DROP COLUMN IF EXISTS "email_verified_by"`,
        );
    }
}
